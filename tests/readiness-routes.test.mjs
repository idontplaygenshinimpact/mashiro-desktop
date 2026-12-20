// 就绪度闭环 · 路由层白盒单测（/api/readiness/* 的 7 条 withContract 路由）
//
// 为什么必须有这一层（不是重复 lib 单测）：**面板把 `error` 字段原样上屏**（panel-readiness.js），
// 所以"错误文案"本身就是用户界面。这条链路上已经真实翻过两次车：
//   ① zod 的英文代号 `VALIDATION_ERROR` 被直接上屏（用户看到英文报错）；
//   ② handler 漏了 `ctx` 形参 → throw → contract.ts 的 500 分支。
// lib 单测全绿也拦不住这两类——它们只存在于"契约层 + handler 接线"之间。
//
// 覆盖（对应 api-dev 交接清单 1–9）：
//   1 缺参一律 400 + 中文人话，**体内不得出现 `VALIDATION_ERROR`**（GET 三条 + POST 两条）；
//   2 只写一次响应（handler 自写终态后 withContract 不得再写 200）；
//   3 归档岗位拒绝写：/extract → 404，且**拦在调 LLM/写库之前**（required_points 未被改动）；
//   4 归档岗位放行读：三条 GET → 200 + `roleStatus:"archived"`（active 岗位为 "active"）；
//   5 不存在的 roleId → 404，且文案里**不得**出现「已归档」（两种 404 不得混为一谈）；
//   6 出参字段存在性：`warnings` 恒为数组；`points[]` 带 `truncated` 键；
//   7 `/roles` 只回 active（归档后列表不含该 id）；
//   8 迁移未完成（两表被删）→ **503 而不是 500**，各入口一致；
//   9 裁决 A4 不回退：JD 为空的岗位 /extract → **200** + degraded:true + reason「JD 为空」。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-routes", { isolateDataDir: true });
mockLLM(); // 空队列即抛 → extract 走规则兜底（绝不真联网）
const { db, runMigrations } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const { createRouter } = await import("../lib/routes/router.mjs");
const { registerReadinessRoutes } = await import("../plugins/job-hunter/routes/readiness.mjs");
const R = await import("../lib/readiness.ts");

const router = createRouter();
registerReadinessRoutes(router);
const now = Date.now();

// ---------- 极简 req/res（契约层只要 on/data/end 与 writeHead/end/writableEnded） ----------
function makeReq(url, body, method) {
  const r = new EventEmitter();
  r.url = url;
  r.method = method;
  r.destroy = () => { /* 契约层的 413 分支会调；这里 no-op */ };
  // setImmediate：确保 readBodyJson 已同步注册好 data/end 监听（Promise executor 是同步执行的）
  setImmediate(() => {
    if (body !== undefined) r.emit("data", Buffer.from(JSON.stringify(body)));
    r.emit("end");
  });
  return r;
}
function makeRes() {
  return {
    destroyed: false, writableEnded: false, status: 0, body: "", ends: 0, headers: null,
    writeHead(s, h) { this.status = s; this.headers = h || null; },
    write(c) { this.body += String(c); return true; },
    end(c) { this.ends++; if (c) this.body += String(c); this.writableEnded = true; },
    on() { /* SSE 错误监听 no-op */ },
  };
}
/** 调一条已注册路由，返回 {status, json, ends, raw} */
async function call(path, { method = "GET", body, query } = {}) {
  const entry = router.resolve(path, method);
  assert.ok(entry && entry.fn, `路由未注册：${method} ${path}`);
  const url = query ? `${path}?${new URLSearchParams(query).toString()}` : path;
  const res = makeRes();
  await entry.fn(makeReq(url, body, method), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* 非 JSON */ }
  return { status: res.status, json, ends: res.ends, raw: res.body };
}

