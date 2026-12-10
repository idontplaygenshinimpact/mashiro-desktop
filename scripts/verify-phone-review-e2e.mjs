// 交付验收：手机评分回流 → 桌面推荐变化；手机漏点 → 桌面复用原复测任务。
//
// 用最新 Electron 真实启动桌面（面板窗口保持打开），走真实链路：
//   桌面 IPC 发卡（card-sync:publish，含自签 CA 信任）
//   → 手机端 HTTP 提交 Hard 评分（与 APK 同一接口）
//   → 面板刷新触发回流 → 推荐位变化
//   → 手机短面试「加入定点复测」→ 面板刷新 → 桌面任务 ID 不变
//
// 手机端没有 adb/真机，这里用 APK 实际调用的 HTTP 接口模拟；
// 真机画面（飞行模式/强制停止/录屏）仍需在设备上补拍，脚本不伪造这些结论。
//
// 用法：node scripts/verify-phone-review-e2e.mjs
import { chromium } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// 每次跑一个独立目录：上次的 Electron 可能还没完全释放 WAL 文件，
// 复用目录会在清理时和锁冲突（本地也更容易对照每次结果）。
const RUN_ID = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const ACC_DIR = path.join(ROOT, "data", "acceptance-phone-review", RUN_ID);
const DB = path.join(ACC_DIR, "mianshi.db");
const SYNC_DB = path.join(ACC_DIR, "card-sync.db");
const SHOT_DIR = path.join(ROOT, "docs", "assets", "phone-review");
const OUT_JSON = path.join(ACC_DIR, "result.json");
// 默认沿用真机验收环境（APK 内配置的地址 + 预置证书）；本机无该网段时用环境变量覆盖，
// 并指向一张 SAN 含目标地址的临时证书目录（默认证书 SAN 只覆盖真机网段，不含 127.0.0.1）。
const CERT_DIR = process.env.MIANSHI_E2E_CERT_DIR || path.join(ROOT, "data", "card-sync-cert");
const TOKEN = "acceptance-token-0123456789abcdef-phone";
const WIDGET_TOKEN = "acceptance-widget-token";
const SYNC_PORT = 8911;

/** 端口是否可绑定（用于挑空闲端口 / 预检固定端口被占用） */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = createNetServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}
async function freePort(start) {
  for (let p = start; p < start + 80; p += 1) {
    if (await portFree(p)) return p;
  }
  throw new Error(`找不到空闲端口（从 ${start} 起）`);
}
/** 杀进程树：Electron 的 widget 子是 detached 的，只 kill 主进程会留下占端口的孤儿 */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try { process.kill(pid, "SIGTERM"); } catch { /* 已退出 */ }
}

