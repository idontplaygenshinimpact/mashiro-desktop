import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";

/** 准备一轮已答完第 1 题、已退出的短面试，供续接异常路径回归复用。 */
async function openInterviewWithOneAnswer(t, browser, tag) {
  const store = new CardSyncStore(":memory:");
  const token = `test-fixture-si-${tag}-0123456789abcdef`;
  const server = createCardSyncServer(store, token);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  store.publish({
    id: "si1", question: "Promise.all 失败语义？", answer: "答对标准：fail-fast、其余任务不取消、allSettled。",
    sourceId: "practice:si1 · 牛客 TOP101", keyPoints: ["fail-fast", "其余任务不取消", "allSettled"],
  });
  store.publish({
    id: "si2", question: "事件循环 tick 顺序？", answer: "答对标准：同步先、微任务全清、每轮一个宏任务。",
    sourceId: "practice:si2 · 力扣", keyPoints: ["同步先", "微任务全清", "每轮一个宏任务"],
  });
  store.publish({
    id: "si3", question: "强弱缓存响应头？", answer: "答对标准：Cache-Control、ETag、304。",
    sourceId: "practice:si3 · 掘金", keyPoints: ["Cache-Control", "ETag", "304"],
  });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  await ctx.addInitScript(() => { delete AbortSignal.timeout; });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("button", { name: "开始复习" }).waitFor({ timeout: 12000 });
  await page.getByRole("button", { name: /开始短面试/ }).click();
  await page.getByText("第 1/3 题").waitFor({ timeout: 10000 });
  await page.locator("#si-answer").fill("fail-fast，其他任务不会取消");
  await page.getByRole("button", { name: "提交本题" }).click();
  await page.getByText("只答了一半", { exact: false }).waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "退出" }).click();
  const sessionId = await page.evaluate(() => localStorage.getItem("mashiro-si-session"));
  assert.ok(sessionId, "退出后应保留会话 id 以便续接");
  return { page, sessionId };
}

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
    // 新版首屏是「今日」；未连接时被引导到设置页填凭据
    await page.locator("#token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    // 连接成功回到今日，出现「开始复习」才算真的读到卡
    const start = page.getByRole("button", { name: "开始复习" });
    await start.waitFor({ timeout: 12000 });
    await start.click();
    await page.getByRole("heading", { name: "LRU 如何淘汰旧键？" }).waitFor();
    return page;
  }

  const desktop = await connect(await browser.newContext());
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  // 老版 Android WebView 有 AbortController，但没有 AbortSignal.timeout。
  await phoneContext.addInitScript(() => { delete AbortSignal.timeout; });
  const phone = await connect(phoneContext);
  const failures = [];
  phone.on("requestfailed", (req) => failures.push(req.method() + " " + new URL(req.url()).pathname + " " + req.failure()?.errorText));
  await phone.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await phoneContext.setOffline(true);
  await phone.getByRole("button", { name: "显示答案" }).click();
  await phone.getByText("删除双向链表尾部的节点。").waitFor();
  await phone.getByRole("button", { name: "记得", exact: true }).click();
  // 单卡一轮：评分后立刻进小结，待同步数为 1（先写本机，不等网络）
  await phone.getByText("本轮完成").waitFor();
  assert.equal(await phone.locator("#summary-pending").textContent(), "1");
  assert.equal(store.changes(0, 100).cards.length, 1);

  await phone.reload();
  // 强制停止/刷新后：待同步队列仍在，记录页可见
  await phone.getByRole("button", { name: "记录" }).first().click();
  await phone.getByText("待同步（1）").waitFor();
  await phoneContext.setOffline(false);
  // 同步状态在设置页可见（今日页只有徽标）；切过去确认补传完成
  await phone.getByRole("button", { name: "设置" }).click();
  try {
    await phone.getByText("同步完成", { exact: true }).waitFor({ timeout: 12000 });
  } catch (error) {
    throw new Error("恢复联网后状态：" + await phone.locator("#settings-status").textContent() + " " + failures.join(", "), { cause: error });
  }
  const [update] = store.changes(published.sequence, 100).cards;
  assert.equal(update.lastRating, 2);
  assert.equal(update.version, 2);
  assert.ok(update.nextDueAt > update.lastReviewedAt);

  // 记录页能看到刚才这次评分（评分档位 + 下次复习时间）
  // 注意：复习页里也有同名评分按钮（隐藏态），所以按记录列表内定位，避免 getByText 撞名。
  await phone.getByRole("button", { name: "记录" }).first().click();
  try {
    await phone.locator("#history .pill", { hasText: "记得" }).first().waitFor({ timeout: 8000 });
  } catch (error) {
    const dump = await phone.evaluate(() => ({
      history: document.getElementById("history")?.textContent,
      pending: document.getElementById("pending")?.textContent,
      badge: document.getElementById("sync-badge")?.textContent,
      status: document.getElementById("settings-status")?.textContent,
    }));
    throw new Error("记录页未出现评分：" + JSON.stringify(dump) + " " + failures.join(","), { cause: error });
  }

  // 桌面端基于旧版本评分 → 冲突提示 + 可撤下恢复
  await desktop.getByRole("button", { name: "显示答案" }).click();
  await desktop.getByRole("button", { name: "模糊", exact: true }).click();
  await desktop.getByRole("button", { name: "记录" }).first().click();
  await desktop.getByText("另一台设备已更新此卡", { exact: false }).waitFor();
  await desktop.getByRole("button", { name: "撤下待同步评分" }).click();
  await desktop.getByText("另一台设备已更新此卡", { exact: false }).waitFor({ state: "hidden" });
  await desktop.locator("#history .pill", { hasText: "记得" }).first().waitFor();
  assert.deepEqual(store.changes(published.sequence, 100).cards, [update]);
});

