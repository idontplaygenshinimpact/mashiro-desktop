import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";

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