// ---------- 数据准备 ----------
function addChallenge({ id, title, done = 0, wrongCount = 0 } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, "handwrite", 2, 3, 20, "", done, wrongCount, now);
}
/** 走路由建岗位（顺便覆盖 POST /roles 的成功路径） */
async function createRoleVia({ company = "某公司", title = "前端", jdText = "" } = {}) {
  const r = await call("/api/readiness/roles", { method: "POST", body: { company, title, jdText } });
  assert.equal(r.status, 200, `建岗位失败：${r.raw}`);
  assert.equal(r.json.ok, true);
  return r.json.role.id;
}
function makeRole({ points = [], jdText = "" } = {}) {
  const r = R.createTargetRole({ company: "某公司", title: "前端", jdText });
  assert.equal(r.ok, true);
  if (points.length) R.saveRolePoints(r.role.id, points);
  return r.role.id;
}
function dropV8() {
  db.exec("DROP TABLE IF EXISTS readiness_gaps");
  db.exec("DROP TABLE IF EXISTS target_roles");
}
function restoreV8() {
  db.exec("PRAGMA user_version = 7");
  return runMigrations();
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM challenges"); // clearAllTables 不含 challenges（实测）
  for (const t of ["target_roles", "readiness_gaps", "recommendation_events"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* 上个用例可能删过表 */ }
  }
  resetMemoryState(memory);
  if (!R.hasTable("target_roles") || !R.hasTable("readiness_gaps")) restoreV8();
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 1 缺参：400 + 中文人话，体内不得出现英文代号（最高价值——面板原样上屏）
// ============================================================

test("路由 1：POST /extract 缺 roleId / 空 roleId → 400 中文人话，体内无 VALIDATION_ERROR", async () => {
  for (const body of [{}, { roleId: "" }, { roleId: "   " }]) {
    const r = await call("/api/readiness/extract", { method: "POST", body });
    assert.equal(r.status, 400, `body=${JSON.stringify(body)} 应 400，实得 ${r.status}`);
    assert.equal(r.json.error, "roleId 必填——请先选择一个目标岗位", `人话文案不得漂移：${r.raw}`);
    assert.ok(!r.raw.includes("VALIDATION_ERROR"), `英文代号不得上屏：${r.raw}`);
  }
});

test("路由 1：POST /roles/delete 缺 id / 空 id → 400 中文人话，体内无 VALIDATION_ERROR", async () => {
  for (const body of [{}, { id: "" }]) {
    const r = await call("/api/readiness/roles/delete", { method: "POST", body });
    assert.equal(r.status, 400, `body=${JSON.stringify(body)} 应 400，实得 ${r.status}`);
    assert.equal(r.json.error, "id 必填——请指定要归档的目标岗位", `人话文案不得漂移：${r.raw}`);
    assert.ok(!r.raw.includes("VALIDATION_ERROR"), `英文代号不得上屏：${r.raw}`);
  }
});

test("路由 1：三条 GET 缺 roleId → 400 中文人话（query 驱动，不是 body）", async () => {
  for (const path of ["/api/readiness/gaps", "/api/readiness/today", "/api/readiness/readiness"]) {
    const r = await call(path); // 不带 query
    assert.equal(r.status, 400, `${path} 应 400，实得 ${r.status}（raw=${r.raw}）`);
    assert.equal(r.json.error, "roleId 必填——请先选择一个目标岗位", `${path} 人话文案不得漂移：${r.raw}`);
    assert.ok(!r.raw.includes("VALIDATION_ERROR"), `${path} 英文代号不得上屏：${r.raw}`);
  }
});

test("路由 1 反向：合法入参不得复用 400 文案（防『所有请求都回同一句人话』的假护栏）", async () => {
  const roleId = await createRoleVia({ jdText: "熟悉 防抖" });
  addChallenge({ id: "c1", title: "防抖" });
  for (const path of ["/api/readiness/gaps", "/api/readiness/today", "/api/readiness/readiness"]) {
    const r = await call(path, { query: { roleId } });
    assert.equal(r.status, 200, `${path} 合法入参应 200，实得 ${r.status}（raw=${r.raw}）`);
    assert.equal(r.json.ok, true);
    assert.notEqual(r.json.error, "roleId 必填——请先选择一个目标岗位");
  }
});

// ============================================================
// 2 只写一次响应（防 handler 自写终态后 withContract 二次写 200）
// ============================================================

test("路由 2：成功路径与失败路径都只写一次响应（ends === 1，不得二次写 200）", async () => {
  // 失败路径（handler 自写 400）
  const bad = await call("/api/readiness/gaps");
  assert.equal(bad.ends, 1, `失败路径 end() 调用 ${bad.ends} 次——第二次写会覆盖状态码`);
  assert.equal(bad.status, 400);

  // 成功路径（withContract 统一序列化）
  const roleId = await createRoleVia({ jdText: "熟悉 防抖" });
  addChallenge({ id: "c2", title: "防抖" });
  const good = await call("/api/readiness/gaps", { query: { roleId } });
  assert.equal(good.ends, 1, `成功路径 end() 调用 ${good.ends} 次`);
  assert.equal(good.status, 200);
  assert.equal(good.json.ok, true);

  // 404 路径
  const missing = await call("/api/readiness/gaps", { query: { roleId: "tr_nope" } });
  assert.equal(missing.ends, 1, "404 路径也不得二次写");
  assert.equal(missing.status, 404);
});

// ============================================================
// 3 归档岗位拒绝写：404 且拦在调 LLM / 写库之前
// ============================================================

test("路由 3：归档岗位 POST /extract → 404『已归档』，且 required_points 未被改动", async () => {
  const roleId = makeRole({ points: [{ point: "防抖", weight: 0.9, source: "jd" }], jdText: "熟悉 防抖 与 事件循环" });
  const before = JSON.stringify(R.getTargetRole(roleId).requiredPoints);
  assert.equal(R.archiveTargetRole(roleId).ok, true);

  const r = await call("/api/readiness/extract", { method: "POST", body: { roleId } });
  assert.equal(r.status, 404, `归档岗位应 404，实得 ${r.status}（raw=${r.raw}）`);
  assert.equal(r.json.error, "目标岗位已归档——请先恢复或重新选择目标岗位");
  assert.equal(r.ends, 1, "只写一次响应");
  assert.equal(
    JSON.stringify(R.getTargetRole(roleId).requiredPoints),
    before,
    "归档拦截必须在写库之前——考点被改写说明是『抽完再报错』"
  );
});

// ============================================================
// 4 归档岗位放行读 + roleStatus
// ============================================================

test("路由 4：归档岗位的三条 GET 放行 → 200 ok:true 且 roleStatus===\"archived\"（active 岗位为 \"active\"）", async () => {
  addChallenge({ id: "c3", title: "防抖" });
  const active = makeRole({ points: [{ point: "防抖", weight: 0.9, source: "jd" }], jdText: "JD" });
  const archived = makeRole({ points: [{ point: "防抖", weight: 0.9, source: "jd" }], jdText: "JD" });
  assert.equal(R.archiveTargetRole(archived).ok, true);

  for (const path of ["/api/readiness/gaps", "/api/readiness/today", "/api/readiness/readiness"]) {
    const a = await call(path, { query: { roleId: active } });
    assert.equal(a.status, 200, `${path} active 应 200`);
    assert.equal(a.json.roleStatus, "active", `${path} active 岗位 roleStatus 应为 active`);

    const g = await call(path, { query: { roleId: archived } });
    assert.equal(g.status, 200, `${path} 归档岗位必须放行（面板缓存里可能还留着该 roleId），实得 ${g.status}`);
    assert.equal(g.json.ok, true);
    assert.equal(g.json.roleStatus, "archived", `${path} 归档岗位必须回 roleStatus=archived，让前端温和提示`);
  }
});

// ============================================================
// 5 两种 404 不得混为一谈
// ============================================================

test("路由 5：不存在 roleId → 404 且文案不含『已归档』（与归档 404 区分开）", async () => {
  for (const path of ["/api/readiness/gaps", "/api/readiness/today", "/api/readiness/readiness"]) {
    const r = await call(path, { query: { roleId: "tr_nope" } });
    assert.equal(r.status, 404, `${path} 应 404，实得 ${r.status}`);
    assert.ok(r.json.error && r.json.error.length > 0, "必须有可读 error");
    assert.ok(!r.json.error.includes("已归档"), `${path} 不存在的岗位不得说成『已归档』：${r.json.error}`);
  }
  const ex = await call("/api/readiness/extract", { method: "POST", body: { roleId: "tr_nope" } });
  assert.equal(ex.status, 404);
  assert.ok(!ex.json.error.includes("已归档"), `不存在的岗位不得说成『已归档』：${ex.json.error}`);
});

// ============================================================
// 6 出参字段存在性（契约形状，前端依赖）
// ============================================================

test("路由 6：/gaps 与 /extract 出参 warnings 恒为数组；/gaps 带 roleStatus/summary/cached", async () => {
  // 关键词要能过 `hasSpecificKw` 的特异性门槛（中文 ≥3 字）："防抖"只有 2 字会被规则抽取过滤掉，
  // 那样 extract 会走 422（无兜底考点）——这里同时给一个长中文词和一个英文技术词，确保兜底必命中。
  addChallenge({ id: "c4", title: "手写防抖" });
  const roleId = makeRole({
    points: [{ point: "手写防抖", weight: 0.9, source: "jd" }],
    jdText: "熟悉 手写防抖 与 事件循环，掌握 TypeScript",
  });

  const gaps = await call("/api/readiness/gaps", { query: { roleId } });
  assert.equal(gaps.status, 200);
  assert.ok(Array.isArray(gaps.json.warnings), `warnings 必须是数组：${JSON.stringify(gaps.json.warnings)}`);
  assert.equal(typeof gaps.json.roleStatus, "string");
  assert.equal(typeof gaps.json.cached, "boolean");
  assert.equal(typeof gaps.json.summary.total, "number");
  for (const k of ["total", "mastered", "weak", "learning", "unknown", "dictMiss"]) {
    assert.equal(typeof gaps.json.summary[k], "number", `summary.${k} 必须是数字`);
  }
  for (const g of gaps.json.gaps) {
    assert.equal(typeof g.point, "string");
    assert.equal(typeof g.display, "string");
    assert.equal(typeof g.dictMiss, "boolean");
    assert.ok(["unknown", "weak", "learning", "mastered"].includes(g.state));
  }

  const ex = await call("/api/readiness/extract", { method: "POST", body: { roleId } });
  assert.equal(ex.status, 200, `extract 应 200（降级也算成功），实得 ${ex.status}（raw=${ex.raw}）`);
  assert.ok(Array.isArray(ex.json.warnings), `extract.warnings 必须是数组：${JSON.stringify(ex.json.warnings)}`);
  assert.ok(Array.isArray(ex.json.points));
  for (const p of ex.json.points) {
    assert.equal(typeof p.point, "string");
    assert.equal(typeof p.weight, "number");
    assert.ok(p.truncated === undefined || typeof p.truncated === "boolean", "truncated 必须是布尔或缺失");
  }
});

// ============================================================
// 7 /roles 只回 active
// ============================================================

test("路由 7：归档后 GET /roles 不含该 id，其余岗位照常返回（含 candidates/gapsTable/warnings）", async () => {
  const keep = makeRole({ points: [{ point: "防抖", weight: 0.9, source: "jd" }] });
  const gone = makeRole({ points: [{ point: "事件循环", weight: 0.9, source: "jd" }] });
  assert.equal(R.archiveTargetRole(gone).ok, true);

  const r = await call("/api/readiness/roles");
  assert.equal(r.status, 200, `raw=${r.raw}`);
  assert.equal(r.json.ok, true);
  const ids = r.json.roles.map((x) => x.id);
  assert.ok(ids.includes(keep), "active 岗位必须在列表里");
  assert.ok(!ids.includes(gone), "归档岗位不得出现在默认列表里");
  assert.ok(Array.isArray(r.json.candidates), "推荐候选必须是数组");
  assert.equal(typeof r.json.gapsTable, "boolean", "gapsTable 过渡期可见性标志");
  assert.ok(Array.isArray(r.json.warnings));
  for (const role of r.json.roles) {
    assert.equal(typeof role.pointCount, "number");
    assert.ok(role.readiness === null || typeof role.readiness === "number", "readiness 可空但必须是 number|null");
    assert.equal(typeof role.coverage, "number");
  }
});

// ============================================================
// 8 迁移未完成 → 503（不是 500）
// ============================================================

test("路由 8：两表被删（迁移未完成）→ 各入口一律 503 + 人话，绝不 500", async () => {
  const roleId = makeRole({ points: [{ point: "防抖", weight: 0.9, source: "jd" }] });
  dropV8();
  assert.equal(R.hasTable("target_roles"), false, "前置：表已删");

  const cases = [
    ["/api/readiness/roles", { method: "GET" }],
    ["/api/readiness/gaps", { query: { roleId } }],
    ["/api/readiness/today", { query: { roleId } }],
    ["/api/readiness/readiness", { query: { roleId } }],
    ["/api/readiness/extract", { method: "POST", body: { roleId } }],
    ["/api/readiness/roles", { method: "POST", body: { company: "A", title: "B" } }],
  ];
  for (const [path, opts] of cases) {
    const r = await call(path, opts);
    assert.equal(r.status, 503, `${opts.method || "GET"} ${path} 迁移未完成应 503，实得 ${r.status}（raw=${r.raw}）`);
    assert.notEqual(r.status, 500, "绝不允许 500");
    assert.equal(r.json.ok, false);
    assert.ok(r.json.error.includes("迁移未完成"), `文案要说清是迁移未完成：${r.json.error}`);
    assert.equal(r.ends, 1, "只写一次响应");
  }
});

// ============================================================
// 9 裁决 A4 不回退：JD 为空 → 200 + degraded
// ============================================================

test("路由 9：JD 为空的岗位 POST /extract → 200 + ok:true/points:[]/degraded:true/reason『JD 为空』（A4 不回退）", async () => {
  const r = await call("/api/readiness/roles", { method: "POST", body: { company: "空JD公司", title: "前端" } });
  assert.equal(r.status, 200, `raw=${r.raw}`);
  const roleId = r.json.role.id;
  assert.equal(R.getTargetRole(roleId).jdText, "", "前置：该岗位 JD 为空");

  const ex = await call("/api/readiness/extract", { method: "POST", body: { roleId } });
  assert.equal(ex.status, 200, `JD 为空必须 200（不 400 不 500），实得 ${ex.status}（raw=${ex.raw}）`);
  assert.equal(ex.json.ok, true);
  assert.deepEqual(ex.json.points, []);
  assert.equal(ex.json.degraded, true);
  assert.equal(ex.json.reason, "JD 为空");
  assert.equal(ex.ends, 1);
  assert.ok(Array.isArray(ex.json.warnings), "空 JD 也要带 warnings 数组（恒存在口径）");
});

// ============================================================
// 10 补：契约覆盖率与注册清单（防漏注册整条路由）
// ============================================================

test("路由 10：8 条路由全部注册且都挂了契约（漏注册 = 前端 404 白屏）", () => {
  const expected = [
    ["/api/readiness/roles", "GET"], ["/api/readiness/roles", "POST"],
    ["/api/readiness/roles/delete", "POST"], ["/api/readiness/extract", "POST"],
    ["/api/readiness/gaps", "GET"], ["/api/readiness/today", "GET"], ["/api/readiness/readiness", "GET"],
    ["/api/readiness/today/complete", "POST"], // S2：今日行动落库（此前前端 POST 到不存在的路由）
  ];
  for (const [path, method] of expected) {
    const e = router.resolve(path, method);
    assert.ok(e, `未注册：${method} ${path}`);
    assert.ok(router.hasSchema(path, method), `${method} ${path} 未挂契约（withContract 漏了就会绕过出参校验）`);
  }
  assert.equal(router.size(), 8, `本域应恰好注册 8 条路由，实得 ${router.size()}`);
});

// S2：今日行动落库闭环——勾选不再回滚、刷新后能回显
test("S2：POST /today/complete 落库 → GET /today 回显 done=true，且不影响 state（不是标记掌握）", async () => {
  const roleId = makeRole({ points: [{ point: "防抖节流", need: 2, priority: 3 }] });
  const before = await call("/api/readiness/today", { query: { roleId } });
  assert.equal(before.status, 200, before.raw);
  const point = before.json.items[0]?.point;
  assert.ok(point, "今日清单应有条目");
  assert.equal(before.json.items[0].done, false, "初始未勾选");
  // 推荐曝光埋点：展示今日清单即写入 recommendation_events（周回顾指标①的真实分母）
  const exposure = db.prepare("SELECT COUNT(*) n FROM recommendation_events WHERE role_id=? AND point=?").get(roleId, point);
  assert.equal(Number(exposure?.n || 0), 1, "今日清单展示应记一条曝光（role+point+day 幂等）");

  const done = await call("/api/readiness/today/complete", { method: "POST", body: { roleId, point, done: true } });
  assert.equal(done.status, 200, done.raw);
  assert.equal(done.json.ok, true);
  assert.equal(done.json.done, true);

  const after = await call("/api/readiness/today", { query: { roleId } });
  assert.equal(after.json.items[0].done, true, "刷新后回显已勾选（真实落库，不再是本地假动作）");
  assert.notEqual(after.json.items[0].state, "mastered", "勾选不等于标记掌握（state 仍由证据推导）");

  // 取消勾选 → 回显 false
  const undo = await call("/api/readiness/today/complete", { method: "POST", body: { roleId, point, done: false } });
  assert.equal(undo.json.ok, true);
  const afterUndo = await call("/api/readiness/today", { query: { roleId } });
  assert.equal(afterUndo.json.items[0].done, false, "取消后回显未勾选");
});

test("S2：缺 roleId / point → 400 中文人话（不出现 VALIDATION_ERROR）", async () => {
  const missingRole = await call("/api/readiness/today/complete", { method: "POST", body: { point: "x", done: true } });
  assert.equal(missingRole.status, 400, missingRole.raw);
  assert.ok(!missingRole.raw.includes("VALIDATION_ERROR"), `英文代号不得上屏：${missingRole.raw}`);
  const missingPoint = await call("/api/readiness/today/complete", { method: "POST", body: { roleId: "r1", done: true } });
  assert.equal(missingPoint.status, 400, missingPoint.raw);
  assert.ok(!missingPoint.raw.includes("VALIDATION_ERROR"));
});
