// 手机漏点 → 桌面定点复测：串起"同一考点一条任务"的完整链路。
// 覆盖：重复点击/网络重试只产生一条请求与一条任务；跨来源复用同一条任务；
//       已学 → 隔天 due → 换问法（variant 1）闭卷题；答反保留薄弱；换正确说法后通过并写掌握证据。
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("short-interview-retest");
process.env.MIANSHI_CARD_SYNC_URL = "http://127.0.0.1:8911";
process.env.MIANSHI_CARD_SYNC_TOKEN = "retest-token-0123456789abcdef-long";

const { db } = await import("../lib/db.mjs");
const { CardSyncStore } = await import("../lib/card-sync.ts");
const { createCardSyncServer } = await import("../lib/card-sync-server.ts");
const retest = await import("../lib/retest.ts");
const { pullRetestRequests, retestCursor, consumedRetestRequestStats } = await import("../lib/card-sync-retest.ts");

test.after(() => cleanupTempDb(dir));

const cardId = "retest-card-1";
const point = "Promise.all 的失败语义";
const now = Date.now();

/** 造一张手机端能拉到的卡（keyPoints 与复测题库 variant 0 一致） */
function seedSyncCard(store) {
  store.publish({
    id: cardId,
    question: "Promise.all 中某个 Promise 提前 reject，其余已启动的任务会怎样？如何做到全部失败仍继续？",
    answer: "【参考答案】fail-fast……",
    sourceId: "practice:ch_retest_demo",
    keyPoints: ["提前 reject", "其余任务继续执行", "Promise.allSettled", "不会自动取消"],
  }, now);
}

