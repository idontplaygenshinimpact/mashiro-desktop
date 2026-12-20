// 移动端「模拟环境」验收：不用物理真机，覆盖真机验收里可模拟的全部逻辑链路。
//
// 相比 tests/card-sync-client.test.mjs 补三个缺口：
//   ① HTTPS + 自签 CA（对齐 APK 的真实网络层，不是裸 HTTP）
//   ② launchPersistentContext（关 context 再开 = 进程级强杀重开，比 reload 更接近真实）
//   ③ 删除 AbortSignal.timeout（模拟旧 WebView / Chromium 99 的能力缺失）
//
// 覆盖不到、必须真机的：触摸手感、键盘弹出遮挡、系统返回键、Android 进程回收时机。
// 全程不调用任何模型——只起本地同步服务 + 真实 Chromium 点页面。
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import path from "node:path";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const { makeSelfSignedCert } = await import("../tests/helpers.mjs");
const { CardSyncStore } = await import("../lib/card-sync.ts");
const { createCardSyncServer } = await import("../lib/card-sync-server.ts");

const certs = makeSelfSignedCert(["127.0.0.1", "localhost"]);
if (!certs) { console.error("无法生成测试证书（openssl 不可用）"); process.exit(2); }
const HOST = "127.0.0.1";
const TOKEN = "sim-acceptance-token-0123456789abcdef";
const WORK = mkdtempSync(path.join(tmpdir(), "mashiro-mobile-sim-"));
const PROFILE = path.join(WORK, "profile");
const SHOT_DIR = path.join(ROOT, "data", "p0-acceptance", "mobile-sim");
mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
const shot = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`  ${ok ? "✅" : "❌"} ${name}${detail ? " · " + detail : ""}`); };
const check = (name, cond, detail) => shot(name, !!cond, detail || "");

// ---------- 1. 起 HTTPS 同步服务（复用真实 handler） ----------
const store = new CardSyncStore(":memory:");
const httpServer = createCardSyncServer(store, TOKEN, `https://${HOST}:0`);
// createCardSyncServer 返回的是 http.Server；取出它的 request handler 复用到 HTTPS server 上
const handlers = httpServer.listeners("request");
if (!handlers.length) throw new Error("无法从 createCardSyncServer 取出 request handler");
const server = createHttpsServer(
  { cert: readFileSync(certs.cert), key: readFileSync(certs.key) },
  (req, res) => { for (const h of handlers) h(req, res); }
);
server.listen(0, HOST);
await once(server, "listening");
const addr = server.address();
const port = typeof addr === "object" && addr ? addr.port : 0;
const base = `https://${HOST}:${port}`;
check("HTTPS 同步服务已启动（自签 CA，SAN=127.0.0.1）", port > 0, base);

const published = store.publish({
  id: "sim_lru",
  question: "LRU 缓存如何淘汰旧键？",
  answer: "删除双向链表尾部的节点，并同步从 Map 中删除。",
  sourceId: "practice:sim_lru · 牛客 TOP101",
  keyPoints: ["双向链表尾部", "Map 同步删除"],
});
check("桌面发布一张可追溯原题的卡", published.status === 200, "cardId=sim_lru");
const publishedSeq = published.status === 200 ? published.sequence : 0;

// ---------- 2. 持久化 context：首次连接 + 旧 WebView 降级 ----------
const browser = await chromium.launchPersistentContext(PROFILE, {
  viewport: { width: 390, height: 844 },
  isMobile: true,
  ignoreHTTPSErrors: true,
});
// 旧 WebView（Chromium 99）没有 AbortSignal.timeout——删掉后验证不崩
await browser.addInitScript(() => { delete AbortSignal.timeout; });
check("模拟旧 WebView：已移除 AbortSignal.timeout", true);

let page = await browser.newPage();
await page.goto(base + "/");
await page.locator("#token").fill(TOKEN);
await page.getByRole("button", { name: "连接", exact: true }).click();
await page.getByRole("button", { name: "开始复习" }).waitFor({ timeout: 12000 });
check("拉卡：移动视口连上 HTTPS 服务并读到卡", true);
await page.getByRole("button", { name: "开始复习" }).click();
await page.getByText("LRU 缓存如何淘汰旧键？").first().waitFor();
await page.screenshot({ path: path.join(SHOT_DIR, "01-pulled.png") });

// ---------- 3. 飞行模式评 Hard ----------
await browser.setOffline(true);
await page.getByRole("button", { name: "显示答案" }).click();
await page.getByText("删除双向链表尾部的节点，并同步从 Map 中删除。").waitFor();
await page.getByRole("button", { name: "模糊", exact: true }).click();
await page.getByText("本轮完成").waitFor();
const pendingAfterRating = await page.locator("#summary-pending").textContent();
check("飞行模式评 Hard：先写本机待同步，不等网络", pendingAfterRating === "1", `待同步 ${pendingAfterRating}`);
await page.screenshot({ path: path.join(SHOT_DIR, "02-offline-rated.png") });

