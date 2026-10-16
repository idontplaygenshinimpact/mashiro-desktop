// 就绪度闭环 · priority（优先级）、need 映射与缺口rebuild 单测
//
// 锁的回归（docs/迭代设计-目标岗位就绪度闭环.md §4 + v0.2 定稿 §D）：
//   ① priority = need*W_NEED + (weak?W_WEAK:0) - (mastered?W_DONE:0) + W_INTERVIEW*deficit
//      —— 漏 weak 加成 / 符号写反 / 权重调换 / 丢掉四位舍入，本文件立刻变红；
//   ② 单调性：弱项优先、已掌握沉底、岗位要求恒加权、面试缺口单调且夹在 [0,1]；
//   ③ need = weight >= 0.6 ? 1 : 0（定稿 A3 写死的唯一阈值实现）；
//   ④ judgePoint 的"先证据后猜测"顺序（mastered → weak → learning → unknown）；
//   ⑤ 缺口缓存 rebuildGaps/readGaps 的确定性（point=归一化原子词、display=人类可读原词、id 确定）。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-priority", { isolateDataDir: true });
mockLLM(); // 必须早于被测模块 import：任何未预期的 LLM 调用都走 mock（队列空即抛，绝不真联网）
const { db } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const { normalizeTopic } = await import("../lib/study-topic.ts");
const R = await import("../lib/readiness.ts");

const W = R.PRIORITY_WEIGHTS;
const now = Date.now();