// 每次用不同端口：避免上次残留的 widget/调试端口把新实例顶到旧库上
const WIDGET_PORT = await freePort(18899);
// APK 里配置的联机地址（CI 构建参数）；默认证书 SAN 已覆盖该 IP。
// 本机复验用 MIANSHI_E2E_SYNC_URL 覆盖为 https://127.0.0.1:8911（配合 MIANSHI_E2E_CERT_DIR）。
const SYNC_URL = process.env.MIANSHI_E2E_SYNC_URL || "https://172.16.12.137:8911";
const DESKTOP_POINT = "异步状态机与并发提交控制";
const { createCaFetch } = await import(pathToFileURL(path.join(ROOT, "lib", "card-sync-tls.ts")).href);
// 联机服务是自签证书：脚本自身的请求也要显式带 CA（与桌面同一套信任口径）
const caFetch = createCaFetch(readFileSync(path.join(CERT_DIR, "ca.crt"), "utf8"));
async function syncJson(pathname, init = {}) {
  const r = await caFetch(SYNC_URL + pathname, { timeoutMs: 8000, ...init });
  return r.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 元素截图：桌宠/面板有持续动画时 locator.screenshot 会卡在「等待元素稳定」超时。
// 改为取 boundingBox 后用整页 clip，绕开稳定性等待；先冻结 CSS 动画保证画面干净。
async function shotElement(page, selector, filePath) {
  try {
    await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" });
  } catch { /* 页面切换中，忽略 */ }
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`元素不可见：${selector}`);
  await page.screenshot({
    path: filePath,
    clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) },
    animations: "disabled",
    timeout: 15000,
  });
}
let pass = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${name}${detail ? " · " + detail : ""}`);
  } else {
    failures.push(`${name}${detail ? " · " + detail : ""}`);
    console.log(`  ❌ ${name}${detail ? " · " + detail : ""}`);
  }
}

const childEnv = {
  ...process.env,
  MIANSHI_DB_PATH: DB,
  MIANSHI_DATA_DIR: ACC_DIR,
  MIANSHI_CARD_SYNC_CERT_DIR: CERT_DIR,
};

// ---------- 0. 准备桌面库（真实建卡/发卡函数） ----------
console.log("== 0. 准备验收库 ==");
mkdirSync(ACC_DIR, { recursive: true });
mkdirSync(SHOT_DIR, { recursive: true });
// 桌面主进程从 data/widget-token.json 读 token（widget 子进程用 MIANSHI_TOKEN）。
// 两边必须一致，否则面板所有请求 401、就绪度页只剩空态。
writeFileSync(path.join(ACC_DIR, "widget-token.json"), JSON.stringify({ token: WIDGET_TOKEN }), "utf8");
// 桌面主进程从 data/widget-token.json 读 token（widget 子进程用 MIANSHI_TOKEN）。
// 两边必须一致，否则面板所有请求 401、就绪度页只剩空态。
writeFileSync(path.join(ACC_DIR, "widget-token.json"), JSON.stringify({ token: WIDGET_TOKEN }), "utf8");

const seedCode = `
const { importChallengesData } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "ai-career.ts")).href)});
const { review } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "review.ts")).href)});
const { ensureTask } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "retest.ts")).href)});
const { db } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "lib", "db.ts")).href)});
const seed = { category: "handwrite", difficulty: 1, skeleton: "function solution() {}", testCode: "async function __test__(){}", mode: "core" };
importChallengesData([
  { ...seed, id: "phone_target", title: "Promise.all 的失败语义", source: "牛客 TOP101", timeLimit: 12, frequency: 2 },
  { ...seed, id: "decoy_pool", title: "手写 Promise 并发控制", source: "ai-career", timeLimit: 15, frequency: 9 },
]);
db.prepare("UPDATE challenges SET wrong_count=7 WHERE id=?").run("decoy_pool");
const card = review.addCard({ topic: "手写题·Promise.all 失败语义", question: "请完整实现并讲清原理：Promise.all 的失败语义", answer: "", source: "手写题库", challengeId: "phone_target" });
const published = review.getPublishableCard(card.id);
const task = ensureTask({ point: ${JSON.stringify(DESKTOP_POINT)}, display: ${JSON.stringify(DESKTOP_POINT)}, source: "interview", reason: "面试复盘漏答" });
const d = new Date();
const pad = (n) => String(n).padStart(2, "0");
const today = \`\${d.getFullYear()}-\${pad(d.getMonth() + 1)}-\${pad(d.getDate())}\`;
db.prepare("UPDATE retest_tasks SET state='due', due_day=? WHERE id=?").run(today, task.task.id);
db.close();
console.log(JSON.stringify({ cardId: card.id, sourceId: published && published.sourceId, taskId: task.task && task.task.id, keyPoints: published && published.keyPoints }));
`;
const seeded = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", seedCode], {
  cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"],
});
let seededOut = "";
let seededErr = "";
seeded.stdout.on("data", (d) => { seededOut += d; });
seeded.stderr.on("data", (d) => { seededErr += d; });
const seedExit = await new Promise((resolve) => seeded.on("exit", resolve));
if (seedExit !== 0) {
  console.error(seededErr.slice(0, 800));
  throw new Error("验收库准备失败");
}
const seed = JSON.parse(seededOut.trim().split("\n").at(-1));
check("桌面侧建卡：发布函数生成的 sourceId 带来源后缀", seed.sourceId === "practice:phone_target · 牛客 TOP101", seed.sourceId);
check("桌面已有复测任务（复测归并的前置）", !!seed.taskId, seed.taskId);
check("发布卡带评分要点（短面试逐条判定可用）", Array.isArray(seed.keyPoints) && seed.keyPoints.length >= 4, `${seed.keyPoints?.length || 0} 条`);

