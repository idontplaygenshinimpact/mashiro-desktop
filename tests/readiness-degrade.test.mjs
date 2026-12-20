// 就绪度闭环 · 降级路径 / 表缺失容错 / resource 真实性 / 今日清单单测
//
// 锁的回归（AC7、AC5、定稿 §D、评审 A4/A8）：
//   ① **LLM 不可用时 extract 绝不抛、绝不 500**：返回 degraded:true + 规则兜底考点 + 真实原因（不静默降级）；
//   ② MIANSHI_MOCK_LLM 风格的固定文本（非合法 JSON）必然走降级分支——这正是 AC7 要观测的行为；
//   ③ JD 为空 → ok:true/degraded:true/reason:"JD 为空"（定稿 A4：不 500 也不 400）；
//   ④ **降级后今日清单仍能生成**（AC7 后半句：抽取坏了不能把主线一起拖死）；
//   ⑤ **表不存在容错**：v8 两表被删/未建时所有入口返回空/结构化错误，不得抛未捕获异常；
//   ⑥ **resource 真实性**（AC5 防编造）：清单给出的 resource 必须能在对应表里查到，无证据则必须为 null。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, setLlmResponses, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-degrade", { isolateDataDir: true });
mockLLM(); // 默认 LLM 通道 = 项目统一 mock：队列空即抛，任何"未预期调用"都不会真联网
const { db, runMigrations } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const R = await import("../lib/readiness.ts");

const now = Date.now();
// JD 里刻意包含词典能命中的中文考点（规则兜底才有东西可抽）
const JD = "岗位要求：熟悉 防抖 与 事件循环，掌握 TypeScript，有 React 项目经验。";

function addChallenge({ id, title, done = 0, wrongCount = 0 } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, "handwrite", 2, 3, 20, "", done, wrongCount, now);
}
function makeRole(points = []) {
  const r = R.createTargetRole({ company: "某公司", title: "前端", jdText: JD });
  assert.equal(r.ok, true);
  if (points.length) R.saveRolePoints(r.role.id, points);
  return r.role.id;
}
/** 今日清单的生产链路：gaps → buildDailyPlan → resolveDailyResources */
function todayFor(roleId, limit) {
  const idx = R.loadEvidenceIndex();
  const g = R.ensureGaps(roleId, { index: idx });
  return { idx, gaps: g.gaps, items: R.resolveDailyResources(R.buildDailyPlan(g.gaps, limit), idx) };
}
/** 独立于实现的真实性核对：直接查对应表，不信 resourceExists 的自述 */
function resourceInDb(ref) {
  const table = { challenge: "challenges", card: "review_cards", plan: "study_plan_items", paragraph: "knowledge_paragraphs" }[ref.type];
  if (!table) return false;
  if (!R.hasTable(table)) return null; // 表不存在 → 无法核对
  return !!db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(ref.id);
}

/** 模拟"v8 迁移尚未落地"：两表不存在 */
function dropV8() {
  db.exec("DROP TABLE IF EXISTS readiness_gaps");
  db.exec("DROP TABLE IF EXISTS target_roles");
}
/** 回退版本游标 + 跑真实迁移代码（不用测试自造 DDL，保证验的是 lib/db.ts 的 v8） */
function restoreV8() {
  db.exec("PRAGMA user_version = 7");
  return runMigrations();
}

