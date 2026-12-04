// 工单一回归：桌面消费同步评分 → 今日/推荐随新证据变化；重放同一页只入账一次。
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { setupTempDb, cleanupTempDb, makeSelfSignedCert } from "./helpers.mjs";

const dir = setupTempDb("card-sync-reflow");
process.env.MIANSHI_CARD_SYNC_URL = "http://127.0.0.1:8911";
process.env.MIANSHI_CARD_SYNC_TOKEN = "reflow-token-0123456789abcdef-longer";
// 自签证书只覆盖 10.20.30.40（测试专用，不依赖未入库的 data/card-sync-cert）
const certs = makeSelfSignedCert(["10.20.30.40"]);
if (certs) process.env.MIANSHI_CARD_SYNC_CERT_DIR = certs.dir;

const { db } = await import("../lib/db.mjs");
const { buildTodayBrief } = await import("../lib/today-brief.ts");
const { nextPractice } = await import("../lib/practice-next.ts");
const { reflowSyncedCards, reflowCursor, consumedReviewStats } = await import("../lib/card-sync-reflow.ts");

const cardId = "sync-reflow-card-1";
const challengeId = "reflow-challenge-1";
const now = Date.now();
const entry = {
  id: cardId,
  question: "事件循环的执行顺序是什么？",
  answer: "同步任务 → 微任务 → 宏任务",
  sourceId: `practice:${challengeId}`,
  version: 2,
  nextDueAt: now + 4 * 24 * 3600_000,
  lastReviewedAt: now - 1000,
  lastRating: 1,
};
const page = {
  ok: true,
  cursor: 7,
  hasMore: false,
  entries: [
    { seq: 5, kind: "publish", operationId: null, card: { ...entry, version: 1, lastRating: undefined, lastReviewedAt: null } },
    { seq: 7, kind: "review", operationId: "op-reflow-1", card: entry },
  ],
};
const fakeFetcher = async () => ({ status: 200, json: async () => page });

