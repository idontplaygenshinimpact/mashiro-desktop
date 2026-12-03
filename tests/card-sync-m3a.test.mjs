// M3a 桌面出卡护栏：真实判错 → 找到卡 → 发布带题面/参考答案/原题来源
// 关键：判错自动建卡时 answer 为空（历史缺陷），发布前必须从原题/讲解存档补全，且来源可反查。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dir = setupTempDb("m3a-publish");
const { db } = await import("../lib/db.mjs");
const { review } = await import("../lib/review.mjs");
const { markChallengeWrong } = await import("../lib/ai-career.mjs");
const { createCardSyncServer } = await import("../lib/card-sync-server.ts");
const { CardSyncStore } = await import("../lib/card-sync.ts");

beforeEach(async () => { await clearAllTables(); });
after(() => cleanupTempDb(dir));

/** 造一道可判错的题（用隔离库，不碰真实备考记录） */
function seedChallenge() {
  db.prepare("DELETE FROM challenges WHERE id=?").run("ch_m3a_1");
  db.prepare(`INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,skeleton,test_code,source,done,wrong_count,created_at,mode)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("ch_m3a_1", "手写防抖 debounce", "手写题", 3, 5, 30000,
      "实现 debounce(fn, delay)，支持 immediate 参数；说明与 throttle 的区别及典型使用场景。",
      "function debounce(fn, delay, immediate) {}", "// tests", "牛客 TOP101", 0, 0, Date.now(), "core");
}

test("M3a-1：判错自动建卡带 challengeId，发布时答案不再为空且来源可反查", () => {
  seedChallenge();
  const marked = markChallengeWrong("ch_m3a_1");
  assert.equal(marked.ok, true, "真实判错路径应成功");

  // 找到刚判错的题对应的卡（题面里带原题标题 + challengeId 关联）
  const card = db.prepare("SELECT id, topic, question, answer, challenge_id FROM review_cards WHERE challenge_id=?")
    .get("ch_m3a_1");
  assert.ok(card, "判错应自动建复习卡");
  assert.equal(card.answer, "", "判错建卡时答案确实为空（历史缺陷——发布前必须补）");

  // 发布形态：走 getPublishableCard（桌面发布 IPC 的同一入口）
  const published = review.getPublishableCard(card.id);
  assert.ok(published, "应能生成可发布卡");
  assert.ok(published.question.includes("手写防抖"), "题面含考点");
  assert.ok(published.answer.length > 20, "发布时答案必须补全（不能把空答案推给手机）");
  assert.ok(published.answer.includes("原题"), "答案应标注来自原题 description");
  assert.ok(published.sourceId.startsWith("practice:ch_m3a_1"), "来源必须带原题 id，可反查");
  assert.ok(published.sourceId.includes("牛客"), "来源带上原题站点信息");
  assert.ok(published.id === card.id, "卡片 ID 稳定（重复发布不新建）");
});

test("M3a-2：重复发布同一张卡，ID 与原有进度保持一致", async () => {
  seedChallenge();
  markChallengeWrong("ch_m3a_1");
  const card = db.prepare("SELECT id FROM review_cards WHERE challenge_id=?").get("ch_m3a_1");
  const published = review.getPublishableCard(card.id);

  const syncDb = new CardSyncStore(`:memory:`);
  const token = "m3a-test-token-0123456789abcdef-longer";
  const server = createCardSyncServer(syncDb, token);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const post = () => fetch(`http://127.0.0.1:${port}/api/sync/cards`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(published),
  });
  try {
    const r1 = await post();
    assert.equal(r1.status, 200, "首次发布应成功");
    const b1 = await r1.json();
    const r2 = await post();
    assert.equal(r2.status, 200, "重复发布应幂等");
    const b2 = await r2.json();
    assert.equal(b2.card.id, b1.card.id, "卡片 ID 不变");
    assert.equal(b2.card.version, b1.card.version, "重复发布不推进版本（进度不丢）");
    const pulled = await fetch(`http://127.0.0.1:${port}/api/sync/cards?after=0`, {
      headers: { Authorization: "Bearer " + token },
    });
    const body = await pulled.json();
    assert.equal(body.cards.length, 1, "增量拉取只有一张卡（不是两张）");
    assert.equal(body.cards[0].sourceId, published.sourceId, "手机端拿到的来源完整");
  } finally {
    await new Promise((r) => server.close(r));
    syncDb.close();
  }
});

test("M3a-3：无讲解存档且无原题描述时，如实标注待补（不编造答案）", () => {
  db.prepare(`INSERT INTO review_cards (id, topic, question, answer, source, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run("rc_empty", "某冷门考点", "请讲清某冷门考点", "", "手工", Date.now(), Date.now());
  const p = review.getPublishableCard("rc_empty");
  assert.ok(p);
  assert.ok(p.answer.includes("待补参考答案"), "缺答案时必须如实标注，不能编造");
});
