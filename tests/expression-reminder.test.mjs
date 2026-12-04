// 工单三回归：稳定 ID 去重（含重启）、同来源多会话不互斥、勿扰/忙碌期间缓冲并在恢复后汇总。
import test from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("expression-reminder");
const events = await import("../lib/events.mjs");
const { createAutonomy, ruleFor } = await import("../lib/autonomy.ts");
const { startCompanionPoller } = await import("../desktop/lib/companion-poller.ts");

test.after(() => cleanupTempDb(dir));

test("表达事件带稳定 ID 与动作，重放及重启后都不重复", () => {
  const store = new Set();
  events.configureExpressionLedger({ has: (id) => store.has(id), add: (id) => store.add(id) });
  events.clearExpressions();
  const first = {
    text: "Codex（Mashiro）有新回复", scene: "agent-reply",
    id: "codex:agent:assistant_reply:s1:30000", targetType: "agent-session", targetId: "codex:s1",
    actions: [{ action: "view", label: "查看会话" }, { action: "later", label: "稍后" }],
  };
  events.enqueueExpression(first);
  events.enqueueExpression(first); // 同一事件重放
  assert.equal(events.expressionQueueLength(), 1);
  const drained = events.drainExpressions();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].id, first.id);
  assert.equal(drained[0].targetId, "codex:s1");
  assert.deepEqual(drained[0].actions.map((a) => a.action), ["view", "later"]);

  // 模拟桌宠重启：内存队列清空，只把持久化 ID 灌回来
  events.clearExpressions();
  events.seedExpressionIds([...store]);
  events.enqueueExpression(first);
  assert.equal(events.expressionQueueLength(), 0, "重启后不能再播同一条");
  events.configureExpressionLedger(null);
});

test("规则文案说清项目和变化，动作指向真实会话", () => {
  const ev = {
    type: "agent:assistant_reply", source: "codex", ts: 1_800_000_000_000,
    payload: { sessionId: "s1", label: "Mashiro" },
  };
  const c = ruleFor(ev);
  assert.match(c.text, /Mashiro/);
  assert.doesNotMatch(c.text, /出结果了，去看看/);
  assert.equal(c.targetId, "codex:s1");
  assert.equal(c.actions[0].action, "view");
});

test("默认配置（不关寂静期）：同来源两个会话相隔 1 秒各有新回复，两条都要播", async () => {
  const emitted = [];
  let clock = 1_800_000_000_000;
  // 关键：这里**不设** quietMs:0。旧实现是全局 60s 寂静期，
  // 靠测试关掉寂静期才能过；默认配置下第二个会话必然被吞。
  const autonomy = createAutonomy({
    emit: (e) => emitted.push(e),
    log: () => {},
    now: () => clock,
    refine: async (s) => s,
  });
  const ev = (id, ts) => ({ type: "agent:assistant_reply", source: "codex", ts, payload: { sessionId: id, label: id } });
  await autonomy.handle(ev("s1", clock));
  clock += 1000;
  await autonomy.handle(ev("s2", clock));

  assert.equal(emitted.length, 2, "两个会话不能互相吞掉提醒（默认配置下）");
  assert.notEqual(emitted[0].targetId, emitted[1].targetId);
  assert.match(emitted[0].text, /s1/);
  assert.match(emitted[1].text, /s2/);
});

test("同一会话仍在寂静期内不重复打扰（是按会话限频，不是取消限频）", async () => {
  const emitted = [];
  let clock = 1_800_000_000_000;
  const autonomy = createAutonomy({ emit: (e) => emitted.push(e), log: () => {}, now: () => clock });
  const ev = (type) => ({ type, source: "codex", ts: clock, payload: { sessionId: "same", label: "same" } });
  await autonomy.handle(ev("agent:session_started"));
  clock += 30_000;
  await autonomy.handle(ev("agent:assistant_reply")); // 同会话 30s 内
  assert.equal(emitted.length, 1, "同一会话 60s 内不重复打扰");
  clock += 40_000; // 累计 70s
  await autonomy.handle(ev("agent:session_finished"));
  assert.equal(emitted.length, 2, "超过寂静期后可再表达");
});

