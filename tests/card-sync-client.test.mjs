import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";

test("浏览器从 Android WebView 的源跨域拉卡与评分", { timeout: 15000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-browser-cors-only";
  const server = createCardSyncServer(store, token);
  const preflights = [];
  server.on("request", (request) => {
    if (request.method === "OPTIONS") {
      preflights.push([request.headers["access-control-request-method"], request.headers.authorization]);
    }
  });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  store.publish({
    id: "lru", question: "LRU 如何淘汰旧键？", answer: "移除链表尾节点。", sourceId: "practice:lru",
  });

  const context = await browser.newContext();
  // Playwright 提供的页面没有真实远端地址，需要先允许访问本机测试服务。
  await context.grantPermissions(["local-network-access"], { origin: "https://localhost" });
  const page = await context.newPage();
  page.on("console", (entry) => {
    if (entry.type() === "error") t.diagnostic(entry.text());
  });
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: "<html></html>" }));
  await page.goto("https://localhost/");
  // 关闭 Playwright 拦截，确保 OPTIONS 由 Chromium 直接发给同步服务。
  await page.unroute("https://localhost/");
  const result = await page.evaluate(async ({ base, token }) => {
    const appOrigin = location.origin;
    const cards = await fetch(base + "/api/sync/cards?after=0", {
      headers: { Authorization: "Bearer " + token },
    });
    const { cards: [card] } = await cards.json();
    const response = await fetch(base + "/api/sync/reviews", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        operationId: "cross-origin-review", cardId: card.id, baseVersion: card.version, rating: 2, occurredAt: Date.now(),
      }),
    });
    return { appOrigin, pullStatus: cards.status, reviewStatus: response.status, reviewed: (await response.json()).card };
  }, { base, token });

  assert.equal(result.appOrigin, "https://localhost");
  assert.equal(result.pullStatus, 200);
  assert.equal(result.reviewStatus, 200);
  assert.equal(result.reviewed.id, "lru");
  assert.equal(result.reviewed.lastRating, 2);
  assert.equal(result.reviewed.version, 2);
  assert.deepEqual(preflights, [["GET", undefined], ["POST", undefined]]);
});

test("手机复习页断网重开后补传评分，桌面读回结果并处理旧版本冲突", { timeout: 45000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-browser-sync-only";
  const server = createCardSyncServer(store, token);
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const published = store.publish({
    id: "lru", question: "LRU 如何淘汰旧键？", answer: "删除双向链表尾部的节点。", sourceId: "practice:lru",
  });
  assert.equal(published.status, 200);

  async function connect(context) {
    const page = await context.newPage();
    await page.goto(base);
    await page.locator("#token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByText("同步完成", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "LRU 如何淘汰旧键？" }).waitFor();
    return page;
  }

  const desktop = await connect(await browser.newContext());
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const phone = await connect(phoneContext);
  const failures = [];
  phone.on("requestfailed", (req) => failures.push(req.method() + " " + new URL(req.url()).pathname + " " + req.failure()?.errorText));
  await phone.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await phoneContext.setOffline(true);
  await phone.getByRole("button", { name: "显示答案" }).click();
  await phone.getByText("删除双向链表尾部的节点。").waitFor();
  await phone.getByRole("button", { name: "记得", exact: true }).click();
  await phone.getByText("有评分待同步").waitFor();
  assert.equal(store.changes(0, 100).cards.length, 1);

  await phone.reload();
  await phone.getByText("有评分待同步").waitFor();
  await phoneContext.setOffline(false);
  try {
    await phone.getByText("同步完成", { exact: true }).waitFor({ timeout: 12000 });
  } catch (error) {
    throw new Error("恢复联网后状态：" + await phone.locator("#status").textContent() + " " + failures.join(", "), { cause: error });
  }
  await phone.getByText("上次评分 · 记得").waitFor();
  const [update] = store.changes(published.sequence, 100).cards;
  assert.equal(update.lastRating, 2);
  assert.equal(update.version, 2);
  assert.ok(update.nextDueAt > update.lastReviewedAt);

  await desktop.getByRole("button", { name: "显示答案" }).click();
  await desktop.getByRole("button", { name: "模糊", exact: true }).click();
  await desktop.getByText("另一台设备已更新此卡", { exact: false }).waitFor();
  await desktop.getByRole("button", { name: "撤下待同步评分" }).click();
  await desktop.getByText("有评分待同步").waitFor({ state: "hidden" });
  assert.equal(await desktop.locator("#due").textContent(), await phone.locator("#due").textContent());
  await desktop.getByText("上次评分 · 记得").waitFor();
  assert.deepEqual(store.changes(published.sequence, 100).cards, [update]);
});
