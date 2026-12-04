// 手机评分回流 → 桌面推荐排序。
//
// 真实缺陷：桌面发布的卡 sourceId 是 "practice:phone_target · 牛客 TOP101"
//（后缀是来源名）。推荐逻辑直接切 `practice:` 前缀，把后缀也当成题目 ID，
// 于是评分虽然收到了（sync_consumed_reviews.linked=1），推荐却匹配不到任何题。
//
// 本回归刻意用发布函数 getPublishableCard 实际生成的卡，不放手工拼的 sourceId；
// 并且放两道候选题——修复前目标题排第二，修复后必须升到首位并给出手机复习理由。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const temp = setupTempDb("practice-phone-review", { isolateDataDir: true });
process.env.MIANSHI_CARD_SYNC_URL = "http://127.0.0.1:8911";
process.env.MIANSHI_CARD_SYNC_TOKEN = "phone-review-token-0123456789abcdef";

const { db } = await import("../lib/db.ts");
const { importChallengesData } = await import("../lib/ai-career.ts");
const { review } = await import("../lib/review.ts");
const { nextPractice } = await import("../lib/practice-next.ts");
const { reflowSyncedCards } = await import("../lib/card-sync-reflow.ts");
const { challengeIdFromSource } = await import("../lib/card-source.ts");

after(() => {
  db.close();
  cleanupTempDb(temp);
});

const seed = {
  category: "handwrite",
  difficulty: 1,
  skeleton: "function solution() {}",
  testCode: 'async function __test__() { __assert__(true); }',
  mode: "core",
};

test("稳定题目 ID：发布卡的来源后缀不当成题目 ID（兼容已有卡）", () => {
  assert.equal(challengeIdFromSource("practice:phone_target"), "phone_target", "老卡：无后缀");
  assert.equal(challengeIdFromSource("practice:phone_target · 牛客 TOP101"), "phone_target", "新卡：带来源后缀");
  assert.equal(challengeIdFromSource("practice:phone_target|牛客"), "phone_target", "兼容竖线分隔");
  assert.equal(challengeIdFromSource("review:card-1"), null, "非 practice 来源不猜题目");
  assert.equal(challengeIdFromSource(""), null);
});

test("手机评 Hard 回流后：目标题升到首位，理由是「手机复习标记为未掌握」", async () => {
  importChallengesData([
    // 目标题：手机复习过，但桌面自己的错题证据弱（frequency/wrong_count 都低）
    { ...seed, id: "phone_target", title: "Promise.all 的失败语义", source: "牛客 TOP101", timeLimit: 12, frequency: 2 },
    // 干扰题：桌面证据更强（高频 + 错过 7 次），修复前它一定排在首位
    { ...seed, id: "decoy_pool", title: "手写 Promise 并发控制", source: "ai-career", timeLimit: 15, frequency: 9 },
  ]);
  db.prepare("UPDATE challenges SET wrong_count=7 WHERE id=?").run("decoy_pool");

  // 用「判错自动建卡」的同一条路径建卡，再走发布函数：sourceId 由生产代码生成
  const card = review.addCard({
    topic: "手写题·Promise.all 失败语义",
    question: "请完整实现并讲清原理：Promise.all 的失败语义",
    answer: "",
    source: "手写题库",
    challengeId: "phone_target",
  });
  assert.ok(card?.id, "建卡失败");
  const published = review.getPublishableCard(card.id);
  assert.ok(published, "发布函数应返回可发布卡");
  assert.equal(published.sourceId, "practice:phone_target · 牛客 TOP101", "发布卡带来源后缀（真实格式）");

  // 前置：修复前/回流前，干扰题在首位（证明后面的变化来自手机评分，不是原本就排第一）
  const before = nextPractice(15);
  assert.equal(before.challengeId, "decoy_pool", `回流前应由干扰题占首位，实得 ${before.challengeId}`);

  // 手机评 Hard（rating=1）→ 同步服务已确认 → 桌面增量消费
  const entry = {
    seq: 1,
    kind: "review",
    operationId: "op-hard-once",
    card: {
      ...published,
      version: 2,
      lastRating: 1,
      lastReviewedAt: Date.now(),
      nextDueAt: Date.now() + 24 * 3600_000,
    },
  };
  const result = await reflowSyncedCards(async () => ({
    status: 200,
    json: async () => ({ ok: true, cursor: 1, hasMore: false, entries: [entry] }),
  }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.applied, 1);

  const consumed = db.prepare("SELECT source_id, rating, linked FROM sync_consumed_reviews WHERE card_id=?").get(card.id);
  assert.equal(consumed.linked, 1, "评分必须关联到桌面题，而不是只记一条待关联");
  assert.equal(consumed.rating, 1);
  // 兼容：库里保留的是带后缀的原串（不回填），读的时候解析
  assert.equal(consumed.source_id, "practice:phone_target · 牛客 TOP101");

  const after = nextPractice(15);
  assert.equal(after.challengeId, "phone_target", `目标题应升到首位，实得 ${after?.challengeId}`);
  assert.match(after.reason, /手机复习标记为未掌握/);
  assert.equal(after.taskId, "practice:phone_target");
});
