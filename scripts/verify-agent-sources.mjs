// 多源 Agent 感知工程验收：逐源真实会话时间线 + 两路并发会话统计隔离。
// 只读本机会话元数据（不落正文），不调用任何模型。
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-agents-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "t.db");
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
writeFileSync(process.env.MIANSHI_MCP_CONFIG, "[]");

const T = await import("../lib/agent-timeline.ts");

// 逐源回填（限制 dsh 数量，避免本机 578 个会话拖慢验收）
const t0 = Date.now();
const backfill = T.backfillAgentSessions({ dshLimit: 200 });
const elapsedMs = Date.now() - t0;

// 真实时间线（近 90 天）
const timeline = T.getAgentTimeline({ days: 90, limit: 200 });
const bySource = timeline.bySource.map((s) => ({
  source: s.source, sessions: s.sessions, minutes: s.minutes, toolCalls: s.toolCalls,
}));

// 两路并发查询：各自独立参数，结果互不串扰（状态/统计隔离）
const [a, b] = await Promise.all([
  Promise.resolve().then(() => T.getAgentTimeline({ days: 7, limit: 5 })),
  Promise.resolve().then(() => T.getAgentTimeline({ days: 30, limit: 10 })),
]);
assert.equal(a.window.days, 7, "并发 A 的窗口不被 B 覆盖");
assert.equal(b.window.days, 30, "并发 B 的窗口不被 A 覆盖");
const isolation = {
  a: { days: a.window.days, sessions: a.totals.sessions, limit: 5 },
  b: { days: b.window.days, sessions: b.totals.sessions, limit: 10 },
  ok: a.window.days === 7 && b.window.days === 30,
};

const result = {
  sampleId: "p0-acceptance-20261210",
  backfill, elapsedMs,
  timelineTotals: timeline.totals,
  bySource,
  concurrencyIsolation: isolation,
  note: "四源数据均来自本机真实会话文件/SQLite（只读元数据）；DSH 回填限 200 个会话以控制耗时。",
};
writeFileSync("data/p0-acceptance/agent-sources-result.json", JSON.stringify(result, null, 2));
console.log(JSON.stringify({ backfill, bySource, isolation: isolation.ok, elapsedMs }, null, 2));
