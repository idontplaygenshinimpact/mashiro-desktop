import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { cleanupTempDb, mockLLM, setLlmResponses, setupTempDb } from "./helpers.mjs";

const temp = setupTempDb("practice-next", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const { importChallengesData } = await import("../lib/ai-career.ts");
const { createRouter } = await import("../lib/routes/router.ts");
const { registerPracticeRoutes } = await import("../plugins/job-hunter/routes/practice.ts");
const { chatWithAgent } = await import("../lib/agent.ts");

const router = createRouter();
registerPracticeRoutes(router);
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = router.resolve(url.pathname, req.method);
  if (route) void route.fn(req, res, url);
  else res.writeHead(404).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  cleanupTempDb(temp);
});

const seed = {
  title: "数组求和",
  category: "handwrite",
  difficulty: 1,
  timeLimit: 10,
  skeleton: "function solution(a) {}",
  testCode: 'async function __test__(solution) { __assert__(solution([1, 2, 3]) === 6, "求和"); }',
};

async function next() {
  const res = await fetch(base + "/api/practice/next?minutes=15");
  assert.equal(res.status, 200);
  return (await res.json()).practice;
}

function run(id, userCode, submissionId) {
  return fetch(base + "/api/challenges/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, userCode, submissionId }),
  });
}

test("无岗位冷启动、实际失败回流、首页与 Agent 同题、通过后移除、重试只写一次", async () => {
  assert.equal(await next(), null);
  importChallengesData([
    { ...seed, id: "sum", frequency: 4 },
    { ...seed, id: "other", title: "备用题", frequency: 1 },
    { ...seed, id: "manual-only", frequency: 9, testCode: "" },
  ]);
  const cold = await next();
  assert.equal(cold.challengeId, "sum");
  assert.match(cold.reason, /建立练习记录/);

  const bad = "function solution() { return 0; }";
  const requests = await Promise.all([run("sum", bad, "fail-once"), run("sum", bad, "fail-once")]);
  const [one, replay] = await Promise.all(requests.map((r) => r.json()));
  assert.deepEqual(one, replay);
  assert.equal(one.success, false);
  assert.equal(one.attempt.taskId, cold.taskId);
  assert.equal(db.prepare("SELECT wrong_count FROM challenges WHERE id='sum'").get().wrong_count, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM learning_events WHERE kind='challenge_done'").get().n, 1);

  const wrong = await next();
  assert.equal(wrong.challengeId, "sum");
  assert.match(wrong.reason, /自动判题未通过/);

  const events = [];
  const toolCall = { name: "get_next_practice", arguments: JSON.stringify({ minutes: 15 }) };
  setLlmResponses("TOOLCALL:" + JSON.stringify(toolCall), "可以重做数组求和。");
  await chatWithAgent("我现在有十五分钟，练什么", [], (event) => events.push(event), "next-practice-test");
  assert.deepEqual(events.find((event) => event.name === "get_next_practice" && event.type === "tool_done")?.practice, wrong);

  const correct = "function solution(a) { return a.reduce((a,b) => a+b, 0); }";
  assert.equal((await run("sum", correct, "fail-once")).status, 409);
  const good = await run("sum", correct, "pass-once");
  assert.equal(good.status, 200);
  assert.equal((await good.json()).success, true);
  assert.equal((await next()).challengeId, "other");
  assert.equal(db.prepare("SELECT count(*) AS n FROM practice_attempts").get().n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM learning_events WHERE kind='challenge_done'").get().n, 2);
});

test("权威写入失败时回滚错题计数和学习事件，原提交可重试", async () => {
  importChallengesData([{ ...seed, id: "retry", title: "回滚题" }]);
  db.exec(`
    CREATE TEMP TRIGGER abort_attempt_test BEFORE INSERT ON practice_attempts
    WHEN NEW.submission_id='retry-write'
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END
  `);
  const bad = "function solution() { return 0; }";
  try {
    assert.equal((await run("retry", bad, "retry-write")).status, 500);
    assert.equal(db.prepare("SELECT wrong_count FROM challenges WHERE id='retry'").get().wrong_count, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM learning_events WHERE topic='回滚题'").get().n, 0);
  } finally {
    db.exec("DROP TRIGGER abort_attempt_test");
  }
  const retry = await run("retry", bad, "retry-write");
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).attempt.recorded, true);
  assert.equal(db.prepare("SELECT wrong_count FROM challenges WHERE id='retry'").get().wrong_count, 1);
});
