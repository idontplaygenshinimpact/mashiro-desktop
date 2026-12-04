// 跨端链路实测：Electron 判错 → 发布样卡（含参考答案/来源）→ 服务增量拉取 → 离线评分补传 → 桌面读回
// 用法：node scripts/verify-card-sync-e2e.mjs
// 全程隔离库 + 内存同步库，不碰真实备考数据。把本轮会话里的临时验证命令固化为可复跑脚本。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-e2e-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "test.db");
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
process.env.KNOWLEDGE_TREES_FILE = path.join(dir, "knowledge-trees.json");

try {
  const { db } = await import("../lib/db.mjs");
  const { review } = await import("../lib/review.mjs");
  const { markChallengeWrong } = await import("../lib/ai-career.mjs");
  const { CardSyncStore } = await import("../lib/card-sync.ts");
  const { createCardSyncServer } = await import("../lib/card-sync-server.ts");

  // ── ① Electron 实际判错（隔离库造题）：写题目 → 判错 → 自动建卡
  db.prepare(`INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,skeleton,test_code,source,done,wrong_count,created_at,mode)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("ch_demo", "Promise.all 失败语义", "手写题", 3, 5, 30000,
      "Promise.all 中某 Promise reject 后其余任务怎样？", "{}", "//t", "牛客 TOP101", 0, 0, Date.now(), "core");
  const marked = markChallengeWrong("ch_demo");
  assert.equal(marked.ok, true, "判错应成功");
  const row = db.prepare("SELECT id,answer,challenge_id FROM review_cards WHERE challenge_id=?").get("ch_demo");
  assert.ok(row, "判错应自动建卡");
  assert.equal(row.answer, "", "判错建卡时答案确实为空（历史缺陷，发布前补）");

  // ── ② 发布内容：走 Electron 发布入口的同一函数（含参考答案 + 原题来源）
  const published = review.getPublishableCard(String(row.id));
  assert.ok(published.answer.includes("【参考答案】"), "必须是人工参考答案，不是题干复述");
  assert.ok(published.answer.includes("allSettled"), "含 allSettled 关键考点");
  assert.ok(published.answer.includes("AbortController"), "含取消链路");
  assert.ok(published.sourceId.startsWith("practice:ch_demo"), "来源可反查原题");
  console.log("[e2e] 发布卡：", published.id, "|", published.sourceId);

  // ── ③ 启动同步服务（含 CORS 预检支持）
  const store = new CardSyncStore(":memory:");
  const token = "e2e-verify-token-0123456789abcdef-long";
  const lan = "https://192.168.45.103:8911";
  const server = createCardSyncServer(store, token, lan);
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", () => resolve(undefined)); });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (!port) throw new Error("服务未拿到端口");
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  // CORS 预检（真机 WebView 从 capacitor://localhost 拉取的必经路径）
  const pre = await fetch(`http://127.0.0.1:${port}/api/sync/cards`, {
    method: "OPTIONS",
    headers: { Origin: "capacitor://localhost", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" },
  });
  assert.equal(pre.status, 204, "OPTIONS 预检必须放行（真机跨域拉卡的硬门槛）");
  assert.equal(pre.headers.get("access-control-allow-origin"), "capacitor://localhost");
  console.log("[e2e] CORS 预检：204 ✓");

  try {
    // ── ④ Electron 发布 → 手机首次拉卡
    let r = await fetch(`http://127.0.0.1:${port}/api/sync/cards`, { method: "POST", headers: H, body: JSON.stringify(published) });
    assert.equal(r.status, 200);
    r = await fetch(`http://127.0.0.1:${port}/api/sync/cards?after=0`, { headers: H });
    const pulled = await r.json();
    assert.equal(pulled.cards.length, 1);
    assert.equal(pulled.cards[0].sourceId, published.sourceId);
    console.log("[e2e] 手机拉卡：1 张 ✓");

    // ── ⑤ 离线评分 → 联网补传（同一 operationId 重发验证只写一次）
    const op = { operationId: "e2e_op_1", cardId: published.id, baseVersion: 1, rating: 2, occurredAt: Date.now() };
    const r1 = await fetch(`http://127.0.0.1:${port}/api/sync/reviews`, { method: "POST", headers: H, body: JSON.stringify(op) });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    const r2 = await fetch(`http://127.0.0.1:${port}/api/sync/reviews`, { method: "POST", headers: H, body: JSON.stringify(op) });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.sequence, b1.sequence, "重复提交必须只写一次");
    console.log("[e2e] 评分补传：sequence", b1.sequence, "（重复提交不增）✓");

    // ── ⑥ 桌面读回：同一评分 + 下次到期时间（同步接口层）
    r = await fetch(`http://127.0.0.1:${port}/api/sync/cards?after=0`, { headers: H });
    const back = await r.json();
    const latest = back.cards.filter((c) => c.id === published.id).at(-1);
    assert.equal(latest.version, 2);
    assert.equal(latest.lastRating, 2);
    assert.ok(latest.nextDueAt > Date.now());
    console.log("[e2e] 同步接口读回：version", latest.version, "rating", latest.lastRating, "nextDueAt", latest.nextDueAt, "✓");

    // ── ⑦ 桌面消费：增量拉取 CHANGE STREAM → 幂等落库 → 今日读模型随证据变化
    process.env.MIANSHI_CARD_SYNC_URL = `http://127.0.0.1:${port}`;
    process.env.MIANSHI_CARD_SYNC_TOKEN = token;
    const { reflowSyncedCards, reflowCursor, consumedReviewStats } = await import("../lib/card-sync-reflow.ts");
    const reflow = await reflowSyncedCards((url, init) => fetch(url, init));
    assert.equal(reflow.ok, true, "桌面消费必须成功：" + String(reflow.error));
    assert.equal(reflow.applied, 1, "只有评分变更入账，发布变更不计");
    assert.equal(consumedReviewStats().linked, 1);
    const { buildTodayBrief } = await import("../lib/today-brief.ts");
    const brief = buildTodayBrief();
    assert.equal(brief.syncedReviews.linked, 1);
    assert.match(brief.text, /手机已同步 1 张评分/, "桌面今日读模型应看到手机评分");
    const replay = await reflowSyncedCards((url, init) => fetch(url, init));
    assert.equal(replay.applied, 0, "重复消费同一游标不得再写一份记录");
    console.log("[e2e] 桌面今日读回：cursor", reflowCursor(), "已消费 1 条评分，重放不增 ✓");
    console.log("[e2e] ✅ 全链路通过（样卡 ID：" + published.id + "）");
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
} finally {
  // db 单例持有文件句柄——先 checkpoint + close，否则 Windows 上 rmSync 会 EBUSY
  try {
    const { db } = await import("../lib/db.mjs");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  } catch { /* ignore */ }
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
