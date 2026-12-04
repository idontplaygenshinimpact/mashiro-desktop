// 短面试后端护栏：三题会话 / 中途续接 / 同 submission 重评不重复写 / 漏答给出复习任务
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";
import { gradeAnswer, parseKeyPoints, QUESTIONS_PER_SESSION } from "../lib/short-interview.ts";

const token = "short-interview-test-token-0123456789";

function seed(store) {
  store.publish({
    id: "si_promise", question: "Promise.all 某个子 Promise reject 后，其余任务会取消吗？",
    answer: "【参考答案】fail-fast；其余任务不取消；用 allSettled 收集；AbortController 取消。",
    sourceId: "practice:ch_si_1 · 牛客 TOP101",
    keyPoints: ["提前 reject", "其余任务不取消", "allSettled", "AbortController"],
  });
  store.publish({
    id: "si_eventloop", question: "一次事件循环 tick 中同步、微任务、宏任务的顺序？",
    answer: "【参考答案】同步先；微任务全清；每轮取一个宏任务。",
    sourceId: "practice:ch_si_2 · 力扣",
    keyPoints: ["同步先", "微任务全清", "每轮一个宏任务"],
  });
  store.publish({
    id: "si_cache", question: "强缓存与协商缓存的响应头区别？",
    answer: "【参考答案】强缓存 Cache-Control/Expires；协商缓存 ETag/Last-Modified；命中 304。",
    sourceId: "practice:ch_si_3 · 掘金",
    keyPoints: ["Cache-Control", "ETag", "304"],
  });
}

test("短面试：开一轮 3 题，会话可读回（续接）", async (t) => {
  const store = new CardSyncStore(":memory:");
  seed(store);
  const server = createCardSyncServer(store, token);
  t.after(async () => { await new Promise((r) => server.close(r)); store.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  const started = await (await fetch(base + "/api/short-interview/start", { method: "POST", headers: H })).json();
  assert.equal(started.ok, true);
  assert.equal(started.session.questions.length, QUESTIONS_PER_SESSION);
  const sessionId = started.session.id;

  // 模拟中途退出后重开：GET 会话仍在
  const resumed = await (await fetch(base + "/api/short-interview/" + sessionId, { headers: H })).json();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.session.id, sessionId);
  assert.equal(resumed.session.answers.length, 0);
});

test("短面试：同 submissionId 重发不重复写，可拿到同一结果（评分超时重试）", async (t) => {
  const store = new CardSyncStore(":memory:");
  seed(store);
  const server = createCardSyncServer(store, token);
  t.after(async () => { await new Promise((r) => server.close(r)); store.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  const started = await (await fetch(base + "/api/short-interview/start", { method: "POST", headers: H })).json();
  const sessionId = started.session.id;
  const cardId = started.session.questions[0].cardId;
  const body = { sessionId, cardId, submissionId: "sub_fixed_1", answer: "提前 reject 时其余任务不取消，要看全部结果用 allSettled" };

  const first = await (await fetch(base + "/api/short-interview/answer", { method: "POST", headers: H, body: JSON.stringify(body) })).json();
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const second = await (await fetch(base + "/api/short-interview/answer", { method: "POST", headers: H, body: JSON.stringify(body) })).json();
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true, "同 submissionId 应识别为重放，不重复判分");
  assert.deepEqual(second.result, first.result, "重放结果与首次一致");

  const after = await (await fetch(base + "/api/short-interview/" + sessionId, { headers: H })).json();
  assert.equal(after.session.answers.length, 1, "答案只写一次");
});

test("短面试：漏答要点进入复习任务，命中全部才算通过", () => {
  const card = {
    id: "c1", question: "q", answer: "a", sourceId: "practice:c1", version: 1, nextDueAt: 0, lastReviewedAt: null,
    keyPoints: ["提前 reject", "其余任务不取消", "allSettled", "AbortController"],
  };
  // 只答对一半
  const partial = gradeAnswer(card, "提前 reject 之后其他任务不会取消，但没说 allSettled");
  assert.equal(partial.passed, false);
  assert.ok(partial.hits.includes("提前 reject"));
  assert.ok(partial.misses.length > 0);
  assert.ok(partial.reviewHint, "漏答应给出复习任务");
  assert.deepEqual(partial.reviewHint.points, partial.misses);
  assert.match(partial.basis, /遗漏/);

  // 全部命中
  const full = gradeAnswer(card, "提前 reject 的 fail-fast；其余任务不取消；要看全部结果用 allSettled；真正取消用 AbortController");
  assert.equal(full.passed, true);
  assert.equal(full.misses.length, 0);
  assert.equal(full.reviewHint, null);
});

test("短面试：旧卡没有 keyPoints 时从'答对标准'解析要点", () => {
  const parsed = parseKeyPoints("【参考答案】……答对标准：① 说清 fail-fast ② 其余任务不取消 ③ 给出 allSettled ④ 取消链路");
  assert.ok(parsed.length >= 3, "应解析出多条要点");
  assert.ok(parsed.some((p) => p.includes("fail-fast")));
});