beforeEach(async () => {
  await clearAllTables();
  // clearAllTables 的表清单**不含 challenges**（实测）——不清会跨用例累积，断言条数时会假红
  db.exec("DELETE FROM challenges");
  for (const t of ["target_roles", "readiness_gaps"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* 上一个用例可能把表删了（容错用例），下面统一恢复 */ }
  }
  resetMemoryState(memory);
  if (!R.hasTable("target_roles") || !R.hasTable("readiness_gaps")) restoreV8(); // 每个用例的起点都是"v8 已落地"
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 一、降级路径（AC7）
// ============================================================

test("降级（AC7）：LLM 调用抛错 → degraded=true、不抛异常、仍给出规则兜底考点与真实原因", async () => {
  addChallenge({ id: "c1", title: "防抖" });
  let result;
  await assert.doesNotReject(async () => {
    result = await R.extractPointsFromJd(JD, {
      noCache: true,
      chat: async () => { throw new Error("网络不可达（模拟断网/dummy key）"); },
    });
  }, "LLM 不可用时 extract 绝不允许抛——抛出去就是路由 500");
  assert.equal(result.degraded, true, "必须显式标记降级");
  assert.equal(result.source, "rule", "降级来源是规则抽取");
  assert.equal(result.ok, true, "有兜底考点时 ok=true（AC7：仍 200）");
  assert.ok(result.points.length > 0, `规则兜底必须抽出考点，实得 ${JSON.stringify(result.points.map((p) => p.point))}`);
  assert.ok(result.reason && result.reason.includes("网络不可达"), `reason 必须带真实原因（不得静默降级）：${result.reason}`);
});

test("降级（AC7）：LLM 返回固定中文文本（MIANSHI_MOCK_LLM=1 的行为）→ 必然降级且不联网", async () => {
  addChallenge({ id: "c2", title: "防抖" });
  // 走**默认 LLM 通道**（helpers.mockLLM 打到 lib/llm.mjs，readiness 正是按 .mjs 导入的）——
  // 固定文本不是合法 JSON，与 MIANSHI_MOCK_LLM=1 的返回形态一致（评审 AC7 提醒）
  setLlmResponses("（mock LLM 响应）这是测试环境的固定回答内容，用于验证路由逻辑。");
  const r = await R.extractPointsFromJd(JD, { noCache: true });
  assert.equal(r.degraded, true, "非 JSON 响应必须降级");
  assert.equal(r.source, "rule");
  assert.ok(r.reason && /非法 JSON|结构不合法/.test(r.reason), `reason 要说明是解析失败：${r.reason}`);
  assert.ok(r.points.length > 0, "仍要有规则兜底结果");
});

test("降级：LLM 返回结构不合法的 JSON（points 为空数组）→ 降级而不是当成成功", async () => {
  addChallenge({ id: "c3", title: "防抖" });
  const r = await R.extractPointsFromJd(JD, { noCache: true, chat: async () => ({ choices: [{ message: { content: '{"points":[]}' } }] }) });
  assert.equal(r.degraded, true, "空 points 是非法结构（schema 要求 min(1)），不得当成功");
  assert.equal(r.source, "rule");
  assert.ok(r.reason && r.reason.length > 0, "reason 必须非空");
});

test("成功路径：LLM 返回合法 JSON → degraded=false、source=llm、考点被规范化去重", async () => {
  const payload = { points: [{ point: "手写防抖", weight: 0.9, evidence: "JD 原文" }, { point: "手写防抖", weight: 0.5 }, { point: "事件循环", weight: 0.8 }] };
  const r = await R.extractPointsFromJd(JD, { noCache: true, chat: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }) });
  assert.equal(r.degraded, false, "合法 JSON 不得被误判为降级");
  assert.equal(r.source, "llm");
  assert.deepEqual(r.points.map((p) => p.point), ["手写防抖", "事件循环"], "重复考点必须去重（按归一化键）");
  assert.equal(r.points[0].weight, 0.9);
});

test("降级：JD 为空 → ok:true / points:[] / degraded:true / reason『JD 为空』（定稿 A4：不 500 不 400）", async () => {
  for (const empty of ["", "   ", null, undefined]) {
    const r = await R.extractPointsFromJd(empty, { noCache: true, chat: async () => { throw new Error("不应被调用"); } });
    assert.equal(r.ok, true, `JD=${JSON.stringify(empty)} 时不得 ok:false`);
    assert.equal(r.degraded, true);
    assert.deepEqual(r.points, []);
    assert.equal(r.reason, "JD 为空");
  }
});

test("降级：连规则兜底都没命中 → ok:false + 可读 error，依然不抛（路由据此回 {ok:false} 而不是 500）", async () => {
  let r;
  await assert.doesNotReject(async () => {
    r = await R.extractPointsFromJd("完全无关的一串文字，没有任何技术考点词语出现。", {
      noCache: true,
      chat: async () => { throw new Error("LLM 挂了"); },
    });
  });
  assert.equal(r.ok, false, "无任何考点可给时必须如实 ok:false");
  assert.equal(r.degraded, true);
  assert.deepEqual(r.points, []);
  assert.ok(r.error && r.error.includes("LLM 挂了"), `error 要带真实原因：${r.error}`);
});

test("降级（AC7 后半句）：抽取降级后，今日清单仍能生成（主线不被抽取故障拖死）", async () => {
  addChallenge({ id: "c4", title: "防抖", done: 0, wrongCount: 2 }); // → weak
  const roleId = makeRole();
  const ex = await R.extractPointsFromJd(JD, {
    noCache: true, roleId,
    chat: async () => { throw new Error("断网"); },
  });
  assert.equal(ex.degraded, true);
  assert.equal(ex.saved, true, "降级结果也要落 required_points（否则用户什么都看不到）");
  const { items, gaps } = todayFor(roleId);
  assert.ok(gaps.length > 0, "缺口表必须被重建出内容");
  assert.ok(items.length > 0, "降级之后今日清单仍然要能生成（AC7）");
  for (const it of items) {
    assert.ok(it.reason && it.reason.length > 0, `每项 reason 必须非空：${JSON.stringify(it)}`);
    assert.ok(it.action && it.action.length > 0, "每项 action 必须非空");
  }
});

