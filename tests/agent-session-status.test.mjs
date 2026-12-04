// 工单二回归：明确结束 ≠ 闲置推断；会话重新活动、待用户信号、采集失败与用户处理动作都可追溯。
import test from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("agent-session-status");
const { db } = await import("../lib/db.mjs");
const timeline = await import("../lib/agent-timeline.ts");

test.after(() => cleanupTempDb(dir));

test("statusForSession：五类状态按来源证据区分", () => {
  const now = 1_800_000_000_000;
  const base = { ended_at: 0, end_reason: "", awaiting_reason: "", collection_error: "", last_activity_at: now - 1000 };
  assert.equal(timeline.statusForSession(base, now).status, "active");
  assert.equal(timeline.statusForSession({ ...base, last_activity_at: now - timeline.IDLE_MS - 1 }, now).status, "idle");
  assert.equal(timeline.statusForSession({ ...base, ended_at: now, end_reason: "explicit" }, now).status, "ended");
  assert.equal(timeline.statusForSession({ ...base, ended_at: now, end_reason: "idle" }, now).status, "idle");
  assert.equal(timeline.statusForSession({ ...base, awaiting_reason: "需要批准" }, now).status, "awaiting");
  const unavailable = timeline.statusForSession({ ...base, collection_error: "数据源读入失败" }, now);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.evidence, "source_error");
});

test("recordAgentEvent：明确结束后恢复活动回到 active；两会话不串", () => {
  const t = 1_800_000_000_000;
  const ev = (type, source, sessionId, ts, extra = {}) => ({ type, source, ts, payload: { sessionId, label: sessionId, ...extra } });
  assert.equal(timeline.recordAgentEvent(ev("agent:session_started", "codex", "s1", t)), true);
  assert.equal(timeline.recordAgentEvent(ev("agent:session_finished", "codex", "s1", t + 1000, { endReason: "explicit" })), true);
  let detail = timeline.getAgentSessionDetail("codex:s1");
  assert.equal(detail.session.status, "ended");
  assert.equal(detail.session.endReason, "explicit");

  // 第二个来源同时活动，不能把第一个会话带成 active
  timeline.recordAgentEvent(ev("agent:tool_use", "dsh", "s2", t + 2000, { tool: "read" }));
  assert.equal(timeline.getAgentSessionDetail("dsh:s2").session.status, "active");
  assert.equal(timeline.getAgentSessionDetail("codex:s1").session.status, "ended");

  // 原会话重新有增量 → 清掉结束证据，回到活跃
  timeline.recordAgentEvent(ev("agent:assistant_reply", "codex", "s1", t + 3000, { replyLen: 12 }));
  detail = timeline.getAgentSessionDetail("codex:s1");
  assert.equal(detail.session.status, "active");
  assert.equal(detail.session.endReason, "");
  assert.ok(detail.events.length >= 0);
});

test("来源无待用户信号时不误报；有信号时显示等待处理", () => {
  const t = 1_800_000_100_000;
  timeline.recordAgentEvent({ type: "agent:assistant_reply", source: "opencode", ts: t, payload: { sessionId: "s3", label: "项目 A" } });
  assert.equal(timeline.getAgentSessionDetail("opencode:s3").session.status, "active");
  timeline.recordAgentEvent({ type: "agent:needs_input", source: "opencode", ts: t + 1000, payload: { sessionId: "s3", awaitingReason: "等待批准执行" } });
  const detail = timeline.getAgentSessionDetail("opencode:s3");
  assert.equal(detail.session.status, "awaiting");
  assert.match(detail.statusReason, /等待批准执行/);
});

test("用户处理动作：稍后 / 关联任务落库并可在详情读回", () => {
  const t = 1_800_000_200_000;
  timeline.recordAgentEvent({ type: "agent:session_started", source: "dsh", ts: t, payload: { sessionId: "s4", label: "项目 B" } });
  assert.equal(timeline.recordAgentSessionAction({ id: "dsh:s4", action: "later", ts: t + 1 }).ok, true);
  assert.equal(timeline.recordAgentSessionAction({ id: "dsh:s4", action: "linked", taskId: "practice:ch_demo", note: "本地产出 note.md", ts: t + 2 }).ok, true);
  assert.equal(timeline.recordAgentSessionAction({ id: "dsh:s4", action: "bogus" }).ok, false);
  const detail = timeline.getAgentSessionDetail("dsh:s4");
  assert.deepEqual(detail.actions.map((a) => a.action).sort(), ["later", "linked"]);
  assert.equal(detail.actions.find((a) => a.action === "linked").taskId, "practice:ch_demo");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_session_actions").get().n, 2);
});
