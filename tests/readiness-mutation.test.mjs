// 就绪度闭环 · AC10 反向验证：把**错误实现**注入进来，证明前面那些断言真的有牙齿
//
// 为什么要这个文件：一组全绿的单测可能只是"断言写太松"（恒真）。AC10 要求"注入回归时能变红"。
// 做法（任务允许的"参数覆盖"形式，**不污染任何仓库文件**）：
//   把真实用例里的断言抽成**以被测函数为参数**的函数，然后拿同一个断言跑两遍：
//     ① 跑真实实现 → 必须通过（证明断言不是恒假，与其它用例文件同源）
//     ② 跑注入的错误实现（mutant）→ 必须抛 AssertionError（证明断言不是恒真）
//   ③ 把 mutant 下的真实失败信息打到 stderr，作为"它会红"的可复查证据
// 三个 mutant 一一对应任务要求的三条：priority 公式 / 就绪度公式（null≠0）/ 降级路径。
// 全程临时库（setupTempDb）+ 注入 chat（零联网）。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-mutation", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const REAL = await import("../lib/readiness.ts");
const now = Date.now();
const JD = "岗位要求：熟悉 防抖 与 事件循环。";

function addChallenge({ id, title, done = 0, wrongCount = 0 } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, "handwrite", 2, 3, 20, "", done, wrongCount, now);
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM challenges");
  try { db.exec("DELETE FROM target_roles"); } catch { /* ignore */ }
  try { db.exec("DELETE FROM readiness_gaps"); } catch { /* ignore */ }
  resetMemoryState(memory);
});

after(() => { cleanupTempDb(dbDir); });

/** 在 mutant 上跑断言，返回它抛出的 AssertionError（严格校验类型，防"因为别的原因炸了"被当成证明） */
function captureAssertionError(fn) {
  try {
    const r = fn();
    if (r && typeof r.then === "function") throw new Error("ASYNC_NOT_SUPPORTED");
    return null;
  } catch (e) {
    return e;
  }
}
async function captureAssertionErrorAsync(fn) {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}
function assertIsAssertionError(err, label) {
  assert.ok(err, `${label}: 错误实现下断言**没有**变红 —— 说明这条断言是恒真的，等于没测`);
  assert.ok(err instanceof assert.AssertionError, `${label}: 必须是被断言打红（AssertionError），实得 ${err?.name}: ${err?.message}`);
}
/** 把 mutant 下的真实失败信息留痕（stderr 是安全通道，不污染 node:test 的 stdout 协议） */
function report(label, err) {
  console.error(`[AC10 反向验证] ${label} → 断言在错误实现下变红：${String(err.message).split("\n")[0]}`);
}

// ============================================================
// 断言集（与 tests/readiness-priority.test.mjs / readiness-score.test.mjs 同源）
// 参数化 = 被测实现可替换，这样才能"同一套断言跑真实实现与错误实现"
// ============================================================

/** priority 公式断言（对应 readiness-priority.test.mjs 第 1、2 条） */
function assertPriorityContract(computePriority, W) {
  assert.equal(computePriority({ need: 1, state: "unknown" }), W.W_NEED);
  assert.equal(computePriority({ need: 0, state: "unknown" }), 0);
  assert.equal(computePriority({ need: 1, state: "weak" }), W.W_NEED + W.W_WEAK);
  assert.equal(computePriority({ need: 1, state: "mastered" }), W.W_NEED - W.W_DONE);
  assert.equal(computePriority({ need: 1, state: "weak", interviewDeficit: 1 }), W.W_NEED + W.W_WEAK + W.W_INTERVIEW);
  // 单调性：弱项优先
  assert.ok(computePriority({ need: 1, state: "weak" }) > computePriority({ need: 1, state: "learning" }));
  assert.ok(computePriority({ need: 1, state: "unknown" }) > computePriority({ need: 1, state: "mastered" }));
}

/** 就绪度断言 A：全块缺席 → score null（必须在 weak_cleared_count=0 时调用） */
function assertAllAbsentContract(computeReadiness) {
  const empty = computeReadiness([], { interviews: [], weakPoints: [] });
  assert.equal(empty.score, null, "全块缺席必须 score=null（不是 0）");
  assert.equal(empty.parts.interviewDim.value, null, "无有效面试必须 interviewDim.value=null（不是 0）");
  assert.equal(empty.parts.interviewDim.available, false);
  assert.equal(empty.coverage, 0, "零数据支撑 → coverage=0");
}
/** 就绪度断言 B：部分缺席 → 缺席块退出分母（需 weak_cleared_count=3 且 1 条未清薄弱点） */
function assertReadinessContract(computeReadiness, gaps, idx) {
  const r = computeReadiness(gaps, idx);
  assert.equal(r.parts.interviewDim.value, null, "无面试 → null，且不得计入分母");
  assert.equal(r.coverage, Math.round(((3 + 1) / 6) * 10000) / 10000, "缺席块要从分母剔除（只有 jd(3) + weakCleared(1) 可用）");
  assert.equal(r.parts.jdCoverage.value, 0.4375, "四档值加权 (1+0.5+0.25+0)/4");
  assert.equal(r.parts.weakCleared.value, 0.75, "3/(3+1)");
}

