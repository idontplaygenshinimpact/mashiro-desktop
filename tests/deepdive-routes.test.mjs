// 项目深挖路由层回归（/api/deepdive/*）：闭卷口径 + 幂等 + query 契约
// 锁的行为：
//   ① start/answer 出参不含判据本体与证据（闭卷——判据/证据只在 review 出）；
//   ② 提交后才出依据（answer 带 hits/misses/basis）；
//   ③ 漏点接复测幂等（重复 POST 只一条任务）；
//   ④ /back 是 GET query 契约（topic 必填缺失 → 400 人话，不是 VALIDATION_ERROR）。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { setupTempDb, cleanupTempDb, clearAllTables, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("deepdive-routes", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const { createRouter } = await import("../lib/routes/router.mjs");
const { registerDeepDiveRoutes } = await import("../plugins/job-hunter/routes/deepdive.mjs");
const PE = await import("../lib/project-evidence.ts");
const memory = (await import("../lib/memory.ts")).memory;

const router = createRouter();
registerDeepDiveRoutes(router);
const ROOT = process.cwd();
function findLine(repoFile, needle) {
  const text = readFileSync(`${ROOT}/${repoFile}`, "utf8");
  const idx = text.split("\n").findIndex((l) => l.includes(needle));
  assert.ok(idx >= 0, `锚点漂移：${repoFile} 找不到「${needle}」`);
  return idx + 1;
}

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
  try { json = JSON.parse(res.body); } catch { /* 非 JSON */ }
  return { status: res.status, json, ends: res.ends };
}

beforeEach(async () => {
  await clearAllTables();
  resetMemoryState(memory);
  try { db.exec("DELETE FROM deep_dive_sessions"); } catch { /* ignore */ }
  try { db.exec("DELETE FROM retest_tasks"); } catch { /* ignore */ }
});
after(() => { cleanupTempDb(dbDir); });

function evidence() {
  return PE.parseConclusions(JSON.stringify({
    conclusions: [
      { claim: "手机端评分先写进端侧同步库 changes 流，断网时不丢", refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "sync_changes"), endLine: 0 }], evidenceType: "source" },
      { claim: "服务端按 operationId 唯一去重，断网重试不会重复计分", refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "operation_id TEXT UNIQUE"), endLine: 0 }], evidenceType: "source" },
    ],
  }), "证据组");
}

test("start → answer → review → retest 全链路（闭卷口径 + 幂等）", async () => {
  const start = await call("/api/deepdive/start", { method: "POST", body: { resumeLine: "实现了手机离线评分与桌面推荐回流", evidence: evidence() } });
  assert.equal(start.status, 200, start.raw);
  assert.equal(start.json.ok, true);
  const s = start.json.session;
  assert.equal(s.questions.length, 3);
  for (const q of s.questions) {
    assert.equal(q.keyPoints, undefined, "start 出参不带判据（闭卷）");
    assert.equal(q.evidenceRefs, undefined, "start 出参不带证据位置（闭卷）");
    assert.ok(q.question.length > 8, "问题完整");
  }

  const answer = await call("/api/deepdive/answer", { method: "POST", body: { sessionId: s.id, layer: 2, answer: "存本地，联网再传", submissionId: "rt-1" } });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.ok, true);
  assert.notEqual(answer.json.answer.state, "hit", "漏答不给过");
  assert.ok(answer.json.answer.misses.length >= 1, "提交后才出依据（漏点）");

  const replay = await call("/api/deepdive/answer", { method: "POST", body: { sessionId: s.id, layer: 2, answer: "存本地，联网再传", submissionId: "rt-1" } });
  assert.equal(replay.json.replayed, true, "重放幂等");

  const review = await call("/api/deepdive/review", { method: "POST", body: { sessionId: s.id } });
  assert.equal(review.json.ok, true);
  const l2 = review.json.review.find((x) => x.layer === 2);
  assert.equal(l2.answer, "存本地，联网再传", "复盘给用户原话");
  assert.ok(l2.evidenceRefs.length >= 1, "复盘才带证据");

  const r1 = await call("/api/deepdive/retest", { method: "POST", body: { sessionId: s.id, layer: 2 } });
  assert.equal(r1.json.ok, true, r1.raw);
  const r2 = await call("/api/deepdive/retest", { method: "POST", body: { sessionId: s.id, layer: 2 } });
  assert.equal(r2.json.task.id, r1.json.task.id, "重复点击复用同一任务");
  const open = db.prepare("SELECT COUNT(*) AS n FROM retest_tasks WHERE state IN ('learning','due')").get().n;
  assert.equal(open, 1);

  const back = await call(`/api/deepdive/back?topic=${encodeURIComponent(r1.json.task.point)}`);
  assert.equal(back.json.ok, true);
  assert.ok(back.json.items.length >= 1, "复测考点能回到深挖问题");
});

test("契约错误是人话：缺 resumeLine / 缺 topic / 会话不存在", async () => {
  const noResume = await call("/api/deepdive/start", { method: "POST", body: {} });
  assert.equal(noResume.status, 400);
  assert.match(String(noResume.json.error), /简历描述/, "错误是人话");
  assert.equal(String(noResume.raw).includes("VALIDATION_ERROR"), false, "不上屏英文代号");

  const noTopic = await call("/api/deepdive/back");
  assert.equal(noTopic.status, 400);
  assert.match(String(noTopic.json.error), /topic 必填/);

  const noSession = await call("/api/deepdive/review", { method: "POST", body: { sessionId: "dd_none" } });
  assert.equal(noSession.status, 404);
  assert.match(String(noSession.json.error), /不存在/);
});