test("移动端空态：空卡组给出发布引导，今日零到期给出下次时间", { timeout: 30000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-empty-state";
  const server = createCardSyncServer(store, token);
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;

  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage();
  await page.goto(base);
  // 未连接 → 被引导到设置页
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  // 空卡组：给出"还没有复习卡"与去桌面发布的下一步
  await page.getByText("还没有复习卡").waitFor({ timeout: 12000 });
  await page.getByRole("button", { name: "立即同步" }).waitFor();

  // 发布一张但让它"未到期"（nextDueAt 很远）→ 今日零到期，显示下次时间
  store.publish({ id: "future", question: "未来才到期的卡", answer: "答案", sourceId: "practice:future" });
  // 直接评到未来（rating 3 = 很熟悉，FSRS 排到数天后）
  const [card] = store.changes(0, 10).cards;
  store.applyReview({ operationId: "seed-future", cardId: card.id, baseVersion: card.version, rating: 3, occurredAt: Date.now() });
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "立即同步" }).click();
  await page.getByRole("button", { name: "今日" }).click();
  await page.getByText("今天没有到期卡").waitFor({ timeout: 12000 });
  assert.match(await page.locator("#empty-desc").textContent(), /下一张/, "应告知下次到期时间");
});

test("移动端同步失败：状态可见且不影响继续复习", { timeout: 60000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-sync-failure";
  const server = createCardSyncServer(store, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const base = "http://127.0.0.1:" + port;
  store.publish({ id: "keep", question: "断网也能复习的卡", answer: "答案在这里", sourceId: "practice:keep" });
  t.after(async () => { await browser.close(); });

  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage();
  await page.goto(base);
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  const start = page.getByRole("button", { name: "开始复习" });
  await start.waitFor({ timeout: 12000 });

  // 服务端挂掉 + 断网：同步失败，但已下载的卡仍能刷
  await new Promise((resolve) => server.close(resolve));
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "立即同步" }).click();
  await page.getByText("离线", { exact: false }).first().waitFor({ timeout: 10000 });

  await page.getByRole("button", { name: "今日" }).click();
  await start.click();
  await page.getByRole("button", { name: "显示答案" }).click();
  await page.getByText("答案在这里").waitFor();
  await page.getByRole("button", { name: "记得", exact: true }).click();
  // 断网也能完成本轮，评分落本机待补传
  await page.getByText("本轮完成").waitFor();
  assert.equal(await page.locator("#summary-pending").textContent(), "1");
  store.close();
});