test("extract 幂等：同一 roleId 二次抽取走覆盖（required_points 整体替换，不留上一轮考点）", async () => {
  const roleId = makeRole();
  await R.extractPointsFromJd(JD, { noCache: true, roleId, chat: async () => ({ choices: [{ message: { content: JSON.stringify({ points: [{ point: "考点甲", weight: 0.9 }, { point: "考点乙", weight: 0.9 }] }) } }] }) });
  assert.equal(R.getTargetRole(roleId).requiredPoints.length, 2);
  await R.extractPointsFromJd(JD, { noCache: true, roleId, chat: async () => ({ choices: [{ message: { content: JSON.stringify({ points: [{ point: "考点丙", weight: 0.9 }] }) } }] }) });
  const after = R.getTargetRole(roleId).requiredPoints;
  assert.deepEqual(after.map((p) => p.point), ["考点丙"], "必须是覆盖而不是追加");
  assert.equal(R.ensureGaps(roleId).gaps.length, 1, "缺口缓存也必须只剩 1 条");
});

// ============================================================
// 二、表不存在时的容错（过渡期保护）
// ============================================================

test("容错：v8 两表不存在时，所有入口都不抛未捕获异常（读当空 / 写给结构化错误）", async () => {
  addChallenge({ id: "c5", title: "防抖" });
  const roleId = makeRole([{ point: "防抖", weight: 0.9, source: "jd" }]);
  R.rebuildGaps(roleId); // 先建好缓存，再模拟迁移未落地
  dropV8();

  assert.equal(R.hasTable("target_roles"), false, "前置条件：表已删");
  assert.equal(R.hasTable("readiness_gaps"), false);

  // 读路径
  assert.deepEqual(R.listTargetRoles(), [], "列表 → 空数组");
  assert.equal(R.getTargetRole(roleId), null, "取单个 → null");
  assert.deepEqual(R.readGaps(roleId), { gaps: [], available: false }, "读缺口 → 空 + available:false");
  assert.deepEqual(R.getReadinessHistory(roleId), [], "历史 → 空数组");

  // 写路径：结构化错误，不抛
  const created = R.createTargetRole({ company: "A", title: "B" });
  assert.equal(created.ok, false, "建岗位 → ok:false");
  assert.ok(created.error && created.error.length > 0, "必须给人话错误（不是 500）");
  assert.equal(R.saveRolePoints(roleId, []), false, "保存考点 → false");
  assert.equal(R.archiveTargetRole(roleId).ok, false, "归档 → ok:false");
  const rb = R.rebuildGaps(roleId);
  assert.equal(rb.ok, false, "重建缺口 → ok:false（岗位已读不到）");
  const eg = R.ensureGaps(roleId);
  assert.equal(eg.ok, false, "ensureGaps → ok:false");
  assert.ok(eg.error, "要带可读 error");

  // 证据索引与纯函数仍可用（不得因为两张表缺失就整体瘫掉）
  const idx = R.loadEvidenceIndex();
  assert.equal(idx.tables.targetRoles, false, "索引要如实回传表状态，供路由提示过渡期");
  assert.equal(idx.tables.readinessGaps, false);
  assert.ok(Array.isArray(idx.challenges) && idx.challenges.length === 1, "其他数据源必须照常可用");

  // 降级抽取在表缺失时也不得抛（saved:false 而不是异常）
  const ex = await R.extractPointsFromJd(JD, { noCache: true, roleId, chat: async () => { throw new Error("断网"); } });
  assert.equal(ex.degraded, true);
  assert.equal(ex.saved, false, "表缺失 → saved:false，但不抛");
});