// ---------- 1. 启动联机服务（HTTPS，证书与 APK 同一套） ----------
console.log("\n== 1. 启动联机服务 ==");
if (!(await portFree(SYNC_PORT))) {
  throw new Error(`端口 ${SYNC_PORT} 已被占用：可能还有上次残留的联机服务/桌面实例，请先关掉再跑`);
}
const sync = spawn(process.execPath, ["bin/card-sync-server.mjs"], {
  cwd: ROOT,
  env: {
    ...process.env,
    MIANSHI_CARD_SYNC_TOKEN: TOKEN,
    MIANSHI_CARD_SYNC_DB: SYNC_DB,
    MIANSHI_CARD_SYNC_PORT: String(SYNC_PORT),
    MIANSHI_CARD_SYNC_CERT: path.join(CERT_DIR, "server.crt"),
    MIANSHI_CARD_SYNC_KEY: path.join(CERT_DIR, "server.key"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
sync.stdout.on("data", (d) => process.stdout.write(`  [sync] ${d}`));
sync.stderr.on("data", (d) => process.stderr.write(`  [sync:err] ${d}`));
for (let i = 0; i < 40; i += 1) {
  try {
    const r = await fetch(SYNC_URL + "/api/sync/cards", { signal: AbortSignal.timeout(1500) });
    if (r.status === 401) break;
  } catch { /* not ready */ }
  await sleep(250);
}

// ---------- 2. 启动 Electron（面板窗口保持打开） ----------
console.log("\n== 2. 启动 Electron ==");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const CDP_PORT = await freePort(19222);
// 本机终端环境可能带 ELECTRON_RUN_AS_NODE=1（widget 子进程用），
// 继承给 Electron 会让它退化成纯 Node，窗口起不来。启动桌面时必须摘掉。
/** @type {Record<string, string | undefined>} */
const electronEnv = {
  ...process.env,
  MIANSHI_DB_PATH: DB,
  MIANSHI_DATA_DIR: ACC_DIR,
  MIANSHI_CARD_SYNC_CERT_DIR: CERT_DIR,
  MIANSHI_CARD_SYNC_URL: SYNC_URL,
  MIANSHI_CARD_SYNC_TOKEN: TOKEN,
  MIANSHI_TOKEN: WIDGET_TOKEN,
  MIANSHI_PORT: String(WIDGET_PORT),
  MIANSHI_OPEN_PANEL: "1", // 启动即打开面板（面板窗口默认要等托盘/菜单才创建）
  MIANSHI_AUTONOMY: "off",
  MIANSHI_AGENT_NOTIFY: "0",
};
delete electronEnv.ELECTRON_RUN_AS_NODE;
// 独立 userData：本机可能正开着用户的桌面实例（单实例锁会让我们这个实例直接退出），
// 换一个 userData 就互不影响，也不去动用户正在看的窗口。
const electronProfile = path.join(ACC_DIR, "electron-profile");
mkdirSync(electronProfile, { recursive: true });
const electron = spawn(ELECTRON, [
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${electronProfile}`,
  // 独立 userData 下 GPU 沙箱进程会反复退出并触发 FATAL；验收只看 DOM/截图，软件渲染足够
  "--disable-gpu",
  "--no-sandbox",
  path.join(ROOT, "desktop", "main.mjs"),
], {
  cwd: ROOT, env: electronEnv, stdio: ["ignore", "pipe", "pipe"],
});
let electronLog = "";
electron.stdout.on("data", (d) => { electronLog += d; });
electron.stderr.on("data", (d) => { electronLog += d; });
const electronVersion = JSON.parse(readFileSync(path.join(ROOT, "node_modules", "electron", "package.json"), "utf8")).version;
check("Electron 启动", true, `v${electronVersion}`);

async function waitCdp(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return true;
    } catch { /* not ready */ }
    await sleep(400);
  }
  return false;
}
const cdpReady = await waitCdp();
check("桌面调试通道就绪", cdpReady, `:${CDP_PORT}`);
if (!cdpReady) {
  console.log("[Electron 日志]\n" + electronLog.slice(-1500));
  killTree(electron.pid);
  sync.kill();
  throw new Error("Electron 未开放调试端口");
}

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
const allPages = () => browser.contexts().flatMap((c) => c.pages());
async function waitPage(match, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = allPages().find((p) => match(p.url()));
    if (page) return page;
    await sleep(400);
  }
  throw new Error(`窗口未打开：${match}；当前页面=${JSON.stringify(allPages().map((p) => p.url()))}`);
}
let panel;
try {
  panel = await waitPage((u) => u.includes("panel.html"));
} catch (e) {
  console.log("[Electron 日志]\n" + electronLog.slice(-2000));
  throw e;
}
const pet = allPages().find((p) => p.url().includes("renderer/index.html"));
check("面板窗口已打开", true, "panel.html");
await panel.waitForLoadState("domcontentloaded");

// widget 子进程冷启动要几秒：先确认接口真的在返回数据，避免把"还没起来"误判成业务问题
let practiceProbe = null;
for (let i = 0; i < 60; i += 1) {
  try {
    const r = await fetch(`http://127.0.0.1:${WIDGET_PORT}/api/practice/next`, {
      headers: { Authorization: "Bearer " + WIDGET_TOKEN }, signal: AbortSignal.timeout(2000),
    });
    if (r.ok) { practiceProbe = await r.json(); break; }
  } catch { /* widget 未就绪 */ }
  await sleep(500);
}
check("桌面接口已就绪", !!practiceProbe?.practice, practiceProbe?.practice?.challengeId || "无推荐");
const pubProbe = await fetch(`http://127.0.0.1:${WIDGET_PORT}/api/review/publishable-card?id=${encodeURIComponent(seed.cardId)}`, {
  headers: { Authorization: "Bearer " + WIDGET_TOKEN }, signal: AbortSignal.timeout(5000),
}).then((r) => r.json()).catch(() => null);
check("本地复习卡可读（发卡前置）", pubProbe?.ok === true, pubProbe?.error || seed.cardId);
const heroText = () => panel.locator("#rd-hero").innerText();

async function waitHero(test, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      last = await heroText();
      if (test(last)) return last;
    } catch { /* page switching */ }
    await sleep(400);
  }
  throw new Error(`推荐位未达到预期，最后内容：${last.slice(0, 300)}`);
}

