// 安全事件台账 + 哈希链回归：追加记录、脱敏、汇总、篡改定位、MCP 门控接入、自检安全项
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("security-events", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const sec = await import("../lib/security-events.ts");
const mcpGate = await import("../lib/mcp-gate.ts");
const { runSelfCheck } = await import("../lib/self-check.ts");

beforeEach(() => {
  sec.ensureSecuritySchema();
  db.exec("DELETE FROM security_events");
});
after(() => { cleanupTempDb(dir); });

test("安全事件追加：detail 自动脱敏、哈希链完整、汇总可按严重度/类别统计", () => {
  assert.equal(sec.recordSecurityEvent({ category: "tool", severity: "warn", event: "tool.approval_denied", toolName: "solve_question", sessionId: "s-1", detail: "用户手机 13812345678 拒绝" }), true);
  assert.equal(sec.recordSecurityEvent({ category: "egress", severity: "warn", event: "egress.blocked", detail: "阻断 api.openai.com" }), true);
  assert.equal(sec.recordSecurityEvent({ category: "privacy", severity: "info", event: "privacy.export", detail: "tables=2" }), true);

  const rows = sec.listSecurityEvents(10);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].event, "privacy.export", "按 id 倒序返回");
  const denied = rows.find((r) => r.event === "tool.approval_denied");
  assert.ok(denied.detail.includes("[PHONE]"), "事件摘要必须脱敏");
  assert.ok(!denied.detail.includes("13812345678"), "不得落原始手机号");

  const chain = sec.verifySecurityChain();
  assert.equal(chain.ok, true);
  assert.equal(chain.total, 3);
  const summary = sec.securitySummary();
  assert.equal(summary.total, 3);
  assert.equal(summary.bySeverity.warn, 2);
  assert.equal(summary.bySeverity.info, 1);
  assert.equal(summary.byCategory.tool, 1);
  assert.equal(summary.chain.ok, true);
});

test("哈希链防篡改：直接改库中 detail → verify 失败并定位断点行", () => {
  sec.recordSecurityEvent({ category: "tool", severity: "warn", event: "tool.deny", detail: "one" });
  sec.recordSecurityEvent({ category: "tool", severity: "warn", event: "tool.deny", detail: "two" });
  const target = db.prepare("SELECT id FROM security_events ORDER BY id ASC LIMIT 1").get();
  db.prepare("UPDATE security_events SET detail=? WHERE id=?").run("tampered", target.id);
  const chain = sec.verifySecurityChain();
  assert.equal(chain.ok, false);
  assert.equal(chain.brokenAt, target.id, "定位第一处断点");
  assert.match(String(chain.reason), /hash|改动/);
});

test("MCP 敏感读门控接入：放行与拒绝都写入安全事件", () => {
  mcpGate.recordMcpRead("get_personal_profile", { confirm: "yes" }, true);
  mcpGate.recordMcpRead("get_schedule_events", {}, false);
  const rows = sec.listSecurityEvents(10).filter((r) => r.event === "mcp.sensitive_read");
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.severity === "warn" && r.detail.includes("拒绝")));
  assert.equal(sec.verifySecurityChain().ok, true);
});

test("self-check 增加安全审计链检查项（完整 → ok）", () => {
  sec.recordSecurityEvent({ category: "system", severity: "info", event: "system.boot", detail: "test" });
  const report = runSelfCheck({ now: Date.now(), outputDir: dir });
  const item = report.checks.find((c) => c.name === "安全审计链");
  assert.ok(item, "自检应包含安全审计链项");
  assert.equal(item.status, "ok");
});