test("手机结果页加入复测：重复点击/重试只留一条请求，桌面只建一条任务", async () => {
  // 桌面侧本地卡（用于把同步卡 ID 映射回同一考点）
  db.prepare("INSERT INTO review_cards (id, topic, question, answer, source, fsrs, fsrs_due, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(cardId, point, "Promise.all 失败语义", "参考答案", "practice", "{}", now, now, now);

  const store = new CardSyncStore(":memory:");
  seedSyncCard(store);
  const token = "retest-token-0123456789abcdef-long";
  const server = createCardSyncServer(store, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  try {
    // 手机：开一轮并答一题（只答一半 → partial，才有"加入复测"入口）
    let r = await fetch(`${base}/api/short-interview/start`, { method: "POST", headers: H, body: "{}" });
    const started = await r.json();
    assert.equal(started.ok, true);
    const sessionId = started.session.id;
    const card = started.session.questions.find((q) => q.cardId === cardId);
    assert.ok(card, "会话里应包含这张卡");

    r = await fetch(`${base}/api/short-interview/answer`, {
      method: "POST", headers: H,
      body: JSON.stringify({
        sessionId, cardId, submissionId: "sub-1",
        answer: "一个先失败就整体失败，所以要用 allSettled 收集结果。",
      }),
    });
    const answered = await r.json();
    assert.equal(answered.result.state, "partial", "只答一半应为 partial");

    // 重复点击 + 网络重试：同 requestId 两次 + 不同 requestId 一次
    const post = (requestId) => fetch(`${base}/api/short-interview/retest`, {
      method: "POST", headers: H, body: JSON.stringify({ sessionId, cardId, requestId }),
    }).then((x) => x.json());
    const first = await post("req-1");
    const retrySame = await post("req-1");       // 网络重试（同 ID）
    const clickAgain = await post("req-2");      // 用户又点了一次（不同 ID）
    assert.equal(first.ok, true);
    assert.equal(first.duplicated, false);
    assert.equal(retrySame.duplicated, true, "同 requestId 重试必须幂等");
    assert.equal(clickAgain.duplicated, true, "同会话同卡重复点击也只留一条");
    assert.equal(clickAgain.requestId, "req-1", "返回已存在的那条请求");

    // 桌面消费：只落一条任务
    process.env.MIANSHI_CARD_SYNC_URL = base;
    const pulled = await pullRetestRequests();
    assert.equal(pulled.ok, true, JSON.stringify(pulled));
    assert.equal(pulled.applied, 1, "三条请求只落一条任务");
    const pulledTask = retest.getTask(pulled.tasks[0]);
    assert.ok(pulledTask, "应落成一条任务");
    // 考点存题库规范名（手机叫「Promise.all 的失败语义」，题库规范名是下面这个），
    // 这样后续从任何入口带别名来都能按统一考点 ID 找到同一条。
    assert.equal(pulledTask.point, "异步状态机与并发提交控制");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM retest_tasks WHERE state IN ('learning','due')").get().n, 1, "同考点只能有一条未完成任务");
    assert.equal(pulledTask.source, "quiz");
    assert.match(pulledTask.reason, /手机短面试漏答/);
    assert.equal(consumedRetestRequestStats().tasks, 1);

    // 再消费一次：不新增任务（游标 + request_id 双保险）
    const again = await pullRetestRequests();
    assert.equal(again.applied, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM retest_tasks").get().n, 1);
    assert.equal(retestCursor(), pulled.cursor, "游标不倒退");

    // ---------- 同一考点前后变化 ----------
    const { memory } = await import("../lib/memory.mjs");
    const { buildTodayBrief } = await import("../lib/today-brief.ts");
    // 桌面已把这个考点记为薄弱：复测答反应保留，答对才该消失
    memory.addWeakPoint(point, "面试复盘", "agent", { question: "Promise.all 失败语义" });
    assert.equal(buildTodayBrief().weakCount, 1, "前置：桌面有一条薄弱点");

    const taskId = pulledTask.id;
    // ① 看完笔记标记已学 → 隔天 due，题目换成另一种问法
    const learned = retest.markLearned(taskId);
    assert.equal(learned.ok, true);
    assert.equal(learned.task.state, "due");
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 86400000);
    const tomorrowKey = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
    assert.equal(learned.task.due_day, tomorrowKey, "到期日应是明天（隔天复测）");
    assert.equal(retest.listDueTasks(10).some((t) => t.id === taskId), false, "今天不该提前出现");
    const q = retest.questionForTask({ ...learned.task, round: 1 });
    assert.ok(q, "应能取到换问法题目");
    assert.notEqual(q.question, "Promise.all 中某个 Promise 提前 reject，其余已启动的任务会怎样？如何做到全部失败仍继续？");
    assert.deepEqual(q.keyPoints, ["不会停", "各自 Promise 独立", "AbortController", "需显式传 signal"]);

    // ② 复测答反 → 仍保留薄弱点，任务回到 due（同一条记录）
    const failAttempt = retest.saveAnswer({ taskId, submissionId: "rt-fail", answer: "一个失败全都停，其他请求会被一起取消。" });
    assert.equal(failAttempt.ok, true);
    const failJudge = await retest.judgeAttempt(failAttempt.attempt);
    assert.equal(failJudge.ok, true, JSON.stringify(failJudge));
    assert.equal(failJudge.passed, false, "答反应判未通过");
    assert.ok(failJudge.misses.length > 0);
    const failGraded = retest.gradeAttempt({
      submissionId: "rt-fail", passed: false, hits: failJudge.hits || [], misses: failJudge.misses || [], basis: failJudge.basis || "",
    });
    assert.equal(failGraded.ok, true);
    assert.equal(retest.getTask(taskId).state, "due", "答反后仍是待复测（保留薄弱）");
    assert.equal(buildTodayBrief().weakCount, 1, "复测答反：薄弱点必须保留");

    // ③ 换一种正确说法 → 通过，写掌握证据，任务 verified
    const passAttempt = retest.saveAnswer({
      taskId, submissionId: "rt-pass",
      answer: "不会停，两个请求各自独立继续跑；要取消得用 AbortController，并且要把 signal 显式传进去。",
    });
    assert.equal(passAttempt.ok, true);
    const passJudge = await retest.judgeAttempt(passAttempt.attempt);
    assert.equal(passJudge.ok, true, JSON.stringify(passJudge));
    assert.equal(passJudge.passed, true, `正确改述应判通过：${passJudge.basis}`);
    const passGraded = retest.gradeAttempt({
      submissionId: "rt-pass", passed: true, hits: passJudge.hits || [], misses: passJudge.misses || [], basis: passJudge.basis || "",
    });
    assert.equal(passGraded.ok, true);
    assert.equal(retest.getTask(taskId).state, "verified");
    assert.equal(buildTodayBrief().weakCount, 0, "换正确说法答过后，桌面薄弱点消失（推荐随之变化）");
    assert.equal(retest.hasOpenTask(point), false, "该考点不再有未关闭复测任务");

    // ④ 同一条任务记录串起两次答案、判定依据与状态
    const detail = retest.getTaskDetail(taskId);
    assert.equal(detail.task.id, taskId);
    assert.equal(detail.attempts.length, 2);
    assert.deepEqual(detail.attempts.map((a) => a.passed), [0, 1], "先答反、后答对");
    assert.ok(detail.attempts.every((a) => a.verdict), "两次都要有判定依据");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM learning_events WHERE kind='retest'").get().n, 2, "两次有效复测各写一条掌握证据");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(undefined)));
    store.close();
  }
});

test("未答题 / 已通过 的题不能加入复测（不凭空造漏点）", async () => {
  const store = new CardSyncStore(":memory:");
  seedSyncCard(store);
  const token = "retest-token-0123456789abcdef-long";
  const server = createCardSyncServer(store, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  try {
    const started = await (await fetch(`${base}/api/short-interview/start`, { method: "POST", headers: H, body: "{}" })).json();
    const sessionId = started.session.id;
    // 没答就加复测 → 拒绝
    let r = await fetch(`${base}/api/short-interview/retest`, {
      method: "POST", headers: H, body: JSON.stringify({ sessionId, cardId, requestId: "r-x" }),
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "NOT_ANSWERED");

    // 全答对 → 拒绝（"已通过"不需要复测）
    await fetch(`${base}/api/short-interview/answer`, {
      method: "POST", headers: H,
      body: JSON.stringify({
        sessionId, cardId, submissionId: "sub-pass",
        answer: "一个先失败就整体失败；其他请求还在跑不会自动取消；用 allSettled 收集全部结果。",
      }),
    });
    r = await fetch(`${base}/api/short-interview/retest`, {
      method: "POST", headers: H, body: JSON.stringify({ sessionId, cardId, requestId: "r-y" }),
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "ALREADY_PASSED");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(undefined)));
    store.close();
  }
});

test("跨来源复用：桌面已有 interview 任务时，手机漏点接到同一条上", () => {
  const existing = retest.ensureTask({ point: "HTTP强缓存与协商缓存", source: "interview", reason: "面试复盘漏答" });
  assert.equal(existing.ok, true);
  const fromQuiz = retest.ensureTask({
    point: "HTTP强缓存与协商缓存", source: "quiz", reason: "手机短面试漏答：304", reuseAcrossSources: true,
  });
  assert.equal(fromQuiz.ok, true);
  assert.equal(fromQuiz.reused, true, "应复用同一考点未关闭任务");
  assert.equal(fromQuiz.task.id, existing.task.id);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM retest_tasks WHERE point=?").get("HTTP强缓存与协商缓存").n, 1);
});

test("考点别名归并：桌面「异步状态机与并发提交控制」复用给手机「Promise.all 失败语义」", async () => {
  // 用户实际遇到的两条任务名：桌面来自复盘，「Promise.all 失败语义」来自手机卡片主题。
  // 它们指向题库同一条（q_promise_all），必须落到同一条任务上。
  const desktopPoint = "异步状态机与并发提交控制";
  const mobilePoint = "Promise.all 失败语义";
  const desktop = retest.ensureTask({
    point: desktopPoint, display: desktopPoint, source: "interview", reason: "面试复盘漏答",
  });
  assert.equal(desktop.ok, true);
  const taskId = desktop.task.id;

  const cardId = "retest-card-merge";
  const ts = Date.now();
  db.prepare("INSERT INTO review_cards (id, topic, question, answer, source, fsrs, fsrs_due, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(cardId, mobilePoint, "Promise.all 中某个 Promise 提前 reject，其余已启动的任务会怎样？", "参考答案", "practice", "{}", ts, ts, ts);

  const store = new CardSyncStore(":memory:");
  store.publish({
    id: cardId,
    question: "Promise.all 中某个 Promise 提前 reject，其余已启动的任务会怎样？",
    answer: "【参考答案】fail-fast……",
    sourceId: "practice:ch_merge · 牛客 TOP101",
    keyPoints: ["提前 reject", "其余任务继续执行", "Promise.allSettled", "不会自动取消"],
  }, ts);
  const token = "retest-token-0123456789abcdef-long";
  const server = createCardSyncServer(store, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  try {
    // 新同步库的 rowid 从 1 开始：把桌面消费游标归零，模拟"换了一台同步服务/重新开始"
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run("sync_retest_cursor", "0", ts);

    const started = await (await fetch(`${base}/api/short-interview/start`, { method: "POST", headers: H, body: "{}" })).json();
    const sessionId = started.session.id;
    const answered = await (await fetch(`${base}/api/short-interview/answer`, {
      method: "POST", headers: H,
      body: JSON.stringify({
        sessionId, cardId, submissionId: "merge-sub-1",
        answer: "一个先失败就整体失败，其余没提。",
      }),
    })).json();
    assert.equal(answered.result.state, "partial", "只答一半才应出现复测入口");

    const request = await (await fetch(`${base}/api/short-interview/retest`, {
      method: "POST", headers: H, body: JSON.stringify({ sessionId, cardId, requestId: "merge-req-1" }),
    })).json();
    assert.equal(request.ok, true);

    process.env.MIANSHI_CARD_SYNC_URL = base;
    const pulled = await pullRetestRequests();
    assert.equal(pulled.ok, true, JSON.stringify(pulled));
    assert.equal(pulled.applied, 1);
    assert.deepEqual(pulled.tasks, [taskId], "手机漏点必须落到桌面原任务上");

    const task = retest.getTask(taskId);
    assert.equal(task.id, taskId, "任务 ID 不变");
    assert.equal(task.point, desktopPoint, "任务考点保持桌面规范名");
    assert.equal(task.display, desktopPoint, "展示名保持原任务，不被手机别名改名");
    assert.equal(task.source, "interview", "原任务来源不被改写");
    assert.match(task.reason, /手机短面试漏答/, "复用时要刷新错因");

    const open = db.prepare(
      "SELECT COUNT(*) n FROM retest_tasks WHERE state IN ('learning','due') AND point IN (?,?)",
    ).get(desktopPoint, mobilePoint);
    assert.equal(open.n, 1, `同一考点只能有一条未完成任务，实得 ${open.n}`);

    // 从任一别名查都指向同一条：清单勾选/复习自评的守卫不会因叫法不同而失效
    assert.equal(retest.hasOpenTask(desktopPoint), true);
    assert.equal(retest.hasOpenTask(mobilePoint), true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(undefined)));
    store.close();
  }
});
