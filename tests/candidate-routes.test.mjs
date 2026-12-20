// 候选题路由层回归（/api/candidates/*）：从正常页面入口走 生成→列表→采纳→写回。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dbDir = setupTempDb("candidate-routes", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const { createRouter } = await import("../lib/routes/router.mjs");
const { registerCandidateRoutes } = await import("../plugins/job-hunter/routes/candidates.mjs");
const { runMigrations } = await import("../lib/db.ts");
runMigrations();
const router = createRouter();
registerCandidateRoutes(router);

function makeReq(url, body, method) {
  const r = new EventEmitter();
  r.url = url; r.method = method; r.destroy = () => {};
  setImmediate(() => {
    if (body !== undefined) r.emit("data", Buffer.from(JSON.stringify(body)));
    r.emit("end");
  });
  return r;
}
function makeRes() {
  return { destroyed: false, writableEnded: false, status: 0, body: "", ends: 0, headers: null,
    writeHead(s) { this.status = s; }, write(c) { this.body += String(c); return true; },
    end(c) { this.ends++; if (c) this.body += String(c); this.writableEnded = true; }, on() {} };
}
async function call(path, { method = "GET", body } = {}) {
  const entry = router.resolve(path.split("?")[0], method);
  assert.ok(entry && entry.fn, `路由未注册：${method} ${path}`);
  const res = makeRes();
  await entry.fn(makeReq(path, body, method), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* ignore */ }
  return { status: res.status, json };
}

beforeEach(async () => {
  await clearAllTables();
  for (const t of ["question_candidates", "target_roles", "readiness_gaps", "challenges"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  db.prepare(`INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)`)
    .run("role_r", "A", "全栈", "JD", Date.now());
  db.prepare(`INSERT INTO readiness_gaps (id,role_id,point,state,updated_at) VALUES (?,?,?,?,?)`)
    .run("g1", "role_r", "防抖", "unknown", Date.now());
});
after(() => { cleanupTempDb(dbDir); });

test("路由闭环：批量生成 → 列表 → 采纳 → 写回，重复生成幂等", async () => {
  const items = [{ roleId: "role_r", point: "防抖", display: "防抖", question: "防抖和节流区别？", sourceType: "interview", sourceUrl: "https://x/1", criteria: ["防抖停止后触发", "节流按间隔"] }];
  const g1 = await call("/api/candidates/generate", { method: "POST", body: { roleId: "role_r", items } });
  assert.equal(g1.status, 200);
  assert.equal(g1.json.created, 1);
  const g2 = await call("/api/candidates/generate", { method: "POST", body: { roleId: "role_r", items } });
  assert.equal(g2.json.reused, 1, "重复采集走 reused");
  assert.equal(g2.json.candidates[0].id, g1.json.candidates[0].id, "同一条候选");

  const list = await call("/api/candidates/list?roleId=role_r&point=防抖");
  assert.equal(list.status, 200);
  assert.equal(list.json.candidates.length, 1);

  const id = g1.json.candidates[0].id;
  const adopt = await call("/api/candidates/adopt", { method: "POST", body: { candidateId: id } });
  assert.equal(adopt.status, 200);
  assert.ok(adopt.json.challengeId, "采纳后给出题目 ID");
  const adopt2 = await call("/api/candidates/adopt", { method: "POST", body: { candidateId: id } });
  assert.equal(adopt2.json.challengeId, adopt.json.challengeId, "重复采纳幂等");

  const wb = await call("/api/candidates/write-back", { method: "POST", body: { roleId: "role_r", point: "防抖", passed: true } });
  assert.equal(wb.status, 200);
  assert.equal(wb.json.ok, true);
  const gap = db.prepare("SELECT state FROM readiness_gaps WHERE id='g1'").get();
  assert.equal(gap.state, "mastered", "结果写回原岗位考点");
});

test("路由：/api/candidates/generate-from-gaps 从缺口生成（真实题库匹配）且重复幂等", async () => {
  db.prepare(`INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,source,created_at,test_code,mode,io_cases)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("bank_debounce", "手写防抖 debounce", "handwrite", 2, 3, 15, "实现防抖函数", "test", Date.now(),
      `async function __test__(debounce){ __assert__(true, "快速调用只执行一次"); }`, "core", "");
  const r1 = await call("/api/candidates/generate-from-gaps", { method: "POST", body: { roleId: "role_r" } });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.created, 1);
  assert.equal(r1.json.candidates[0].sourceType, "bank");
  assert.deepEqual(r1.json.candidates[0].criteria, ["快速调用只执行一次"]);
  const r2 = await call("/api/candidates/generate-from-gaps", { method: "POST", body: { roleId: "role_r" } });
  assert.equal(r2.json.reused, 1, "重复生成复用同一条");
  assert.equal(r2.json.candidates[0].id, r1.json.candidates[0].id);
});

test("待核对题采纳被拒（契约层错误人话）", async () => {
  const g = await call("/api/candidates/generate", { method: "POST", body: { roleId: "role_r", items: [{ roleId: "role_r", point: "防抖", question: "防抖原理？", sourceType: "ai" }] } });
  const id = g.json.candidates[0].id;
  const adopt = await call("/api/candidates/adopt", { method: "POST", body: { candidateId: id } });
  assert.equal(adopt.json.ok, false);
  assert.match(adopt.json.error, /待核对/);
});
