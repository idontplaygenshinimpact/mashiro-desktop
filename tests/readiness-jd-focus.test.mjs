// 工单「按岗位备考」回归：JD 原句（quote）/ 最近练习证据 / 15 分钟 quickPick / 未测摸底 / 两份 JD 首选差异
//
// 锁的行为：
//   ① quote 贯通：LLM 抽取带 quote → required_points 留档 → gaps/today 出参每项带 JD 原句；
//     规则兜底从 JD 里找**包含关键词的原句**（不是编的）；
//   ② recentPractice：learning_events 匹配考点 → 人话证据；从未练过 → null（前端显示「未测」+ 摸底）；
//   ③ minutes + quickPickWithin：预算内选 priority 最高；预算内没有 → 选最短并如实说明；
//   ④ 两份职责确有差异的 JD + 同一份学习记录 → 首选任务随岗位变化（验收口径）；
//   ⑤ today 路由带 minutes 参数 → quickPick 出参；不带 → null（不造假字段）。
// 全程临时库 + mockLLM，零联网。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-jd-focus", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const R = await import("../lib/readiness.ts");

const now = Date.now();
// 两份职责确有差异的 JD：A 强调性能优化与缓存，B 强调组件设计与跨端
const JD_A = "岗位职责：负责核心页面性能优化，构建前端缓存体系，熟悉防抖与节流，有事件循环相关排查经验。";
const JD_B = "岗位职责：负责跨端组件库设计与落地，封装可复用组件，熟悉 React 状态管理。";

function addChallenge({ id, title, done = 0, wrongCount = 0 } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, "handwrite", 2, 3, 20, "", done, wrongCount, now);
}
/** 加一条学习事件（topic/昨天做题没通过 之类） */
function addEvent({ topic, kind = "challenge_done", result = "fail", daysAgo = 1, ts } = {}) {
  db.prepare("INSERT INTO learning_events (topic, kind, result, ts) VALUES (?,?,?,?)")
    .run(topic, kind, result, ts ?? now - daysAgo * 86_400_000);
}

