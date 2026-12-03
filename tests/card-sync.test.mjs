import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";

const run = promisify(execFile);

test("联机同步只允许白名单来源预检，业务请求仍需凭据", async (t) => {
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-cors-integration";
  const lan = "https://192.168.0.25:8911";
  const server = createCardSyncServer(store, token, lan);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;

  function preflight(route, origin, method, requestedHeaders = "Authorization,Content-Type") {
    return fetch(base + "/api/sync/" + route, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": requestedHeaders,
      },
    });
  }

  for (const origin of ["capacitor://localhost", "http://localhost", "https://localhost", lan]) {
    const pull = await preflight("cards?after=0", origin, "GET", "authorization");
    assert.equal(pull.status, 204);
    assert.equal(pull.headers.get("access-control-allow-origin"), origin);
    assert.match(pull.headers.get("vary"), /Access-Control-Request-Headers/);

    const review = await preflight("reviews", origin, "POST");
    assert.equal(review.status, 204);
    assert.equal(review.headers.get("access-control-allow-origin"), origin);
    assert.equal(review.headers.get("access-control-allow-methods"), "POST");
    assert.equal(review.headers.get("access-control-allow-headers"), "authorization, content-type");
  }

  const foreign = await preflight("cards", "https://localhost.example.com", "GET");
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  assert.equal((await preflight("reviews", "https://localhost", "DELETE")).status, 403);
  assert.equal((await preflight("reviews", "https://localhost", "POST", "authorization, x-unlisted")).status, 403);

  const unauthorized = await fetch(base + "/api/sync/cards", { headers: { Origin: "https://localhost" } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("access-control-allow-origin"), "https://localhost");
  assert.equal(unauthorized.headers.get("vary"), "Origin");
  const foreignPull = await fetch(base + "/api/sync/cards", {
    headers: { Origin: "https://localhost.example.com", Authorization: "Bearer " + token },
  });
  assert.equal(foreignPull.headers.get("access-control-allow-origin"), null);
});

test("两端共用卡片：增量读取、重复评分、并发版本冲突和服务重启恢复", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "mashiro-card-sync-"));
  const filename = path.join(dir, "deck.db");
  const token = "test-fixture-secret-for-local-integration-only";
  let store;
  let server;
  let base;
  async function start() {
    store = new CardSyncStore(filename);
    server = createCardSyncServer(store, token);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  async function stop() {
    if (!server) return;
    await new Promise((resolve) => server.close(resolve));
    store.close();
    server = null;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();

  async function request(endpoint, { body, authenticated = true } = {}) {
    const headers = {};
    if (authenticated) headers.authorization = "Bearer " + token;
    if (body) headers["content-type"] = "application/json";
    const res = await fetch(base + endpoint, { method: body ? "POST" : "GET", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }

  assert.equal((await request("/api/health", { authenticated: false })).status, 200);
  assert.equal((await request("/api/sync/cards", { authenticated: false })).status, 401);
  assert.equal((await request("/api/challenges/run", { body: {} })).status, 404);
  assert.deepEqual((await request("/api/sync/cards")).body.cards, []);

  const body = { id: "lru", question: "容量边界怎么处理？", answer: "满后移除最旧键", sourceId: "practice:lru" };
  const published = await request("/api/sync/cards", { body });
  assert.equal(published.status, 200);
  assert.equal(published.body.card.version, 1);
  assert.deepEqual(await request("/api/sync/cards", { body }), published);
  const first = await request("/api/sync/cards?limit=1");
  assert.equal(first.body.cards.length, 1);
  assert.equal(first.body.cards[0].question, body.question);
  assert.equal(first.body.cursor, published.body.sequence);

  const occurredAt = Date.now();
  const offline = { operationId: "phone-1", cardId: "lru", baseVersion: 1, rating: 2, occurredAt };
  const reviewed = await request("/api/sync/reviews", { body: offline });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.card.version, 2);
  assert.ok(reviewed.body.card.nextDueAt > occurredAt);
  assert.deepEqual(await request("/api/sync/reviews", { body: offline }), reviewed);
  assert.equal((await request("/api/sync/reviews", { body: { ...offline, rating: 0 } })).status, 409);

  const desktop = await request("/api/sync/cards?after=" + first.body.cursor);
  assert.deepEqual(desktop.body.cards, [reviewed.body.card]);
  assert.equal(desktop.body.hasMore, false);

  const concurrent = await Promise.all(["desktop-2", "phone-2"].map((operationId) => request(
    "/api/sync/reviews", { body: { ...offline, operationId, baseVersion: 2 } },
  )));
  assert.deepEqual(concurrent.map((x) => x.status).sort(), [200, 409]);
  const committed = concurrent.find((x) => x.status === 200);
  const conflict = concurrent.find((x) => x.status === 409);
  assert.equal(conflict.body.error, "CARD_VERSION_CONFLICT");
  assert.deepEqual(conflict.body.card, committed.body.card);

  const backupPath = path.join(dir, "backup.db");
  const script = path.join(import.meta.dirname, "..", "bin", "card-sync-backup.mjs");
  const processOptions = { env: { ...process.env, MIANSHI_CARD_SYNC_DB: filename }, windowsHide: true };
  await run(process.execPath, [script, backupPath], processOptions);
  await assert.rejects(run(process.execPath, [script, backupPath], processOptions), /EEXIST/);
  const restored = new CardSyncStore(backupPath);
  try {
    assert.deepEqual(restored.changes(desktop.body.cursor, 100).cards, [committed.body.card]);
    assert.equal(restored.applyReview(offline).sequence, reviewed.body.sequence);
    assert.equal(restored.changes(desktop.body.cursor, 100).cards.length, 1);
  } finally {
    restored.close();
  }

  await stop();
  await start();
  assert.deepEqual(await request("/api/sync/reviews", { body: offline }), reviewed);
  const reread = await request("/api/sync/cards?after=" + desktop.body.cursor);
  assert.deepEqual(reread.body.cards, [committed.body.card]);
  assert.equal(reread.body.cards[0].version, 3);
});