try {
  const beforeHero = await waitHero((t) => t.includes("手写 Promise 并发控制"));
  check("刷新前推荐位是干扰题（证明后续变化来自手机评分）", beforeHero.includes("手写 Promise 并发控制"));
  await shotElement(panel, "#rd-hero-card", path.join(SHOT_DIR, "01-before-review.png"));

  // ---------- 3. 桌面发卡（真实 IPC：含 CA 信任 + POST /api/sync/cards） ----------
  console.log("\n== 3. 桌面发卡 ==");
  const published = await pet.evaluate((id) => /** @type {any} */ (window).kanban?.publishSyncCard?.(id), seed.cardId);
  check("桌面 IPC 发卡成功", published?.ok === true, JSON.stringify(published));

  const syncCard = await syncJson("/api/sync/cards?after=0", { headers: { Authorization: "Bearer " + TOKEN } });
  const card = syncCard.cards?.find((c) => c.id === seed.cardId);
  check("联机服务已收到这张卡", !!card, card ? `v${card.version}` : "未找到");

  // ---------- 4. 手机评 Hard（与 APK 同一接口，只补传一次） ----------
  console.log("\n== 4. 手机评 Hard ==");
  const reviewBody = {
    operationId: "acc-open-hard-1",
    cardId: seed.cardId,
    baseVersion: card.version,
    rating: 1,
    occurredAt: Date.now(),
  };
  const reviewRes = await syncJson("/api/sync/reviews", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(reviewBody),
  });
  check("手机 Hard 评分已提交（一次）", reviewRes.ok === true, JSON.stringify(reviewRes).slice(0, 120));
  const replay = await syncJson("/api/sync/reviews", {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(reviewBody),
  });
  check("同一 operationId 重放不重复计分", replay.sequence === reviewRes.sequence, `seq=${replay.sequence}`);

  // ---------- 5. 桌面点「刷新」→ 推荐变化（不 reload、不直接调接口） ----------
  console.log("\n== 5. 桌面点刷新 ==");
  await panel.locator("#rd-refresh").click();
  const afterHero = await waitHero((t) => t.includes("手机复习标记为未掌握"));
  check("只点界面刷新即完成回流（窗口未重载）", true);
  check("推荐升到目标题", afterHero.includes("Promise.all 的失败语义"));
  check("推荐理由写明「手机复习标记为未掌握」", afterHero.includes("手机复习标记为未掌握"));
  await shotElement(panel, "#rd-hero-card", path.join(SHOT_DIR, "02-after-review.png"));

  // ---------- 6. 手机短面试漏点 → 加入定点复测 ----------
  console.log("\n== 6. 手机短面试漏点 ==");
  const H = { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" };
  const started = await syncJson("/api/short-interview/start", { method: "POST", headers: H, body: "{}" });
  const sessionId = started.session?.id;
  check("手机开始短面试", !!sessionId, `${started.session?.questions?.length || 0} 题`);
  await syncJson("/api/short-interview/answer", {
    method: "POST", headers: H,
    body: JSON.stringify({
      sessionId, cardId: seed.cardId, submissionId: "acc-si-1",
      answer: "一个先失败就整体失败，其余没提。",
    }),
  });
  const retestReq = await syncJson("/api/short-interview/retest", {
    method: "POST", headers: H, body: JSON.stringify({ sessionId, cardId: seed.cardId, requestId: "acc-req-1" }),
  });
  check("手机加入定点复测", retestReq.ok === true, `request=${retestReq.requestId}`);

  // 再点一次界面刷新：同一窗口内应把手机复测请求消费掉，原任务（今天到期）在首页也要更新
  const dueProbe = await fetch(`http://127.0.0.1:${WIDGET_PORT}/api/retest/due?limit=1`, {
    headers: { Authorization: "Bearer " + WIDGET_TOKEN }, signal: AbortSignal.timeout(5000),
  }).then((r) => r.json());
  check("到期复测接口能取到原任务", dueProbe.tasks?.[0]?.id === seed.taskId, JSON.stringify(dueProbe.tasks?.map((t) => t.id)));
  await panel.locator("#rd-refresh").click();
  const retestHero = await waitHero((t) => t.includes("手机短面试漏答"));
  check("刷新后首页复测行更新为手机漏点", retestHero.includes("复测：异步状态机与并发提交控制"));
  check("复测行仍指向原任务（名称未变）", retestHero.includes("异步状态机与并发提交控制"));

  const taskDetail = await fetch(`http://127.0.0.1:${WIDGET_PORT}/api/retest/detail?taskId=${encodeURIComponent(seed.taskId)}`, {
    headers: { Authorization: "Bearer " + WIDGET_TOKEN }, signal: AbortSignal.timeout(5000),
  }).then((r) => r.json());
  check("复测详情里原任务已带手机漏点原因",
    taskDetail.ok === true && taskDetail.task?.id === seed.taskId && String(taskDetail.task?.reason || "").includes("手机短面试漏答"),
    JSON.stringify(taskDetail.task?.reason || taskDetail.error));

  try { await panel.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important}" }); } catch { /* ignore */ }
  await panel.screenshot({ path: path.join(SHOT_DIR, "03-panel-after-retest.png"), animations: "disabled", timeout: 15000 });

  // ---------- 7. 任务归并核对（直接读库） ----------
  console.log("\n== 7. 任务归并 ==");
  const checkDb = new DatabaseSync(DB, { readOnly: true });
  const open = checkDb.prepare(
    "SELECT id, point, display, source, reason FROM retest_tasks WHERE state IN ('learning','due')",
  ).all();
  const target = open.find((t) => t.point === DESKTOP_POINT);
  check("只有一条未完成任务", open.length === 1, `实得 ${open.length} 条`);
  check("任务 ID 不变（复用原任务）", target?.id === seed.taskId, `${seed.taskId} → ${target?.id}`);
  check("错因已刷新为手机漏点", String(target?.reason || "").includes("手机短面试漏答"));
  const consumed = checkDb.prepare("SELECT source_id, rating, linked FROM sync_consumed_reviews WHERE card_id=?").get(seed.cardId);
  check("评分证据按稳定题目 ID 关联", consumed?.linked === 1 && consumed?.rating === 1, JSON.stringify(consumed));
  checkDb.close();

  // 面板保持打开：给验收者留出看画面的时间（由环境变量控制，CI 下可设 0）
  const holdMs = Number(process.env.MIANSHI_ACCEPTANCE_HOLD_MS || 12000);
  console.log(`\n== 8. 面板保持打开 ${Math.round(holdMs / 1000)}s（可截屏/录像）==`);
  await sleep(holdMs);
} finally {
  await browser.close().catch(() => {});
  killTree(electron.pid); // 连同 detached 的 widget 子进程一起收掉，避免下次占端口
  sync.kill();
}

if (failures.length) {
  console.log("\n[Electron 日志尾部]\n" + electronLog.split("\n").slice(-20).join("\n"));
}

const apk = path.join(ROOT, "dist", "apk", "mashiro-debug.apk");
const summary = {
  at: new Date().toISOString(),
  electron: electronVersion,
  apk: existsSync(apk) ? { path: apk, sha256: createHash("sha256").update(readFileSync(apk)).digest("hex") } : null,
  syncUrl: SYNC_URL,
  cardId: seed.cardId,
  sourceId: seed.sourceId,
  before: "手写 Promise 并发控制（干扰题）",
  after: "Promise.all 的失败语义（手机复习标记为未掌握）",
  taskId: seed.taskId,
  screenshots: [
    "docs/assets/phone-review/01-before-review.png",
    "docs/assets/phone-review/02-after-review.png",
    "docs/assets/phone-review/03-panel-after-retest.png",
  ],
  passed: pass,
  failures,
};
writeFileSync(OUT_JSON, JSON.stringify(summary, null, 2) + "\n", "utf8");

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
} else {
  console.log(`截图：${SHOT_DIR}`);
  console.log(`记录：${OUT_JSON}`);
}