test("轮询器：勿扰/专注期间缓冲提示，恢复后给一条汇总（不逐条补播）", async () => {
  const night = new Date(2026, 0, 1, 1, 0).getTime();
  const day = new Date(2026, 0, 1, 12, 0).getTime();
  let clock = night;
  let busy = false;

  const evs = [
    { text: "会话变化 A", scene: "agent-reply", id: "e-1", targetType: "agent-session", targetId: "codex:s1" },
    { text: "重复变化", scene: "agent-reply", id: "e-1" }, // 同 ID 重放
    { text: "会话变化 B", scene: "agent-reply", id: "e-2", targetType: "agent-session", targetId: "codex:s2" },
  ];
  let served = false;
  const sent = [];
  const poller = startCompanionPoller({
    widgetFetch: async () => ({
      json: async () => (served ? { ok: true, events: [] } : ((served = true), { ok: true, events: evs })),
    }),
    petSay: () => {},
    petSayEvent: (ev) => sent.push(ev),
    quietHours: [23, 7],
    now: () => clock,
    shouldSuppress: () => busy,
    intervalMs: 100000,
    log: () => {},
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent, [], "夜间勿扰：不逐条播");
  assert.equal(poller.pendingCount(), 2, "勿扰期间进缓冲（重复 ID 只留一条）");

  // 恢复（第二天白天）→ 汇总一条
  clock = day;
  await poller.tick();
  assert.equal(sent.length, 1, "恢复后只给一条汇总，不逐条补播刷屏");
  assert.match(String(sent[0].text), /2 条会话变化/);
  assert.ok(String(sent[0].id).startsWith("digest:"), "汇总带稳定 ID 便于去重");
  // 按钮文案与实际跳转必须一致：汇总指向驾驶舱，不能写「查看会话」却没有会话可定位
  assert.equal(sent[0].actions[0].label, "打开驾驶舱");
  assert.equal(sent[0].targetType, "panel-dashboard", "汇总的跳转目标是驾驶舱");
  assert.equal(poller.pendingCount(), 0, "汇总后缓冲清空");

  await poller.tick();
  assert.equal(sent.length, 1, "汇总只播一次（不重复）");
  poller.stop();

  // 专注/作答/全屏（shouldSuppress）同理
  clock = day;
  busy = true;
  const sent2 = [];
  let served2 = false;
  const poller2 = startCompanionPoller({
    widgetFetch: async () => ({
      json: async () => (served2 ? { ok: true, events: [] } : ((served2 = true), { ok: true, events: [{ text: "作答中", id: "e-3" }, { text: "作答中 2", id: "e-4" }] })),
    }),
    petSay: () => {},
    petSayEvent: (ev) => sent2.push(ev),
    now: () => clock,
    shouldSuppress: () => busy,
    intervalMs: 100000,
    log: () => {},
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent2, [], "专注/作答时合并非紧急提示");
  assert.equal(poller2.pendingCount(), 2, "抑制期间提示不丢");

  busy = false;
  await poller2.tick();
  assert.equal(sent2.length, 1, "恢复后汇总一次");
  assert.match(String(sent2[0].text), /2 条会话变化/);
  poller2.stop();

  // 非抑制时段：正常逐条播，重复 ID 去重
  const sent3 = [];
  let served3 = false;
  const poller3 = startCompanionPoller({
    widgetFetch: async () => ({
      json: async () => (served3 ? { ok: true, events: [] } : ((served3 = true), { ok: true, events: evs })),
    }),
    petSay: () => {},
    petSayEvent: (ev) => sent3.push(ev),
    quietHours: [23, 7],
    now: () => day,
    intervalMs: 100000,
    log: () => {},
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(sent3.map((e) => e.id), ["e-1", "e-2"], "正常时段逐条播，重复 ID 被去重");
  poller3.stop();
});