test("容错：v8 迁移重跑幂等 —— 删表 + 回退游标后重新迁移能恢复，再跑一次不报错", () => {
  const roleId = makeRole([{ point: "防抖", weight: 0.9, source: "jd" }]);
  dropV8();
  assert.equal(R.hasTable("target_roles"), false);
  // 仅删表不够：user_version 仍是最新，迁移不会重跑。回退游标模拟"v8 尚未应用"的真实状态。
  const v = restoreV8();
  // 与 db.ts 的 MIGRATIONS 最新版本对齐（当前 v15 推荐曝光埋点；新增迁移时此处同步）
  assert.equal(v, 15, "迁移必须重新推进到最新版本（v8 就绪度…v13 漏点转复测、v14 岗位候选题、v15 推荐曝光）");
  assert.equal(R.hasTable("target_roles"), true, "target_roles 必须被重建");
  assert.equal(R.hasTable("readiness_gaps"), true, "readiness_gaps 必须被重建");
  // 当前最新版本是 9（v9 新增 daily_action_log）——幂等重跑应推进到 9
  assert.equal(runMigrations(), v, "再跑一次必须幂等（版本不变、不抛）");
  // 表重建后功能恢复：岗位随表被删，新建后链路必须可用
  const id2 = makeRole([{ point: "防抖", weight: 0.9, source: "jd" }]);
  assert.notEqual(roleId, id2, "旧岗位随表消失，新岗位 id 不同");
  assert.equal(R.ensureGaps(id2).ok, true, "重建后链路必须恢复");
});

// ============================================================
// 三、resource 真实性（AC5 防编造）+ 今日清单
// ============================================================