/** 造一道题库题 */
function addChallenge({ id, title, description = "", done = 0, wrongCount = 0, category = "handwrite" } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, category, 2, 3, 20, description, done, wrongCount, now);
}
function addWeak({ id, topic, failCount = 1 } = {}) {
  db.prepare(
    `INSERT INTO weak_points (id,topic,fail_count,last_failed_at,source,origin,updated_at) VALUES (?,?,?,?,?,?,?)`
  ).run(id, topic, failCount, null, "quiz", "agent", now);
}
function addPlan({ id, topic, done = 0 } = {}) {
  db.prepare(
    `INSERT INTO study_plan_items (id,date,topic,why,source,verify_question,done,reviewed,level,from_interview,grp,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, "2026-10-17", topic, "w", "s", "q", done, 0, "必会", 0, "", now);
}
/** 建一个目标岗位并写入考点 */
function makeRole(points, { company = "某公司", title = "前端" } = {}) {
  const r = R.createTargetRole({ company, title, jdText: "JD 正文" });
  assert.equal(r.ok, true, "建岗位必须成功（临时库 v8 已落地）");
  R.saveRolePoints(r.role.id, points);
  return R.getTargetRole(r.role.id);
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM target_roles");
  db.exec("DELETE FROM readiness_gaps");
  resetMemoryState(memory);
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 一、priority 公式
// ============================================================

test("priority 公式：每一项都与导出的权重常量严格一致（改权重/漏项即红）", () => {
  assert.equal(R.computePriority({ need: 1, state: "unknown" }), W.W_NEED, "岗位要求是唯一基础分");
  assert.equal(R.computePriority({ need: 0, state: "unknown" }), 0, "非要求且无证据 → 0");
  assert.equal(R.computePriority({ need: 1, state: "weak" }), W.W_NEED + W.W_WEAK, "弱项在要求分之上加成");
  assert.equal(R.computePriority({ need: 1, state: "mastered" }), W.W_NEED - W.W_DONE, "已掌握是扣分而不是加分");
  assert.equal(R.computePriority({ need: 1, state: "learning" }), W.W_NEED, "learning 不额外加权（与 unknown 同档）");
  assert.equal(
    R.computePriority({ need: 1, state: "weak", interviewDeficit: 1 }),
    W.W_NEED + W.W_WEAK + W.W_INTERVIEW,
    "面试缺口满格时加满 W_INTERVIEW"
  );
  assert.equal(R.computePriority({ need: 0, state: "mastered" }), -W.W_DONE, "非要求 + 已掌握 → 纯负分（沉底）");
});

test("priority 单调性：同一 need 下 weak > learning == unknown > mastered（弱项优先、已掌握沉底）", () => {
  for (const need of [0, 1]) {
    const weak = R.computePriority({ need, state: "weak" });
    const learning = R.computePriority({ need, state: "learning" });
    const unknown = R.computePriority({ need, state: "unknown" });
    const mastered = R.computePriority({ need, state: "mastered" });
    assert.equal(learning, unknown, "learning 与 unknown 同分（有清单但没暴露弱项，不该插队）");
    assert.ok(weak > learning, `need=${need}: weak(${weak}) 必须 > learning(${learning})`);
    assert.ok(unknown > mastered, `need=${need}: unknown(${unknown}) 必须 > mastered(${mastered})`);
  }
});

test("priority：岗位要求（need=1）恒高于非要求，任何 state 下都不得反转", () => {
  for (const state of R.GAP_STATES) {
    const on = R.computePriority({ need: 1, state });
    const off = R.computePriority({ need: 0, state });
    assert.equal(on - off, W.W_NEED, `state=${state}: 岗位要求固定加 W_NEED`);
    assert.ok(on > off, `state=${state}: need=1 必须严格大于 need=0`);
  }
});

test("priority：面试缺口单调递增（0→1），越大越该先做", () => {
  const at = (d) => R.computePriority({ need: 1, state: "learning", interviewDeficit: d });
  const seq = [0, 0.2, 0.5, 0.8, 1].map(at);
  for (let i = 1; i < seq.length; i++) {
    assert.ok(seq[i] > seq[i - 1], `deficit 增大必须让 priority 上升：${seq[i - 1]} → ${seq[i]}`);
  }
  assert.equal(seq[0], W.W_NEED, "缺口 0 → 不加分");
  assert.equal(seq[4], W.W_NEED + W.W_INTERVIEW, "缺口 1 → 加满");
});

test("priority：面试缺口越界被夹在 [0,1]（脏数据不得把排序权重放大，也不得变 NaN）", () => {
  const full = R.computePriority({ need: 1, state: "learning", interviewDeficit: 1 });
  assert.equal(R.computePriority({ need: 1, state: "learning", interviewDeficit: 9 }), full, ">1 视作 1");
  assert.equal(R.computePriority({ need: 1, state: "learning", interviewDeficit: -5 }), W.W_NEED, "<0 视作 0");
  assert.equal(R.computePriority({ need: 1, state: "learning", interviewDeficit: NaN }), W.W_NEED, "NaN 视作 0");
  assert.equal(R.computePriority({ need: 1, state: "learning", interviewDeficit: undefined }), W.W_NEED, "缺省 0");
});

test("priority：need 接受 boolean 与 0/1 两种写法，结果必须一致（路由 JSON 与 DB 列两种来源）", () => {
  for (const state of R.GAP_STATES) {
    assert.equal(R.computePriority({ need: true, state }), R.computePriority({ need: 1, state }), `state=${state}: true≡1`);
    assert.equal(R.computePriority({ need: false, state }), R.computePriority({ need: 0, state }), `state=${state}: false≡0`);
  }
});

test("priority：结果是有限数且已舍入到四位（DB REAL 列与排序稳定性的硬要求）", () => {
  for (const state of R.GAP_STATES) {
    for (const d of [0, 1 / 3, 1]) {
      const p = R.computePriority({ need: 1, state, interviewDeficit: d });
      assert.ok(Number.isFinite(p), `state=${state} d=${d}: 必须是有限数（NaN 会污染 ORDER BY）`);
      assert.equal(p, Math.round(p * 10000) / 10000, `state=${state} d=${d}: 必须四位舍入`);
    }
  }
});

// ============================================================
// 二、need 映射与 limit 归一（定稿 A3 / A6 写死口径）
// ============================================================

test("needOf：阈值恰好 0.6 —— >=0.6 记 1，<0.6 记 0（边界值必须按定稿取等号）", () => {
  assert.equal(R.NEED_WEIGHT_THRESHOLD, 0.6, "阈值是定稿写死的 0.6，不得被调");
  assert.equal(R.needOf(0.6), 1, "恰好等于阈值 → 要求（取等号）");
  assert.equal(R.needOf(1), 1);
  assert.equal(R.needOf(0.59), 0, "略低于阈值 → 非要求");
  assert.equal(R.needOf(0), 0);
  assert.equal(R.needOf(undefined), 0, "缺失权重按非要求（不得当要求刷分）");
  assert.equal(R.needOf(NaN), 0);
  assert.equal(R.needOf("0.8"), 1, "query/JSON 传字符串也要认");
});

test("clampLimit：默认 20、范围 1–100、非数字回落默认（定稿 A6；query 全是 string）", () => {
  assert.equal(R.DAILY_LIMIT_DEFAULT, 20);
  assert.equal(R.DAILY_LIMIT_MAX, 100);
  assert.equal(R.clampLimit("5"), 5, "query 传字符串");
  assert.equal(R.clampLimit(undefined), 20, "缺省 20");
  assert.equal(R.clampLimit("abc"), 20, "非数字回落默认（不得 NaN）");
  assert.equal(R.clampLimit(0), 20, "0 视作未指定");
  assert.equal(R.clampLimit(-3), 20);
  assert.equal(R.clampLimit(9999), 100, "超上限 clamp 到 100");
  assert.equal(R.clampLimit(3.7), 3, "小数向下取整");
});

// ============================================================
// 三、judgePoint：先证据、后猜测
// ============================================================

test("judgePoint：无任何证据 → unknown，evidence 非空（今日清单 reason 不能空）", () => {
  const v = R.judgePoint("完全不存在的考点xyz", R.loadEvidenceIndex());
  assert.equal(v.state, "unknown");
  assert.ok(v.evidence && v.evidence.length > 0, "evidence 必须给出人话依据");
  assert.equal(v.interviewDeficit, 0);
  assert.equal(v.interviewDim, null);
});

test("judgePoint：命中未完成清单 → learning；命中薄弱点 → weak；命中已完题 → mastered", () => {
  addPlan({ id: "p1", topic: "事件循环" });
  addWeak({ id: "w1", topic: "原型链", failCount: 4 });
  addChallenge({ id: "c1", title: "手写防抖", done: 1 });
  const idx = R.loadEvidenceIndex();
  assert.equal(R.judgePoint("事件循环", idx).state, "learning");
  const weak = R.judgePoint("原型链", idx);
  assert.equal(weak.state, "weak");
  assert.ok(weak.evidence.includes("原型链") && weak.evidence.includes("4"), `evidence 要含考点与次数：${weak.evidence}`);
  const done = R.judgePoint("手写防抖", idx);
  assert.equal(done.state, "mastered");
  assert.ok(done.evidence.includes("手写防抖"), `evidence 要点名题目标题：${done.evidence}`);
});

test("judgePoint：题库题错过且未完成 → weak（不是 unknown，也不是 learning）", () => {
  addChallenge({ id: "c2", title: "手写节流", done: 0, wrongCount: 2 });
  const v = R.judgePoint("手写节流", R.loadEvidenceIndex());
  assert.equal(v.state, "weak");
  assert.ok(v.evidence.includes("2"), `evidence 要含错误次数：${v.evidence}`);
});

test("judgePoint 判定顺序：mastered 优先于 weak（同一考点既有完成题又有薄弱点，按 §4 取 mastered）", () => {
  addChallenge({ id: "c3", title: "闭包", done: 1 });
  addWeak({ id: "w2", topic: "闭包", failCount: 3 });
  const v = R.judgePoint("闭包", R.loadEvidenceIndex());
  assert.equal(v.state, "mastered", "§4 把 mastered 列在 weak 之前，顺序不得颠倒");
  assert.ok(v.hits.challenge, "命中对象要回传（/today 的 resource 由它生成）");
});

test("judgePoint 文案回归（QA 实测上报）：已复习过但记忆未稳定的卡，绝不能说成『待首次复习』", () => {
  // 上报背景：mastered 分支要求 reviewed && stability>=21；旧实现让"已复习 3 次、稳定性 5 天"的卡
  // 掉进 learning 分支并写成「待首次复习」——与事实相反，而这段文案会经 buildDailyPlan 变成
  // 今日清单的 reason 直接给用户看。诊断可信度是产品主线，所以这条文案必须有护栏。
  db.prepare(
    `INSERT INTO review_cards (id,topic,question,answer,source,type,fsrs,fsrs_due,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run("card_rev", "节流 throttle", "什么是节流", "答案", "study", "concept", JSON.stringify({ stability: 5, difficulty: 4 }), now, now, now);
  const insRev = db.prepare("INSERT INTO card_reviews (card_id,rating,reviewed_at) VALUES (?,?,?)");
  for (let i = 0; i < 3; i++) insRev.run("card_rev", 3, now - i * 86400000);

  const idx = R.loadEvidenceIndex();
  const card = idx.cards.find((c) => c.id === "card_rev");
  assert.equal(card.reviewed, true, "前置条件：该卡确实已复习过");
  assert.equal(card.reviews, 3, "前置条件：复习 3 次");
  assert.ok(card.stability < 21, `前置条件：稳定性未达 21 天门槛（实得 ${card.stability}）`);

  const v = R.judgePoint("节流 throttle", idx);
  assert.equal(v.state, "learning", "状态仍是 learning（未到稳定期）");
  assert.ok(!v.evidence.includes("待首次复习"), `已复习 3 次的卡不得说『待首次复习』（会骗用户）：${v.evidence}`);
  assert.ok(v.evidence.includes("3"), `evidence 应如实给出复习次数：${v.evidence}`);
});

test("judgePoint 文案回归：真正从未复习过的卡才说『待首次复习』（反向，防矫枉过正）", () => {
  db.prepare(
    `INSERT INTO review_cards (id,topic,question,answer,source,type,fsrs,fsrs_due,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run("card_new", "跨域 cors", "什么是跨域", "答案", "study", "concept", "{}", now, now, now);
  const v = R.judgePoint("跨域 cors", R.loadEvidenceIndex());
  assert.equal(v.state, "learning");
  assert.ok(v.evidence.includes("待首次复习"), `零复习的卡就该说『待首次复习』：${v.evidence}`);
});

test("judgePoint：evidence 统一带 `type:id:说明` 前缀（定稿 A5，前端不得 parse 依赖但契约要有）", () => {
  addChallenge({ id: "c9", title: "事件循环", done: 1 });
  const v = R.judgePoint("事件循环", R.loadEvidenceIndex());
  assert.match(v.evidence, /^challenge:c9:/, `已完题证据应以 challenge:<id>: 开头，实得：${v.evidence}`);
});

test("judgePoint：state 恒为四态之一、hits/dictMiss 结构稳定（出参枚举安全）", () => {
  addChallenge({ id: "c4", title: "事件循环", done: 1 });
  addWeak({ id: "w3", topic: "防抖" });
  addPlan({ id: "p2", topic: "跨域" });
  const idx = R.loadEvidenceIndex();
  for (const p of ["事件循环", "防抖", "跨域", "从未出现过的考点abc"]) {
    const v = R.judgePoint(p, idx);
    assert.ok(R.GAP_STATES.includes(v.state), `${p} 的 state=${v.state} 必须是四态之一`);
    assert.equal(typeof v.hits, "object");
    assert.equal(typeof v.interviewDeficit, "number");
    assert.equal(typeof v.dictMiss, "boolean");
  }
});

test("judgePoint：词典未命中只做标记，绝不把未知考点兜成 mastered（评审第 3 条补充 3）", () => {
  const idx = R.loadEvidenceIndex();
  const v = R.judgePoint("闻所未闻的考点zzz", idx);
  assert.equal(v.dictMiss, true, "词典未命中必须显式标记");
  assert.equal(v.state, "unknown", "dictMiss 不得兜底成 mastered");
  assert.ok(v.evidence.includes("dictMiss"), `evidence 要能反查 dictMiss：${v.evidence}`);
});

// ============================================================
// 四、缺口缓存：rebuildGaps / readGaps（定稿 A2/A5）
// ============================================================

test("rebuildGaps：point 存归一化原子词、display 存人类可读原词，二者不相等（定稿 A5 展示口径）", () => {
  addChallenge({ id: "c5", title: "手写防抖", done: 1 });
  const role = makeRole([{ point: "手写防抖 debounce", weight: 0.9, source: "jd" }]);
  const r = R.rebuildGaps(role.id);
  assert.equal(r.ok, true);
  assert.equal(r.gaps.length, 1);
  const g = r.gaps[0];
  assert.equal(g.display, "手写防抖 debounce", "display 必须是人类可读原词（来自 required_points 留档）");
  assert.equal(g.point, normalizeTopic("手写防抖 debounce") || "手写防抖 debounce", "point 恒为归一化原子词");
  assert.notEqual(g.point, g.display, "用例必须真的检验两者不同，否则证明不了口径");
  assert.equal(g.state, "mastered", "题库有同名完成题 → 归一化后必须能匹配上");
});

test("rebuildGaps：need 由 weight 阈值决定（0.9→1、0.3→0），并据此进 priority", () => {
  const role = makeRole([
    { point: "事件循环", weight: 0.9, source: "jd" },
    { point: "跨域", weight: 0.3, source: "jd" },
  ]);
  const { gaps } = R.rebuildGaps(role.id);
  const byDisplay = Object.fromEntries(gaps.map((g) => [g.display, g]));
  assert.equal(byDisplay["事件循环"].need, 1, "weight 0.9 ≥ 0.6 → 要求");
  assert.equal(byDisplay["跨域"].need, 0, "weight 0.3 < 0.6 → 非要求");
  assert.ok(
    byDisplay["事件循环"].priority > byDisplay["跨域"].priority,
    "同一状态下 need=1 的 priority 必须高于 need=0"
  );
});

test("rebuildGaps：整体替换（第二轮考点变少不得留下陈旧缺口）——覆盖式幂等", () => {
  const role = makeRole([
    { point: "事件循环", weight: 0.9, source: "jd" },
    { point: "跨域", weight: 0.9, source: "jd" },
  ]);
  assert.equal(R.rebuildGaps(role.id).gaps.length, 2);
  R.saveRolePoints(role.id, [{ point: "事件循环", weight: 0.9, source: "jd" }]);
  const second = R.rebuildGaps(role.id);
  assert.equal(second.gaps.length, 1, "重建后只剩 1 条");
  assert.equal(R.readGaps(role.id).gaps.length, 1, "表里也必须只剩 1 条（陈旧缺口必须被删掉）");
});

test("rebuildGaps：gap id 是确定性 `rg_<roleId>_<hash8>`（重建后 id 不变，前端跳转不受影响）", () => {
  const role = makeRole([{ point: "事件循环", weight: 0.9, source: "jd" }]);
  const a = R.rebuildGaps(role.id).gaps[0].id;
  const b = R.rebuildGaps(role.id).gaps[0].id;
  assert.equal(a, b, "同一考点重建后 id 必须一致");
  assert.match(a, new RegExp(`^rg_${role.id}_[0-9a-f]{8}$`), `id 形状必须是 rg_<roleId>_<hash8>，实得 ${a}`);
  assert.equal(R.gapIdFor(role.id, "事件循环"), a, "gapIdFor 与落库 id 必须同源");
});

test("rebuildGaps：岗位不存在 → ok:false + 可读 error，不抛（路由层据此转 404 而非 500）", () => {
  const r = R.rebuildGaps("不存在的roleId");
  assert.equal(r.ok, false);
  assert.ok(r.error && r.error.length > 0, "必须有可读错误");
  assert.deepEqual(r.gaps, []);
});

test("ensureGaps：首次调用重建、第二次命中缓存不重建（rebuilt 标志可观测，避免每天每请求重算）", () => {
  addPlan({ id: "p3", topic: "跨域" });
  const role = makeRole([{ point: "跨域", weight: 0.9, source: "jd" }]);
  const first = R.ensureGaps(role.id);
  assert.equal(first.ok, true);
  assert.equal(first.rebuilt, true, "首次必须重建");
  const second = R.ensureGaps(role.id);
  assert.equal(second.rebuilt, false, "指纹未变 → 命中缓存，不得重复重建");
  assert.equal(second.gaps.length, first.gaps.length);
});

test("ensureGaps：required_points 变了 → 指纹失效 → 自动重建（extract 改考点后必须能反映出来）", () => {
  addPlan({ id: "p4", topic: "跨域" });
  const role = makeRole([{ point: "跨域", weight: 0.9, source: "jd" }]);
  R.ensureGaps(role.id);
  R.saveRolePoints(role.id, [
    { point: "跨域", weight: 0.9, source: "jd" },
    { point: "事件循环", weight: 0.9, source: "jd" },
  ]);
  const after = R.ensureGaps(role.id);
  assert.equal(after.rebuilt, true, "考点集合变化必须触发重建");
  assert.equal(after.gaps.length, 2);
});

test("readGaps：display 来自 required_points 映射；映射缺失时回退为 point 本身（不抛、不 undefined）", () => {
  const role = makeRole([{ point: "事件循环", weight: 0.9, source: "jd" }]);
  R.rebuildGaps(role.id);
  assert.equal(R.readGaps(role.id).gaps[0].display, "事件循环", "正常路径 display 是原词");
  // 人为制造"gaps 有行但 required_points 空"的理论边界（定稿要求有定义的行为）
  db.prepare("UPDATE target_roles SET required_points='[]' WHERE id=?").run(role.id);
  const g = R.readGaps(role.id).gaps[0];
  assert.equal(typeof g.display, "string");
  assert.ok(g.display.length > 0, "不得回退成空串/undefined");
  assert.equal(g.display, g.point, "映射缺失时 display 回退为 point 本身");
});
