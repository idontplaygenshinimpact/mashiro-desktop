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
    // 用户指定的演示题：Promise.all 失败语义——复测题库里配了真人撰写的参考答案
    .run("ch_m3a_1", "Promise.all 失败语义", "手写题", 3, 5, 30000,
      "Promise.all 中某个 Promise 提前 reject，其余任务会怎样？如何全部收集结果？",
      "function explainPromiseAll() {}", "// tests", "牛客 TOP101", 0, 0, Date.now(), "core");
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
  assert.ok(published.question.includes("Promise.all"), "题面含考点");
  assert.ok(published.answer.length > 100, "发布时答案必须是能对照判断的参考答案（不是一句题干）");
  // 关键：用户要求"能帮助用户判断自己答对了什么"——必须是人工要点，不是原题描述复述
  assert.ok(published.answer.includes("【参考答案】"), "应带人工参考答案标记");
  assert.ok(published.answer.includes("allSettled"), "参考答案含关键考点 allSettled");
  assert.ok(published.answer.includes("AbortController"), "参考答案含取消链路 AbortController");
  assert.ok(published.answer.includes("答对标准"), "参考答案带可对照的判分要点");
  assert.ok(!published.answer.startsWith("【原题描述"), "不能把原题描述当答案（用户明确否决）");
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

test("M3a-4：全部样题的人工参考答案都带可对照的判分要点（不是题干复述）", async () => {
  const { RETEST_QUESTIONS } = await import("../lib/retest.mjs");
  assert.ok(RETEST_QUESTIONS.length >= 8, `内置样题至少 8 道（当前 ${RETEST_QUESTIONS.length}）`);
  for (const q of RETEST_QUESTIONS) {
    assert.ok(q.referenceAnswer?.startsWith("【参考答案】"), `${q.id} 应有人工参考答案标记`);
    assert.ok(q.referenceAnswer.includes("答对标准"), `${q.id} 应带可对照的判分要点`);
    assert.ok(q.referenceAnswer.length > 120, `${q.id} 答案应足够展开（不是一句题干）`);
    assert.ok(!q.referenceAnswer.startsWith("【原题描述"), `${q.id} 不得用原题描述冒充答案`);
  }
});