test("移动端短面试：三题作答、中途退出后重开续接、漏答可去复习", { timeout: 60000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const store = new CardSyncStore(":memory:");
  const token = "test-fixture-secret-for-short-interview";
  const server = createCardSyncServer(store, token);
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  store.publish({
    id: "si1", question: "Promise.all 失败语义？", answer: "答对标准：fail-fast、其余任务不取消、allSettled。",
    sourceId: "practice:si1 · 牛客 TOP101", keyPoints: ["fail-fast", "其余任务不取消", "allSettled"],
  });
  store.publish({
    id: "si2", question: "事件循环 tick 顺序？", answer: "答对标准：同步先、微任务全清、每轮一个宏任务。",
    sourceId: "practice:si2 · 力扣", keyPoints: ["同步先", "微任务全清", "每轮一个宏任务"],
  });
  store.publish({
    id: "si3", question: "强弱缓存响应头？", answer: "答对标准：Cache-Control、ETag、304。",
    sourceId: "practice:si3 · 掘金", keyPoints: ["Cache-Control", "ETag", "304"],
  });

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  await ctx.addInitScript(() => { delete AbortSignal.timeout; });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("button", { name: "开始复习" }).waitFor({ timeout: 12000 });

  // 开一轮短面试
  await page.getByRole("button", { name: /开始短面试/ }).click();
  await page.getByText("第 1/3 题").waitFor({ timeout: 10000 });

  // 第一题只答一半 → 应有遗漏 + 复习建议
  await page.locator("#si-answer").fill("fail-fast，其他任务不会取消");
  await page.getByRole("button", { name: "提交本题" }).click();
  await page.getByText("只答了一半", { exact: false }).waitFor({ timeout: 10000 });
  await page.getByText("下一步复习").waitFor();
  const points = await page.locator("#si-points").textContent();
  assert.match(points, /allSettled/, "应指出遗漏的判据");
  assert.match(points, /未答到/, "逐条判据要有结论");
  // 结果要能对照用户原话
  const yourAnswer = await page.locator("#si-your-answer").textContent();
  assert.match(yourAnswer, /fail-fast/, "结果页要展示用户原话");
  // 没通过才有「加入定点复测」入口；点击后落一条请求（桌面下次回流消费）
  await page.getByRole("button", { name: "加入定点复测" }).click();
  await page.getByRole("button", { name: "已加入定点复测" }).waitFor({ timeout: 10000 });
  const reqCount = store.connection.prepare("SELECT COUNT(*) AS n FROM si_retest_requests").get().n;
  assert.equal(Number(reqCount), 1, "加入定点复测应落一条请求");

  // 中途退出 → 刷新（模拟强杀）→ 会话仍在
  await page.getByRole("button", { name: "退出" }).click();
  const sessionId = await page.evaluate(() => localStorage.getItem("mashiro-si-session"));
  assert.ok(sessionId, "退出后应保留会话 id 以便续接");
  await page.reload();
  await page.waitForTimeout(1500);
  const resumed = await page.evaluate(() => localStorage.getItem("mashiro-si-session"));
  assert.equal(resumed, sessionId, "重开后仍指向同一会话");

  // 从今日进入短面试应回到原会话（按钮改为「继续短面试」，已答 1 题，进度停在 2/3）
  await page.getByRole("button", { name: /继续短面试/ }).click();
  await page.getByText("第 2/3 题").waitFor({ timeout: 15000 });
});

test("短面试续接：恢复请求未返回时点击继续，只恢复原会话不新建", { timeout: 60000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { page, sessionId } = await openInterviewWithOneAnswer(t, browser, "inflight");

  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let hits = 0;
  const resumePath = `/api/short-interview/${sessionId}`;
  await page.route("**/api/short-interview/*", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === "GET" && pathname === resumePath) {
      hits += 1;
      startedResolve?.();
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    await route.continue();
  });

  await page.reload();
  await started; // 启动恢复请求已发出但还没返回，此时点「继续」
  await page.getByRole("button", { name: /继续短面试/ }).click();
  await page.getByText("第 2/3 题").waitFor({ timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("mashiro-si-session")), sessionId, "会话 ID 必须仍是原会话");
  assert.equal(hits, 1, "在途恢复应复用同一请求，不能重复发");
});

test("短面试续接：恢复 503 后保留会话并可重试", { timeout: 60000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { page, sessionId } = await openInterviewWithOneAnswer(t, browser, "503");

  let hits = 0;
  const resumePath = `/api/short-interview/${sessionId}`;
  await page.route("**/api/short-interview/*", async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (req.method() === "GET" && pathname === resumePath) {
      hits += 1;
      if (hits === 1) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: "TEMP_UNAVAILABLE" }) });
        return;
      }
    }
    await route.continue();
  });

  await page.reload();
  await page.getByText(/恢复暂不可用/).waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("mashiro-si-session")), sessionId, "503 不得清掉本地会话 ID");

  await page.locator("#si-retry-resume").click();
  await page.getByText("第 2/3 题").waitFor({ timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("mashiro-si-session")), sessionId, "重试后仍是原会话，不能新建到 1/3");
  assert.equal(await page.locator("#si-progress").textContent(), "第 2/3 题");
  assert.ok(hits >= 2, "重试应重新发起恢复请求");
});

/** 建一个短面试测试服务：publish 给定卡，连接后停在今日页 */
async function bootInterview(t, browser, tag, cards) {
  const store = new CardSyncStore(":memory:");
  const token = `test-fixture-${tag}-0123456789abcdef`;
  const server = createCardSyncServer(store, token);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  for (const card of cards) store.publish(card);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  await ctx.addInitScript(() => { delete AbortSignal.timeout; });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("button", { name: "开始复习" }).waitFor({ timeout: 12000 });
  return { page, store, base };
}