test("resource 真实性（AC5）：今日清单给出的每个 resource 都必须能在对应表里查到", () => {
  addChallenge({ id: "ch_real", title: "防抖", done: 0, wrongCount: 3 }); // weak → resource 指向题目
  db.prepare(
    `INSERT INTO study_plan_items (id,date,topic,why,source,verify_question,done,reviewed,level,from_interview,grp,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run("p_real", "2026-10-17", "事件循环", "w", "s", "q", 0, 0, "必会", 0, "", now); // learning → resource 指向清单
  const roleId = makeRole([
    { point: "防抖", weight: 0.9, source: "jd" },
    { point: "事件循环", weight: 0.9, source: "jd" },
  ]);
  const { items, idx } = todayFor(roleId);
  assert.ok(items.length >= 2, "两个考点都应有清单条目");
  let checked = 0;
  for (const it of items) {
    if (!it.resource) continue;
    const inDb = resourceInDb(it.resource);
    assert.notEqual(inDb, false, `resource 指向不存在的行（编造资源）：${JSON.stringify(it.resource)}`);
    assert.equal(R.resourceExists(it.resource, idx), true, `resourceExists 也必须认可：${JSON.stringify(it.resource)}`);
    assert.ok(it.resource.id && String(it.resource.id).length > 0, "resource.id 不得为空");
    assert.ok(it.resource.label && String(it.resource.label).length > 0, "resource.label 不得为空（前端要显示）");
    checked++;
  }
  assert.ok(checked >= 2, `至少要核对到 2 个真实 resource，实得 ${checked} 个`);
  // 反向印证：清单里的 action 必须提到资源名（否则"可跳转"是空话）
  assert.ok(items.some((i) => i.resource && i.action.includes(i.resource.label)), "action 文案要带上资源名");
});

test("resource 真实性：无证据的考点 resource 必须为 null（宁可空也不编造）", () => {
  const roleId = makeRole([{ point: "闻所未闻的考点zzz", weight: 0.9, source: "jd" }]);
  const { items } = todayFor(roleId);
  assert.equal(items.length, 1, "unknown 考点仍要进清单（今天就该去补）");
  assert.equal(items[0].state, "unknown");
  assert.equal(items[0].resource, null, "没有任何真实资源时必须返回 null，不得编一个壳");
  assert.ok(items[0].reason && items[0].reason.length > 0, "reason 仍必须非空");
});

test("resourceExists：类型与 id 都要对得上（跨表串号必须为 false）", () => {
  addChallenge({ id: "c_only", title: "防抖" });
  const idx = R.loadEvidenceIndex();
  assert.equal(R.resourceExists({ type: "challenge", id: "c_only", label: "x" }, idx), true);
  assert.equal(R.resourceExists({ type: "card", id: "c_only", label: "x" }, idx), false, "同一 id 放到错误的表 → 必须 false");
  assert.equal(R.resourceExists({ type: "challenge", id: "不存在", label: "x" }, idx), false);
  assert.equal(R.resourceExists(null, idx), false, "null → false");
  assert.equal(R.resourceExists({ type: "unknown_kind", id: "x", label: "x" }, idx), false, "未知类型 → false");
});

test("今日清单（AC5）：≤ limit、按 priority 降序、reason 非空、已掌握不进清单", () => {
  addChallenge({ id: "c_done", title: "闭包", done: 1 });                 // mastered → 不进清单
  addChallenge({ id: "c_wrong", title: "防抖", done: 0, wrongCount: 2 }); // weak
  db.prepare(
    `INSERT INTO study_plan_items (id,date,topic,why,source,verify_question,done,reviewed,level,from_interview,grp,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run("p_l", "2026-10-17", "事件循环", "w", "s", "q", 0, 0, "必会", 0, "", now); // learning
  const roleId = makeRole([
    { point: "闭包", weight: 0.9, source: "jd" },
    { point: "防抖", weight: 0.9, source: "jd" },
    { point: "事件循环", weight: 0.9, source: "jd" },
    { point: "陌生考点zzz", weight: 0.9, source: "jd" },
  ]);
  const { items, gaps } = todayFor(roleId, 10);
  assert.equal(gaps.length, 4, "缺口台账含 mastered 那条（就绪度要用）");
  assert.equal(items.length, 3, "已掌握不进清单 → 4 条里剩 3 条");
  assert.ok(!items.some((i) => i.state === "mastered"), "清单里不得出现 mastered");
  for (let i = 1; i < items.length; i++) {
    assert.ok(items[i - 1].priority >= items[i].priority, "必须按 priority 降序");
  }
  for (const it of items) {
    assert.ok(it.reason && it.reason.length > 0, "reason 必须非空");
    assert.ok(it.display && it.display.length > 0, "展示用原词必须非空");
  }
  // limit 生效
  assert.equal(todayFor(roleId, 1).items.length, 1, "limit=1 → 1 条");
  assert.equal(todayFor(roleId, 2).items.length, 2, "limit=2 → 2 条");
});

test("今日清单：limit=0/负数/非数字回落默认 20 且不崩（定稿 A6 的 clamp 口径）", () => {
  addChallenge({ id: "c_x", title: "防抖", done: 0, wrongCount: 1 });
  const roleId = makeRole([{ point: "防抖", weight: 0.9, source: "jd" }]);
  const { gaps } = todayFor(roleId);
  assert.equal(R.buildDailyPlan(gaps, 0).length, 1, "limit=0 回落默认（此处只有 1 条缺口）");
  assert.equal(R.buildDailyPlan(gaps, -5).length, 1);
  assert.equal(R.buildDailyPlan(gaps, "abc").length, 1);
  assert.equal(R.buildDailyPlan(gaps, 1e9).length, 1, "超大 limit 被 clamp 到 100，不得抛/不得全表扫爆");
  assert.deepEqual(R.buildDailyPlan([], 5), [], "空缺口 → 空清单");
});

// ============================================================
// 四、防回退：readiness_gaps 的列集合必须冻结在 v8（不得偷偷加 point_raw 之类的新列）
// ============================================================

test("防回退：readiness_gaps 列集合恒等于 v8 的 9 列，且不含 point_raw（display 走 required_points 映射）", () => {
  // 定稿裁决：原词 pointRaw/point_raw **不落库**（v8 冻结、不加 v9）。展示用原词由
  // target_roles.required_points 映射补出（GapRow.display）。若有人给表加 point_raw 列并改走它，
  // 就会出现"同一条数据两条来源"的静默行为切换——这条断言把 schema 钉死。
  const cols = db.prepare("PRAGMA table_info(readiness_gaps)").all().map((c) => c.name);
  assert.deepEqual(
    cols.slice().sort(),
    ["evidence", "id", "need", "point", "priority", "role_id", "source", "state", "updated_at"].sort(),
    `readiness_gaps 列集合必须冻结在 v8（实得 ${cols.join(",")}）`
  );
  assert.ok(!cols.includes("point_raw"), "不得新增 point_raw 列（原词走 required_points 映射）");
  // v9 只新增 daily_action_log 表，未改 readiness_gaps 列——列集合断言保持不变即证明这一点
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 15, "新增表后，就绪度列集合仍保持稳定（版本随 MIGRATIONS 推进）");
  // 说明：实现侧**不存在** hasColumn("readiness_gaps","point_raw") 分支（Lead 裁决后已删），
  // 因此这里不做"源码文本断言"（太脆），只钉运行期 schema —— 列集合一旦被改宽，上面两条必然红。
});

test("防回退：target_roles 列集合恒等于 v8 的 9 列（迁移不得被顺手改宽）", () => {
  const cols = db.prepare("PRAGMA table_info(target_roles)").all().map((c) => c.name).sort();
  assert.deepEqual(cols, ["company", "created_at", "id", "jd_text", "required_points", "source_job_id", "status", "title", "updated_at"]);
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='target_roles'").all().map((r) => r.name);
  assert.ok(idx.includes("idx_target_roles_status"), "v8 的状态索引必须存在（/roles 只回 active 靠它）");
});