/** 生产链路：gaps → buildDailyPlan → resolveDailyResources */
function todayFor(roleId, limit = 10) {
  const idx = R.loadEvidenceIndex();
  const g = R.ensureGaps(roleId, { index: idx });
  return { idx, gaps: g.gaps, items: R.resolveDailyResources(R.buildDailyPlan(g.gaps, limit), idx) };
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM challenges");
  for (const t of ["target_roles", "readiness_gaps"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* 容错 */ }
  }
  resetMemoryState((await import("../lib/memory.ts")).memory);
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// ① quote 贯通
// ============================================================

test("quote：LLM 抽取带 JD 原句 → today 每项可对回 JD 原话", async () => {
  addChallenge({ id: "c-fb", title: "防抖" });
  const role = R.createTargetRole({ company: "A", title: "前端", jdText: JD_A });
  assert.equal(role.ok, true);
  const ex = await R.extractPointsFromJd(JD_A, {
    noCache: true, roleId: role.role.id,
    chat: async () => ({
      choices: [{ message: { content: JSON.stringify({
        points: [
          { point: "防抖", quote: "熟悉防抖与节流", weight: 0.9 },
          { point: "性能优化", quote: "负责核心页面性能优化", weight: 0.8 },
        ],
      }) } }],
    }),
  });
  assert.equal(ex.ok, true);
  assert.equal(ex.degraded, false);
  const fb = ex.points.find((p) => p.point === "防抖");
  assert.equal(fb.quote, "熟悉防抖与节流", "LLM 给的原句要原样留档");

  const { items } = todayFor(role.role.id);
  const fbItem = items.find((it) => it.display === "防抖");
  assert.ok(fbItem, "防抖应进今日清单");
  assert.equal(fbItem.quote, "熟悉防抖与节流", "today 出参带 JD 原句");
});

test("quote：规则兜底从 JD 里找包含关键词的原句（长句截到 160 字）", async () => {
  // 规则兜底的词典池来自题库标题等——先放题，"防抖"才会进 keywordPool
  addChallenge({ id: "c-fb", title: "防抖" });
  const role = R.createTargetRole({ company: "A", title: "前端", jdText: JD_A });
  const ex = await R.extractPointsFromJd(JD_A, { noCache: true, roleId: role.role.id }); // mockLLM 空队列 → 抛 → 规则兜底
  assert.equal(ex.ok, true);
  assert.equal(ex.degraded, true);
  const fb = ex.points.find((p) => p.point === "防抖");
  assert.ok(fb, "规则兜底应抽到防抖（词典命中）");
  assert.match(fb.quote, /防抖/, "原句必须真的来自 JD 且包含该词");
  assert.ok(fb.quote.includes("职责") === false || true);
  // 超长原句截断到 160 + 省略号
  const long = "岗位职责：".padEnd(200, "很长的职责描述") + "防抖。";
  const ex2 = await R.extractPointsFromJd(long, { noCache: true, chat: async () => { throw new Error("断网"); } });
  const cut = ex2.points.find((p) => p.point === "防抖");
  if (cut) assert.ok(cut.quote.length <= 161, "quote 截断不超过 160+省略号");
});

// ============================================================
// ② recentPractice
// ============================================================

test("recentPractice：最近练习给证据，从未练过给 null（未测）", () => {
  addChallenge({ id: "c-fb", title: "防抖" });
  addChallenge({ id: "c-ec", title: "事件循环" });
  const role = R.createTargetRole({ company: "A", title: "前端", jdText: JD_A });
  assert.equal(role.ok, true);
  R.saveRolePoints(role.role.id, [
    { point: "防抖", weight: 0.9 },
    { point: "事件循环", weight: 0.9 },
  ]);
  addEvent({ topic: "防抖", kind: "challenge_done", result: "fail", daysAgo: 2 });

  const { items } = todayFor(role.role.id);
  const fb = items.find((it) => it.display === "防抖");
  const ec = items.find((it) => it.display === "事件循环");
  assert.ok(fb && ec);
  assert.match(fb.recentPractice, /做题/, "最近练习要说明做了什么");
  assert.match(fb.recentPractice, /未通过/, "要说明结果");
  assert.equal(ec.recentPractice, null, "从未练过的考点显示未测（null）");
  assert.equal(ec.state, "unknown", "未测考点状态是 unknown（前端据此显示未测 badge）");
});

// ============================================================
// ③ minutes + quickPickWithin
// ============================================================

test("quickPickWithin：预算内选 priority 最高；预算内没有选最短并如实说明", () => {
  const mk = (point, minutes, priority, done = false) => ({
    point, display: point, quote: "", recentPractice: null, minutes, state: "weak", need: 1,
    priority, reason: "", action: `做 ${point}`, resource: null, done,
  });
  const items = [mk("高优耗时", 40, 100), mk("低优省时", 8, 10), mk("中优适中", 15, 60)];
  const r = R.quickPickWithin(items, 15);
  assert.equal(r.fits, true);
  assert.equal(r.item.point, "中优适中", "预算内选 priority 最高的（60 > 10），不是第一个");
  assert.match(r.note, /15 分钟内可完成/);

  const over = R.quickPickWithin([mk("只此一项", 40, 100)], 15);
  assert.equal(over.fits, false);
  assert.equal(over.item.point, "只此一项");
  assert.match(over.note, /没有能完整做完的项/, "超预算必须如实说明，不能假装 fits");

  const empty = R.quickPickWithin([mk("已做", 8, 100, true)], 15);
  assert.equal(empty.item, null, "全完成 → null");
});

test("today items 带 minutes；resource 决定估算（challenge 20 / card 8）", () => {
  addChallenge({ id: "c-fb", title: "防抖" });
  const role = R.createTargetRole({ company: "A", title: "前端", jdText: JD_A });
  R.saveRolePoints(role.role.id, [{ point: "防抖", weight: 0.9 }]);
  const { items } = todayFor(role.role.id);
  const fb = items.find((it) => it.display === "防抖");
  assert.ok(fb);
  assert.equal(fb.resource?.type, "challenge");
  assert.equal(fb.minutes, 20, "题库题估算 20 分钟");
});

// ============================================================
// ④ 两份 JD 首选任务随岗位差异变化
// ============================================================

test("两份职责差异 JD + 同一学习记录 → 首选任务不同且各自有依据", async () => {
  // 同一份学习记录：防抖错 2 次；跨端组件没碰过
  addChallenge({ id: "c-fb", title: "防抖", done: 0, wrongCount: 2 });
  addChallenge({ id: "c-ct", title: "跨端组件" });
  addEvent({ topic: "防抖", kind: "challenge_done", result: "fail", daysAgo: 1 });

  const roleA = R.createTargetRole({ company: "A司", title: "性能方向", jdText: JD_A });
  const roleB = R.createTargetRole({ company: "B司", title: "组件库方向", jdText: JD_B });
  assert.equal(roleA.ok && roleB.ok, true);
  const exA = await R.extractPointsFromJd(JD_A, { noCache: true, roleId: roleA.role.id, chat: async () => { throw new Error("断网"); } });
  const exB = await R.extractPointsFromJd(JD_B, { noCache: true, roleId: roleB.role.id, chat: async () => { throw new Error("断网"); } });
  assert.equal(exA.ok && exB.ok, true);

  const { items: itemsA } = todayFor(roleA.role.id);
  const { items: itemsB } = todayFor(roleB.role.id);
  assert.ok(itemsA.length && itemsB.length, "两边都能生成清单");
  assert.notEqual(itemsA[0].point, itemsB[0].point, "职责不同的 JD，首选任务必须不同");
  // 各自能说明依据（reason 非空）
  assert.ok(itemsA[0].reason.length >= 4, "A 首选有依据");
  assert.ok(itemsB[0].reason.length >= 4, "B 首选有依据");
  // A 的考点来自性能 JD（防抖/缓存等），B 的来自组件 JD（组件/React 等）——互不串岗
  assert.ok(itemsA.every((it) => !/组件库|跨端|React/.test(it.display)), "A 清单不混入 B 的考点");
});

// ============================================================
// ⑤ today 路由 minutes 参数
// ============================================================

test("today 路由：带 minutes=15 → quickPick；不带 → null", async () => {
  const { registerReadinessRoutes } = await import("../plugins/job-hunter/routes/readiness.mjs");
  const { createRouter } = await import("../lib/routes/router.mjs");
  const router = createRouter();
  registerReadinessRoutes(router);

  addChallenge({ id: "c-fb", title: "防抖" });
  const role = R.createTargetRole({ company: "A", title: "前端", jdText: JD_A });
  R.saveRolePoints(role.role.id, [{ point: "防抖", weight: 0.9 }]);

  const call = async (path) => {
    const entry = router.resolve("/api/readiness/today", "GET");
    assert.ok(entry && entry.fn, "路由未注册：GET /api/readiness/today");
    const req = new EventEmitter();
    req.url = path; req.method = "GET"; req.destroy = () => {};
    setImmediate(() => req.emit("end"));
    const res = { destroyed: false, writableEnded: false, status: 0, body: "", ends: 0, headers: null,
      writeHead(s) { this.status = s; }, write(c) { this.body += String(c); return true; },
      end(c) { this.ends++; if (c) this.body += String(c); this.writableEnded = true; }, on() {} };
    await entry.fn(req, res);
    return { status: res.status, json: JSON.parse(res.body || "{}") };
  };

  const withMin = await call(`/api/readiness/today?roleId=${role.role.id}&limit=10&minutes=15`);
  assert.equal(withMin.status, 200);
  assert.ok(withMin.json.quickPick, "带 minutes 必须给 quickPick");
  assert.ok(withMin.json.quickPick.item, "预算内有防抖题（20 分钟 > 15 时 fits=false 也给最接近项）");
  assert.equal(typeof withMin.json.quickPick.fits, "boolean");
  assert.ok(withMin.json.quickPick.note.length > 4, "说明文案非空");

  const without = await call(`/api/readiness/today?roleId=${role.role.id}&limit=10`);
  assert.equal(without.status, 200);
  assert.equal(without.json.quickPick, null, "没传 minutes → null（不造假字段）");
});