test.after(() => {
  cleanupTempDb(dir);
  if (certs) { try { rmSync(certs.dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test("桌面回流：评分变更投影到今日/推荐，重复消费只入账一次", async () => {
  db.prepare("INSERT INTO review_cards (id, topic, question, answer, source, fsrs, fsrs_due, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(cardId, "事件循环", "手写题·事件循环", "同步→微任务→宏任务", "practice", "{}", now - 2 * 24 * 3600_000, now - 2 * 24 * 3600_000, now - 2 * 24 * 3600_000);
  db.prepare(`INSERT INTO challenges
    (id, title, category, difficulty, frequency, time_limit, description, skeleton, test_code, mode, io_cases, done, wrong_count, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(challengeId, "手写题·事件循环", "handwrite", 2, 2, 10, "", "", "__test__('ok')", "core", "", 0, 0, now);

  const before = buildTodayBrief();
  assert.equal(before.reviewDue, 1, "回流前有一张到期卡");
  assert.equal(before.syncedReviews.count, 0);
  assert.doesNotMatch(before.text, /手机已同步/);
  const practiceBefore = nextPractice(15);
  assert.ok(practiceBefore);
  assert.doesNotMatch(practiceBefore.reason, /手机复习/);

  const first = await reflowSyncedCards(fakeFetcher);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.applied, 1, "只消费评分变更，发布变更不入账");
  assert.equal(first.unlinked, 0, "同一张卡按 ID 关联成功");
  assert.equal(reflowCursor(), 7, "先落证据再推进游标");
  assert.equal(consumedReviewStats().linked, 1);

  const after = buildTodayBrief();
  assert.match(after.text, /手机已同步 1 张评分/, "今日简报读到新证据");
  assert.equal(after.reviewDue, 0, "到期时间以服务端为准，旧卡不再出现在今日到期");
  const practiceAfter = nextPractice(15);
  assert.ok(practiceAfter);
  assert.equal(practiceAfter.challengeId, challengeId);
  assert.match(practiceAfter.reason, /手机复习标记为未掌握/, "推荐理由随新证据改变");

  const events = db.prepare("SELECT topic, kind, result, quality FROM learning_events").all();
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0] }, { topic: "事件循环", kind: "review", result: "partial", quality: 1 / 3 });

  // 重放同一页：把游标退回后再次消费，只增加一份有效记录
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run("sync_reflow_cursor", "0", Date.now());
  const replay = await reflowSyncedCards(fakeFetcher);
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, 0);
  assert.equal(replay.skipped, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_consumed_reviews").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM learning_events").get().n, 1);
});

test("未关联旧卡：保留待关联证据但不伪造学习事件", async () => {
  db.prepare("DELETE FROM sync_consumed_reviews").run();
  db.prepare("DELETE FROM learning_events").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run("sync_reflow_cursor", "0", Date.now());
  const unknown = {
    ok: true, cursor: 9, hasMore: false,
    entries: [{ seq: 9, kind: "review", operationId: "op-unlinked", card: { ...entry, id: "card-not-in-desktop", version: 3, sourceId: "unknown-source" } }],
  };
  const result = await reflowSyncedCards(async () => ({ status: 200, json: async () => unknown }));
  assert.equal(result.ok, true);
  assert.equal(result.unlinked, 1);
  assert.equal(consumedReviewStats().linked, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM learning_events").get().n, 0);
});

test("并发倒序返回：旧响应不得把游标退回，评分仍只入账一次", async () => {
  db.prepare("DELETE FROM sync_consumed_reviews").run();
  db.prepare("DELETE FROM learning_events").run();
  db.prepare("DELETE FROM card_reviews").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run("sync_reflow_cursor", "0", Date.now());

  // 两个并发请求：先发起的 A 带着 cursor=2，后发起的 B 带着 cursor=3；B 先返回、A 后返回。
  const pageA = {
    ok: true, cursor: 2, hasMore: false,
    entries: [{ seq: 2, kind: "review", operationId: "op-slow-old", card: { ...entry, version: 2 } }],
  };
  const pageB = {
    ok: true, cursor: 3, hasMore: false,
    entries: [{ seq: 3, kind: "review", operationId: "op-fast-new", card: { ...entry, version: 3, lastRating: 3, nextDueAt: now + 9 * 24 * 3600_000 } }],
  };
  const deferred = (page) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    return { fetcher: async () => { await gate; return { status: 200, json: async () => page }; }, release: () => release() };
  };
  const a = deferred(pageA);
  const b = deferred(pageB);

  const runA = reflowSyncedCards(a.fetcher); // 先发起（读到的游标更旧）
  const runB = reflowSyncedCards(b.fetcher);
  b.release();
  const resB = await runB;
  assert.equal(resB.ok, true, JSON.stringify(resB));
  assert.equal(reflowCursor(), 3, "新响应先把游标推到 3");
  a.release();
  const resA = await runA;

  assert.equal(resA.ok, true, JSON.stringify(resA));
  assert.equal(reflowCursor(), 3, "后到的旧响应（cursor=2）不得把游标退回 2");
  assert.equal(resA.cursor, 3, "返回的游标也必须是库中现值");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sync_consumed_reviews").get().n, 2, "两个不同版本各入账一次");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM learning_events").get().n, 2, "不重复写学习事件");

  // 旧版本不得把到期时间改回去：以更高版本为准
  const card = db.prepare("SELECT fsrs_due FROM review_cards WHERE id=?").get(cardId);
  assert.equal(card.fsrs_due, now + 9 * 24 * 3600_000, "乱序旧页不得覆盖新版本的到期时间");
});

test("HTTPS：证书不覆盖地址时给可执行提示，不发请求", { skip: certs ? false : "openssl 不可用，无法生成测试证书" }, async () => {
  const prevUrl = process.env.MIANSHI_CARD_SYNC_URL;
  process.env.MIANSHI_CARD_SYNC_URL = "https://127.0.0.1:8911"; // 自签证书 SAN 不含回环地址
  let called = 0;
  try {
    const result = await reflowSyncedCards(async () => { called += 1; return { status: 200, json: async () => ({ ok: true }) }; });
    assert.equal(result.ok, false);
    assert.match(String(result.error), /SAN/, "错误必须点明证书覆盖范围");
    assert.match(String(result.error), /MIANSHI_CARD_SYNC_URL|card-sync-cert/, "错误必须给出可执行的下一步");
    assert.equal(called, 0, "证书不覆盖时不应发出请求");
  } finally {
    if (prevUrl === undefined) delete process.env.MIANSHI_CARD_SYNC_URL;
    else process.env.MIANSHI_CARD_SYNC_URL = prevUrl;
  }
});

