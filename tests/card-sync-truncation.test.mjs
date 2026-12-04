// 响应体半途断开回归：服务被 kill / 网络断 / 代理截断时，请求必须快速失败，
// 不能悬挂（旧实现只监听 res.end，Promise 永不 settle，界面卡在"同步中"）。
// 同时验证悬挂修复后的业务行为：游标保留、今日页照常显示本地数据、恢复连接后补传成功。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { setupTempDb, cleanupTempDb, makeSelfSignedCert } from "./helpers.mjs";

const dir = setupTempDb("card-sync-truncation");
const certs = makeSelfSignedCert(["127.0.0.1"]);
if (certs) process.env.MIANSHI_CARD_SYNC_CERT_DIR = certs.dir;
process.env.MIANSHI_CARD_SYNC_TOKEN = "truncation-token-0123456789abcdef";

const tls = await import("../lib/card-sync-tls.ts");
const { db } = await import("../lib/db.mjs");
const { buildTodayBrief } = await import("../lib/today-brief.ts");
const { reflowSyncedCards, reflowCursor } = await import("../lib/card-sync-reflow.ts");

const cardId = "trunc-card-1";
const challengeId = "trunc-challenge-1";
const now = Date.now();

test.after(() => {
  cleanupTempDb(dir);
  if (certs) { try { rmSync(certs.dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

/** 只写一小段 body 就掐断连接（模拟服务被 kill / 代理截断） */
function truncate(res) {
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "4096" });
  res.write('{"ok":true,"cursor":7,"entries":[');
  // 先把响应头 + 部分 body 真正刷到客户端，再销毁 socket：
  // 这样请求本身已经发完，只有 res 的 aborted/close 能感知中断 → 才复现"悬挂"。
  setTimeout(() => res.socket?.destroy(), 50);
}

test("HTTPS：响应体半途断开必须快速失败，不能悬挂", { skip: certs ? false : "openssl 不可用" }, async () => {
  const server = createHttpsServer({ cert: readFileSync(certs.cert), key: readFileSync(certs.key) }, (_req, res) => truncate(res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  try {
    const caFetch = tls.createCaFetch(readFileSync(certs.ca, "utf8"));
    const started = Date.now();
    await assert.rejects(
      () => caFetch(`https://127.0.0.1:${port}/api/sync/cards?after=0`, { headers: { Authorization: "Bearer x" }, timeoutMs: 5000 }),
      (e) => /中断|不完整|响应超时/.test(String(e?.message || e)),
      "半截响应必须报中断类错误",
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4000, `必须在超时前快速失败，实际 ${elapsed}ms`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(undefined)));
  }
});

test("回流遇半截响应：游标保留、今日页照常显示本地数据；恢复后补传成功", async () => {
  db.prepare("INSERT INTO review_cards (id, topic, question, answer, source, fsrs, fsrs_due, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(cardId, "事件循环", "手写题·事件循环", "同步→微任务→宏任务", "practice", "{}", now - 2 * 24 * 3600_000, now - 3 * 24 * 3600_000, now - 3 * 24 * 3600_000);
  db.prepare(`INSERT INTO challenges
    (id,title,category,difficulty,frequency,time_limit,description,skeleton,test_code,mode,io_cases,done,wrong_count,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(challengeId, "手写题·事件循环", "handwrite", 2, 2, 10, "", "", "__test__('ok')", "core", "", 0, 0, now);

  // 先造一个"已消费到 5"的游标，模拟之前同步过的状态
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run("sync_reflow_cursor", "5", Date.now());

  let mode = "truncate";
  const valid = {
    ok: true, cursor: 7, hasMore: false,
    entries: [{
      seq: 7, kind: "review", operationId: "op-trunc-1",
      card: {
        id: cardId, question: "手写题·事件循环", answer: "同步→微任务→宏任务",
        sourceId: `practice:${challengeId}`, version: 2,
        nextDueAt: now + 3 * 24 * 3600_000, lastReviewedAt: now, lastRating: 1,
      },
    }],
  };
  const server = createHttpServer((_req, res) => {
    if (mode === "truncate") { truncate(res); return; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(valid));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  process.env.MIANSHI_CARD_SYNC_URL = `http://127.0.0.1:${port}`;

  try {
    // ① 半截响应：必须返回失败，且不能悬挂
    const started = Date.now();
    const failed = await reflowSyncedCards();
    const elapsed = Date.now() - started;
    assert.equal(failed.ok, false, "半截响应不能让回流被当成成功");
    assert.ok(elapsed < 6000, `回流必须在超时前返回，实际 ${elapsed}ms`);
    assert.equal(reflowCursor(), 5, "失败时游标必须保留，不能推进也不能清零");

    // ② 今日页照常显示本地数据（回流失败不阻断渲染）
    const brief = buildTodayBrief();
    assert.equal(brief.ok, true);
    assert.equal(brief.reviewDue, 1, "本地到期卡仍要出现在今日");
    assert.equal(brief.syncedReviews.count, 0, "失败时不应把半截数据记成已同步");

    // ③ 恢复连接后重试：补传成功，游标推进，评分入账
    mode = "ok";
    const ok = await reflowSyncedCards();
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.applied, 1);
    assert.equal(reflowCursor(), 7, "恢复后游标推进到 7");
    assert.equal(buildTodayBrief().syncedReviews.linked, 1, "桌面今日读模型看到手机评分");
    assert.equal(buildTodayBrief().reviewDue, 0, "到期时间以服务端为准");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(undefined)));
  }
});