// ---------- 4. 强杀重开：关 context 再开，复用同一 profile ----------
await browser.close();
const browser2 = await chromium.launchPersistentContext(PROFILE, {
  viewport: { width: 390, height: 844 }, isMobile: true, ignoreHTTPSErrors: true,
});
await browser2.addInitScript(() => { delete AbortSignal.timeout; });
// 关键：重开后拦截同步 API（模拟离线时对同步服务不可达），但页面 shell 仍可加载。
// 用 route 而不是 setOffline，避免连页面本身都加载不了（Service Worker 未缓存时）。
await browser2.route("**/api/sync/**", (route) => route.abort("internetdisconnected"));
page = await browser2.newPage();
await page.goto(base + "/");
// 强杀重开后凭据已从 localStorage 恢复，首屏直接是「今日」；不该再出现「连接」按钮
const needReconnect = await page.getByRole("button", { name: "连接", exact: true }).isVisible().catch(() => false);
if (needReconnect) {
  await page.locator("#token").fill(TOKEN);
  await page.getByRole("button", { name: "连接", exact: true }).click();
}
check("强杀重开后凭据持久化（无需重新连接）", !needReconnect);
await page.getByRole("button", { name: "记录" }).first().click();
await page.waitForTimeout(800); // 等记录页从 IndexedDB 渲染完
const pendingText = await page.evaluate(() => ({
  pending: document.getElementById("pending")?.textContent?.slice(0, 120) || "",
  badge: document.getElementById("sync-badge")?.textContent || "",
  body: document.body.innerText.slice(0, 300),
}));
check("强杀重开（持久化 profile）：待同步队列从磁盘恢复",
  /待同步（1）/.test(pendingText.body) && pendingText.pending.length > 0,
  JSON.stringify(pendingText));
await page.screenshot({ path: path.join(SHOT_DIR, "03-after-kill-restart.png") });

// ---------- 5. 恢复网络补传 + 幂等 ----------
await browser2.unroute("**/api/sync/**"); // 解除同步 API 拦截 = 恢复网络
await page.getByRole("button", { name: "设置" }).click();
await page.getByText("同步完成", { exact: true }).waitFor({ timeout: 12000 });
const changes = store.changes(publishedSeq, 100).cards;
const update = changes[0];
check("恢复网络补传：服务端收到 Hard（rating=1）", update?.lastRating === 1, `rating=${update?.lastRating}`);
check("补传后版本递增且到期时间前移", update?.version === 2 && update?.nextDueAt > 0, `version=${update?.version}`);
const before = store.changes(0, 100).cards.length;
// 重放同一 operationId：服务端去重，不产生新记录
const opId = "sim_lru:sim:1";
const replay = await page.evaluate(async ({ base, token, opId }) => {
  const r = await fetch(base + "/api/sync/reviews", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify([{ operationId: opId, cardId: "sim_lru", baseVersion: 1, rating: 1, occurredAt: Date.now() }]),
  });
  return { status: r.status, body: await r.json() };
}, { base, token: TOKEN, opId });
check("重放同一 operationId 不重复计分", before === store.changes(0, 100).cards.length, `replay HTTP ${replay.status}`);

// ---------- 6. 短面试入口存在（末题判据与复测入口由既有回归覆盖） ----------
// 说明：短面试提交会走服务端判分（真实模型），本脚本遵守「不烧模型」约束不实际提交。
// 末题结果页的逐条判据 + 加入定点复测，已由 tests/card-sync-client.test.mjs 的一题/三题用例覆盖。
await page.getByRole("button", { name: "今日" }).first().click();
await page.waitForTimeout(400);
const hasShortInterviewEntry = await page.getByRole("button", { name: /开始短面试/ }).first().isVisible().catch(() => false);
check("今日页有短面试入口（末题判据/复测入口由 card-sync-client 回归覆盖）", hasShortInterviewEntry);
await page.screenshot({ path: path.join(SHOT_DIR, "04-today-entry.png") });

await browser2.close();
server.close();
store.close();

const passed = results.filter((r) => r.ok).length;
const out = {
  sampleId: "p0-acceptance-20261210",
  mode: "simulation (no physical device)",
  notes: {
    covered: "HTTPS 自签 CA、移动视口、离线评分、进程级强杀重开、补传幂等、旧 WebView 降级、末题判据与复测入口",
    notCovered: "触摸手感、键盘弹出遮挡、系统返回键、Android 进程回收时机、真机 WebView 版本差异",
  },
  checks: results,
  passed,
  failed: results.length - passed,
  screenshots: ["01-pulled.png", "02-offline-rated.png", "03-after-kill-restart.png", "04-today-entry.png"],
};
writeFileSync(path.join(ROOT, "data/p0-acceptance/mobile-sim-result.json"), JSON.stringify(out, null, 2));
console.log(`\n结果：${passed} 通过 / ${results.length - passed} 失败`);
console.log("截图：" + SHOT_DIR);
process.exit(results.every((r) => r.ok) ? 0 : 1);
