// 数据主体权利：导出不含 settings/密钥；清除必须 confirm="DELETE" 且写安全事件
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("privacy-center", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const P = await import("../lib/privacy-center.ts");
const sec = await import("../lib/security-events.ts");
await import("../lib/trace.ts"); // 确保 trace 表存在

beforeEach(() => {
  sec.ensureSecuritySchema();
  for (const t of ["security_events", "chat_history", "target_roles", "trace_llm", "trace_tools", "decision_ledger", "settings"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  db.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)").run("llm_api_key", "sk-super-secret-should-not-export", Date.now());
  db.prepare("INSERT INTO chat_history (role,content,ts,session_id) VALUES (?,?,?,?)").run("user", "聊天内容 13812345678", Date.now(), "s-1");
  db.prepare("INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)").run("r1", "A司", "全栈", "JD", Date.now());
  db.prepare("INSERT INTO trace_llm (ts,role,model,stream,ok) VALUES (?,?,?,?,?)").run(Date.now(), "agent", "m", 0, 1);
});
after(() => { cleanupTempDb(dir); });

test("exportUserData：包含业务表快照，绝不包含 settings/API Key，并记隐私导出事件", () => {
  const exp = P.exportUserData();
  assert.equal(exp.ok, true);
  assert.equal(exp.tables.chat_history.length, 1);
  assert.equal(exp.tables.target_roles.length, 1);
  assert.equal("settings" in exp.tables, false);
  assert.ok(exp.excluded.tables.includes("settings"));
  const serialized = JSON.stringify(exp);
  assert.ok(!serialized.includes("sk-super-secret-should-not-export"), "导出不得包含 API Key");
  const ev = db.prepare("SELECT event FROM security_events WHERE event='privacy.export'").get();
  assert.ok(ev, "导出动作应记入安全事件");
});

test("clearLocalData：错误确认词拒绝；chat/trace 按范围清除并记事件；业务数据保留", () => {
  const bad = P.clearLocalData({ scope: "chat", confirm: "yes" });
  assert.equal(bad.ok, false);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM chat_history").get()).n, 1, "拒绝时不得删除");

  const clearTrace = P.clearLocalData({ scope: "trace", confirm: "DELETE" });
  assert.equal(clearTrace.ok, true);
  assert.equal(clearTrace.deleted.trace_llm, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM chat_history").get()).n, 1, "清除 trace 不影响聊天");

  const clearChat = P.clearLocalData({ scope: "chat", confirm: "DELETE" });
  assert.equal(clearChat.ok, true);
  assert.equal(clearChat.deleted.chat_history, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM chat_history").get()).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM target_roles").get()).n, 1, "目标岗位等业务数据保留");

  const evs = db.prepare("SELECT detail FROM security_events WHERE event='privacy.clear'").all();
  assert.equal(evs.length, 2);
  assert.ok(evs.some((e) => String(e.detail).includes("scope=chat")));
});