test("短面试只有一题：答漏后先展示末题判据与复测入口，再进总结", { timeout: 60000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const { page, store } = await bootInterview(t, browser, "si-one-card", [{
    id: "solo", question: "Promise.all 失败语义？", answer: "答对标准：fail-fast、其余任务不取消、allSettled。",
    sourceId: "practice:solo · 牛客 TOP101", keyPoints: ["fail-fast", "其余任务不取消", "allSettled"],
  }]);
  t.after(() => browser.close());

  await page.getByRole("button", { name: /开始短面试/ }).click();
  await page.getByText("第 1/1 题").waitFor({ timeout: 10000 });
  await page.locator("#si-answer").fill("fail-fast，其他没答到");
  await page.getByRole("button", { name: "提交本题" }).click();
  await page.getByText("只答了一半", { exact: false }).waitFor({ timeout: 10000 });

  // 关键回归：只有一题时不能直接跳总结
  assert.equal(await page.locator("#si-summary").isVisible(), false, "末题答完应先看结果，不能直接进总结");
  assert.match(await page.locator("#si-points").textContent(), /allSettled/, "末题也要展示逐条判据");
  await page.getByRole("button", { name: "加入定点复测" }).waitFor({ timeout: 5000 });
  assert.equal(store.connection.prepare("SELECT COUNT(*) AS n FROM si_retest_requests").get().n, 0, "入口展示不等于已提交");

  // 点「查看本轮结果」才进总结，分母跟随实际题数
  await page.getByRole("button", { name: "查看本轮结果" }).click();
  await page.locator("#si-summary").waitFor({ state: "visible" });
  const summary = await page.locator("#si-summary").textContent();
  assert.match(summary, /\/1 通过/, "一题会话的分母必须是 1");
  assert.match(await page.locator("#si-progress").textContent(), /已完成 1 题/);
});

test("短面试三题：末题也先展示判据与复测入口，点查看结果才进总结", { timeout: 90000 }, async (t) => {
  if (!existsSync(chromium.executablePath())) return t.skip("没有安装 Playwright Chromium");
  const browser = await chromium.launch();
  const { page } = await bootInterview(t, browser, "si-three-cards", [
    {
      id: "si1", question: "Promise.all 失败语义？", answer: "答对标准：fail-fast、其余任务不取消、allSettled。",
      sourceId: "practice:si1 · 牛客 TOP101", keyPoints: ["fail-fast", "其余任务不取消", "allSettled"],
    },
    {
      id: "si2", question: "事件循环 tick 顺序？", answer: "答对标准：同步先、微任务全清、每轮一个宏任务。",
      sourceId: "practice:si2 · 力扣", keyPoints: ["同步先", "微任务全清", "每轮一个宏任务"],
    },
    {
      id: "si3", question: "强弱缓存响应头？", answer: "答对标准：Cache-Control、ETag、304。",
      sourceId: "practice:si3 · 掘金", keyPoints: ["Cache-Control", "ETag", "304"],
    },
  ]);
  t.after(() => browser.close());

  await page.getByRole("button", { name: /开始短面试/ }).click();
  const answers = ["fail-fast，其他没答到", "同步先，其他没答到", "Cache-Control，其他没答到"];
  for (let i = 0; i < answers.length; i += 1) {
    await page.getByText(`第 ${i + 1}/3 题`).waitFor({ timeout: 10000 });
    await page.locator("#si-answer").fill(answers[i]);
    await page.getByRole("button", { name: "提交本题" }).click();
    await page.getByText("只答了一半", { exact: false }).waitFor({ timeout: 10000 });
    if (i < answers.length - 1) {
      await page.getByRole("button", { name: "下一题" }).click();
    }
  }

  // 第 3 题答完：仍停在结果页
  assert.equal(await page.locator("#si-summary").isVisible(), false, "末题答完应先看结果，不能直接进总结");
  assert.match(await page.locator("#si-points").textContent(), /304/, "末题也要展示逐条判据");
  await page.getByRole("button", { name: "加入定点复测" }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator("#si-next").isVisible(), false, "末题不再有下一题");
  assert.equal(await page.locator("#si-finish").isVisible(), true, "末题应给「查看本轮结果」");

  await page.getByRole("button", { name: "查看本轮结果" }).click();
  await page.locator("#si-summary").waitFor({ state: "visible" });
  const summary = await page.locator("#si-summary").textContent();
  assert.match(summary, /\/3 通过/);
  assert.match(await page.locator("#si-progress").textContent(), /已完成 3 题/);
});