/** 降级断言（对应 readiness-degrade.test.mjs 第 1 条：LLM 抛错时绝不抛出去） */
async function assertDegradeContract(extractPointsFromJd, opts) {
  let r;
  await assert.doesNotReject(async () => {
    r = await extractPointsFromJd(JD, opts);
  }, "LLM 不可用时 extract 绝不允许抛 —— 抛出去就是路由 500（AC7 的红线）");
  assert.equal(r.degraded, true, "必须显式标记 degraded");
}

// ============================================================
// 一、真实实现：同一套断言必须通过（证明断言有可满足性）
// ============================================================

test("AC10 基线：同一套断言跑真实实现必须全绿（否则后面的『变红』证明无意义）", async () => {
  assert.doesNotThrow(() => assertPriorityContract(REAL.computePriority, REAL.PRIORITY_WEIGHTS), "priority 断言在真实实现上必须通过");
  // 全缺席断言必须在 weak_cleared_count 未设置（=0）时跑，否则 weakCleared 块是"有数据"的
  assert.doesNotThrow(() => assertAllAbsentContract(REAL.computeReadiness), "全缺席断言在真实实现上必须通过");

  const gaps = [
    { need: 1, state: "mastered" }, { need: 1, state: "learning" },
    { need: 1, state: "weak" }, { need: 1, state: "unknown" },
  ];
  const idx = { interviews: [], weakPoints: [{ topic: "x" }] };
  db.prepare("INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('weak_cleared_count','3',?)").run(now);
  assert.doesNotThrow(() => assertReadinessContract(REAL.computeReadiness, gaps, idx), "就绪度断言在真实实现上必须通过");

  addChallenge({ id: "c1", title: "防抖" });
  await assert.doesNotReject(
    () => assertDegradeContract(REAL.extractPointsFromJd, { noCache: true, chat: async () => { throw new Error("断网（模拟）"); } }),
    "降级断言在真实实现上必须通过"
  );
});

// ============================================================
// 二、注入错误实现 → 同一套断言必须变红
// ============================================================

test("AC10-①：priority 注入『漏掉 weak 加成』→ 真实断言变红（弱项不再优先）", () => {
  const w = REAL.PRIORITY_WEIGHTS;
  // mutant：忘了 weak 的 W_WEAK 加成（最容易漏的一项，后果是弱项不再插队）
  const mutant = ({ need, state, interviewDeficit = 0 }) => {
    let p = Number(need) ? w.W_NEED : 0;
    if (state === "mastered") p -= w.W_DONE;
    p += w.W_INTERVIEW * Math.max(0, Math.min(1, Number(interviewDeficit) || 0));
    return Math.round(p * 100) / 100;
  };
  const err = captureAssertionError(() => assertPriorityContract(mutant, w));
  assertIsAssertionError(err, "AC10-① priority");
  report("AC10-① priority 漏 weak 加成", err);

  // 补一刀：换一种更隐蔽的错误（符号写反）也必须被抓到
  const mutant2 = ({ need, state }) => (Number(need) ? w.W_NEED : 0) + (state === "mastered" ? w.W_DONE : 0);
  const err2 = captureAssertionError(() => assertPriorityContract(mutant2, w));
  assertIsAssertionError(err2, "AC10-① priority（mastered 符号写反）");
  report("AC10-① priority mastered 符号写反", err2);
});

