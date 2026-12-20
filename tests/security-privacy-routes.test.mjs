// 安全/隐私路由闭环：GET /api/security/report、GET /api/privacy/export、POST /api/privacy/clear
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dir = setupTempDb("security-privacy-routes", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const { createRouter } = await import("../lib/routes/router.mjs");
const { registerSecurityRoutes } = await import("../plugins/job-hunter/routes/security.mjs");
const { registerPrivacyRoutes } = await import("../plugins/job-hunter/routes/privacy.mjs");

const router = createRouter();
registerSecurityRoutes(router);
registerPrivacyRoutes(router);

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
  return {
    destroyed: false, writableEnded: false, status: 0, body: "", headers: null,
    writeHead(s, h) { this.status = s; this.headers = h || null; },
    write(c) { this.body += String(c); return true; },
    end(c) { if (c) this.body += String(c); this.writableEnded = true; },
    on() {},
  };
}
async function call(path, { method = "GET", body } = {}) {
  const entry = router.resolve(path.split("?")[0], method);
  assert.ok(entry && entry.fn, `路由未注册：${method} ${path}`);
  const res = makeRes();
  await entry.fn(makeReq(path, body, method), res);
  // readBody 是异步回调：等响应真正写完（最多 500ms）再解析
  const deadline = Date.now() + 500;
  while (!res.writableEnded && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* ignore */ }
  return { status: res.status, json, headers: res.headers };
}

beforeEach(async () => {
  await clearAllTables();
  const { ensureSecuritySchema } = await import("../lib/security-events.ts");
  ensureSecuritySchema();
  for (const t of ["security_events", "chat_history", "target_roles", "settings"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  db.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)").run("llm_api_key", "sk-route-secret-should-not-leak", Date.now());
  db.prepare("INSERT INTO chat_history (role,content,ts,session_id) VALUES (?,?,?,?)").run("user", "hi", Date.now(), "s-1");
});
after(() => { cleanupTempDb(dir); });

test("GET /api/privacy/export：返回 JSON 导出且不含 settings 密钥", async () => {
  const r = await call("/api/privacy/export");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.tables.chat_history.length, 1);
  assert.ok(!JSON.stringify(r.json).includes("sk-route-secret-should-not-leak"));
});

test("POST /api/privacy/clear：缺少 confirm 返回 400；确认后清除并可由安全报告读到事件", async () => {
  const bad = await call("/api/privacy/clear", { method: "POST", body: { scope: "chat" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const ok = await call("/api/privacy/clear", { method: "POST", body: { scope: "chat", confirm: "DELETE" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM chat_history").get()).n, 0);

  const rep = await call("/api/security/report?days=7");
  assert.equal(rep.status, 200);
  assert.equal(rep.json.ok, true);
  assert.equal(rep.json.chain.ok, true);
  assert.ok(rep.json.recent.some((e) => e.event === "privacy.clear"));
});