test("AC10-②：就绪度注入『无面试记 0 分』→ 真实断言变红（AC6 的 null≠0 被破坏）", () => {
  db.prepare("INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('weak_cleared_count','3',?)").run(now);
  const gaps = [
    { need: 1, state: "mastered" }, { need: 1, state: "learning" },
    { need: 1, state: "weak" }, { need: 1, state: "unknown" },
  ];
  const idx = { interviews: [], weakPoints: [{ topic: "x" }] };
  // mutant：把"没数据"当成"0 分"（最典型的实现错误：null 一律 ?? 0，还照样计入分母）
  const mutant = (g, i) => {
    const r = REAL.computeReadiness(g, i);
    const iv = r.parts.interviewDim;
    return { ...r, parts: { ...r.parts, interviewDim: { ...iv, value: iv.value ?? 0, available: true } } };
  };
  const err = captureAssertionError(() => assertAllAbsentContract(mutant));
  assertIsAssertionError(err, "AC10-② 就绪度 null→0");
  report("AC10-② 就绪度把无面试当 0 分", err);
  const err1b = captureAssertionError(() => assertReadinessContract(mutant, gaps, idx));
  assertIsAssertionError(err1b, "AC10-② 就绪度 null→0（部分缺席口径）");

  // 第二种：漏掉 coverage（没有"分数有多少数据支撑"这个信号）
  const mutant2 = (g, i) => ({ ...REAL.computeReadiness(g, i), coverage: 1 });
  const err2 = captureAssertionError(() => assertAllAbsentContract(mutant2));
  assertIsAssertionError(err2, "AC10-② coverage 恒 1");
  report("AC10-② coverage 被写死为 1", err2);
});

test("AC10-③：降级路径注入『LLM 失败直接抛』→ 真实断言变红（路由会 500）", async () => {
  addChallenge({ id: "c1", title: "防抖" });
  // mutant：没包 try/catch，LLM 异常直接穿透（这正是"任何失败不得 500"要防的写法）
  const mutant = async (jd, opts = {}) => {
    if (opts.chat) await opts.chat([{ role: "user", content: jd }]); // 未捕获 → 抛出
    return REAL.extractPointsFromJd(jd, opts);
  };
  const err = await captureAssertionErrorAsync(() =>
    assertDegradeContract(mutant, { noCache: true, chat: async () => { throw new Error("断网（模拟）"); } })
  );
  assertIsAssertionError(err, "AC10-③ 降级路径");
  report("AC10-③ LLM 失败直接抛（不降级）", err);
});

// ============================================================
// 三、验收 D10 补强：四档映射 / jdCoverage 分母 / 丢失考点不计入分母
//    （独立验收指出前 8 个 mutant 没覆盖这三处，而 D4/D5 两个真缺陷正落在这里）
// ============================================================

/** 只用 jd 块可用的最小索引（无面试、无薄弱点） */
const EMPTY_IDX = { interviews: [], weakPoints: [] };
const LONG_POINT = "超长考点" + "很长".repeat(25); // 54 字：旧实现 max(40) 会静默丢弃

/** 四档映射断言：每一档的分值都必须精确（值错一位则整条公式全错） */
function assertTierContract(computeReadiness, valueOf) {
  for (const state of ["mastered", "learning", "weak", "unknown"]) {
    const r = computeReadiness([{ need: 1, state }], EMPTY_IDX);
    assert.equal(r.parts.jdCoverage.value, valueOf(state), `${state} 档的分值必须是 ${valueOf(state)}`);
  }
}
/** 分母口径断言：分母只数 need=1，非要求考点不得稀释掌握度 */
function assertDenominatorContract(computeReadiness) {
  const r = computeReadiness([{ need: 1, state: "mastered" }, { need: 0, state: "unknown" }], EMPTY_IDX);
  assert.equal(r.parts.jdCoverage.denominator, 1, "jdCoverage 分母只数 need=1");
  assert.equal(r.parts.jdCoverage.value, 1, "非要求考点不得把掌握度从 1 稀释成 0.5");
}
/** 超长考点断言：不得被丢弃（丢了就从分母消失），截断必须保留前缀 */
function assertLongPointContract(parseReport, longPoint) {
  const rep = parseReport([{ point: longPoint, weight: 0.9, source: "jd" }]);
  assert.ok(
    rep.points.length >= 1,
    "超长考点不得被丢弃——丢了它就从 jdCoverage 分母消失，整块变『无数据』被剔除，分数反而升高（D4）"
  );
  assert.ok(String(longPoint).startsWith(String(rep.points[0].point).slice(0, 4)), "截断必须保留原文前缀");
}

test("AC10 基线（D10 补强）：四档映射 / 分母口径 / 超长考点三套断言在真实实现上必须全绿", () => {
  assert.doesNotThrow(() => assertTierContract(REAL.computeReadiness, (s) => REAL.STATE_VALUE[s]), "四档映射断言必须通过");
  assert.doesNotThrow(() => assertDenominatorContract(REAL.computeReadiness), "分母口径断言必须通过");
  assert.doesNotThrow(() => assertLongPointContract(REAL.parseRequiredPointsReport, LONG_POINT), "超长考点断言必须通过");
});

test("AC10-④：注入『learning 档记 0 分』→ 四档映射断言变红（公式基石错一位）", () => {
  const wrong = { ...REAL.STATE_VALUE, learning: 0 }; // BUG：把 learning 记成 0
  const mutant = (gaps, idx) => {
    const r = REAL.computeReadiness(gaps, idx);
    const required = gaps.filter((g) => g.need === 1);
    const sum = required.reduce((s, g) => s + (wrong[g.state] ?? 0), 0);
    const val = required.length ? sum / required.length : null;
    return { ...r, parts: { ...r.parts, jdCoverage: { ...r.parts.jdCoverage, value: val, numerator: sum } } };
  };
  const err = captureAssertionError(() => assertTierContract(mutant, (s) => REAL.STATE_VALUE[s]));
  assertIsAssertionError(err, "AC10-④ 四档映射");
  report("AC10-④ learning 档被记 0 分", err);

  // 第二种隐蔽错法：weak 记 0（弱项在就绪度里完全不计分）
  const wrong2 = { ...REAL.STATE_VALUE, weak: 0 };
  const mutant2 = (gaps, idx) => {
    const r = REAL.computeReadiness(gaps, idx);
    const required = gaps.filter((g) => g.need === 1);
    const sum = required.reduce((s, g) => s + (wrong2[g.state] ?? 0), 0);
    return { ...r, parts: { ...r.parts, jdCoverage: { ...r.parts.jdCoverage, value: required.length ? sum / required.length : null } } };
  };
  const err2 = captureAssertionError(() => assertTierContract(mutant2, (s) => REAL.STATE_VALUE[s]));
  assertIsAssertionError(err2, "AC10-④ weak 档记 0");
  report("AC10-④ weak 档被记 0 分", err2);
});

test("AC10-⑤：注入『need=0 也计入分母』→ 分母口径断言变红（掌握度被非要求考点稀释）", () => {
  const mutant = (gaps, idx) => {
    const r = REAL.computeReadiness(gaps, idx);
    const required = gaps.filter((g) => g.need === 1);
    const sum = required.reduce((s, g) => s + (REAL.STATE_VALUE[g.state] ?? 0), 0);
    const allCount = gaps.length; // BUG：分母用了全部考点（含 need=0）
    const val = allCount ? sum / allCount : null;
    return { ...r, parts: { ...r.parts, jdCoverage: { ...r.parts.jdCoverage, value: val, numerator: sum, denominator: allCount || null } } };
  };
  const err = captureAssertionError(() => assertDenominatorContract(mutant));
  assertIsAssertionError(err, "AC10-⑤ 分母含 need=0");
  report("AC10-⑤ need=0 被计入 jdCoverage 分母", err);
});

test("AC10-⑥：注入『超长考点静默丢弃』（复刻 D4）→ 超长考点断言变红", () => {
  // BUG：复刻旧实现 —— zod `.max(40)` 让超长条目被过滤掉，且 dropped 不计数（静默）
  const mutantParse = (raw) => {
    const arr = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
    const points = (Array.isArray(arr) ? arr : [])
      .filter((p) => String(p?.point || "").length <= 40)
      .map((p) => ({ point: String(p.point), weight: Number(p.weight) || 0.8, source: "jd" }));
    return { points, dropped: 0, truncated: 0 };
  };
  const err = captureAssertionError(() => assertLongPointContract(mutantParse, LONG_POINT));
  assertIsAssertionError(err, "AC10-⑥ 超长考点静默丢弃");
  report("AC10-⑥ 超长考点被静默丢弃（D4 复刻）", err);

  // 补一刀：即便"丢弃但会计数"，条目本身也不得从 points 里消失（否则仍会退出分母）
  const mutantParse2 = (raw) => ({ ...mutantParse(raw), dropped: 1 });
  const err2 = captureAssertionError(() => assertLongPointContract(mutantParse2, LONG_POINT));
  assertIsAssertionError(err2, "AC10-⑥ 丢弃但有计数");
  report("AC10-⑥ 超长考点被丢弃（即便 dropped 有计数，也不得从分母消失）", err2);
});

// ============================================================
// 四、断言强度自检：把断言喂给"恒真/恒假"实现，必须能区分
// ============================================================

test("AC10 自检：断言对『恒 0』实现必须变红（防断言写太松变成恒真）", async () => {
  const err = captureAssertionError(() => assertPriorityContract(() => 0, REAL.PRIORITY_WEIGHTS));
  assertIsAssertionError(err, "priority 恒 0");
  report("priority 恒返回 0", err);

  const err2 = captureAssertionError(() => assertReadinessContract(
    () => ({ score: 0, coverage: 0, formula: "", parts: { jdCoverage: { value: 0, available: true }, interviewDim: { value: 0, available: true }, weakCleared: { value: 0, available: true } } }),
    [], { interviews: [], weakPoints: [] }
  ));
  assertIsAssertionError(err2, "就绪度恒 0");
  report("就绪度恒返回 0（不区分 null）", err2);

  const err3 = await captureAssertionErrorAsync(() => assertDegradeContract(async () => ({ degraded: false, ok: true, points: [] }), {}));
  assertIsAssertionError(err3, "extract 恒 degraded:false");
  report("extract 恒 degraded:false", err3);
});

test("AC10 自检：assertIsAssertionError 本身不得放过『没变红』（证明这套方法不是自我安慰）", () => {
  // 若错误实现下断言**没**变红，captureAssertionError 返回 null，assertIsAssertionError 必须报错
  const notRed = captureAssertionError(() => assert.equal(1, 1));
  assert.equal(notRed, null, "前置：这条断言确实不会红");
  assert.throws(() => assertIsAssertionError(notRed, "自检"), assert.AssertionError, "必须拒绝『没变红』的情况");
  // 非 AssertionError 的异常（例如 TypeError）不得被当成"断言变红"
  const typeErr = captureAssertionError(() => { throw new TypeError("不是断言失败"); });
  assert.throws(() => assertIsAssertionError(typeErr, "自检"), assert.AssertionError, "必须区分 AssertionError 与其它异常");
});

// ============================================================
// 五、路由层注入（证明 tests/readiness-routes.test.mjs 的"人话"断言有牙齿）
//    真实翻车史：zod 契约层拦 roleId → 400 {error:"VALIDATION_ERROR"}，面板原样上屏英文代号。
//    这里把"退回契约层校验"这个错误实现真的跑一遍，证明路由 1 的断言会红。
// ============================================================

/** 极简 res（契约层只需 writeHead/end/writableEnded/destroyed） */
function bareRes() {
  return {
    destroyed: false, writableEnded: false, status: 0, body: "", ends: 0,
    writeHead(s) { this.status = s; },
    end(c) { this.ends++; if (c) this.body += String(c); this.writableEnded = true; },
  };
}
/** 路由 1 的断言（与 tests/readiness-routes.test.mjs 同源，参数化为"取响应"的函数） */
function assertHumanReadable400(getResponse, { status, body }) {
  assert.equal(status, 400);
  assert.equal(body.error, "roleId 必填——请先选择一个目标岗位", `面板会把 error 原样上屏：${JSON.stringify(body)}`);
  assert.ok(!JSON.stringify(body).includes("VALIDATION_ERROR"), `英文代号不得上屏：${JSON.stringify(body)}`);
  assert.equal(getResponse().ends, 1, "只写一次响应");
}

test("AC10-⑦：注入『退回 zod 契约层拦 roleId』（把缺参交给 input schema）→ 路由 1 的人话断言变红", async () => {
  const { withContract } = await import("../lib/routes/contract.mjs");
  const { z } = await import("zod");

  // BUG 复刻：用 input 契约拦缺参（旧写法）。zod 失败体是 {error:"VALIDATION_ERROR",issues:[...]}
  const mutant = withContract(() => ({ ok: true }), {
    input: z.object({ roleId: z.string().min(1, "roleId 必填——请先选择一个目标岗位") }),
    output: z.object({ ok: z.literal(true) }),
    src: "query",
  });
  const res = bareRes();
  await mutant({ url: "/api/readiness/gaps" }, res); // 不带 query → roleId 缺失
  const body = JSON.parse(res.body);

  const err = captureAssertionError(() => assertHumanReadable400(() => res, { status: res.status, body }));
  assertIsAssertionError(err, "AC10-⑦ zod 拦 roleId");
  report("AC10-⑦ 退回 zod 契约层校验（英文代号 VALIDATION_ERROR 上屏）", err);

  // 对照：真实实现（handler 自己判空写 400 人话）必须通过同一套断言
  const { createRouter } = await import("../lib/routes/router.mjs");
  const { registerReadinessRoutes } = await import("../plugins/job-hunter/routes/readiness.mjs");
  const router = createRouter();
  registerReadinessRoutes(router);
  const entry = router.resolve("/api/readiness/gaps", "GET");
  const realRes = bareRes();
  await entry.fn({ url: "/api/readiness/gaps", method: "GET" }, realRes);
  assert.doesNotThrow(
    () => assertHumanReadable400(() => realRes, { status: realRes.status, body: JSON.parse(realRes.body) }),
    "真实实现必须通过同一套人话断言（否则这套断言没有可满足性）"
  );
});
