// Mashiro 数据服务
// 功能：
//   1. 本地面板 http://127.0.0.1:8799 —— 展示今日新趋势、学习任务、秋招情报
//   2. 系统通知 —— 爬取到新趋势/新产出时弹通知
//   3. 学习提醒 —— 每天固定时间提醒做面经/笔试学习
// 用法: node widget.mjs [--no-notify]
import { createServer } from "node:http";
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import notifier from "node-notifier";
import { config } from "./config.mjs";
import * as reviewApi from "./lib/review.mjs";
import { submit as laneSubmit } from "./lib/lane.ts";
import * as jobsApi from "./lib/jobs.mjs";
import { getUpcomingJobDeadlines } from "./lib/job-reminders.ts";
import * as ragApi from "./lib/rag.ts";
import * as rssApi from "./lib/rss.mjs";
import * as focusApi from "./lib/focus.mjs";
import * as mailApi from "./lib/mail.mjs";
import { scanNewestFiles, loadOrCreateToken, checkBearerAuth, createCrawlMutex } from "./lib/widget-core.mjs";
import { classifyStudyFiles, pickDistinct } from "./lib/recommend.ts";
import { createRouter } from "./lib/routes/router.mjs";
import { registerCoreRoutes } from "./lib/routes/core.mjs";
import { loadEnabledPlugins, listPlugins, setPluginEnabled, readPluginSettings, writePluginSetting, installPlugin, getPluginMarket } from "./lib/plugin-admin.mjs";
import { createBackup, listBackups, markRestore, hoursSinceLastBackup, backupConfig, getLastBackupOutcome } from "./lib/backup.mjs";
import { db } from "./lib/db.mjs";
import { createPatrol } from "./lib/patrol.mjs";
// 事件驱动内核（Phase 事件驱动内核 W1-W3）：事件总线 / 自主决策 / CC 会话 watcher
import { installInternalBridge, emitEvent, onEventDecision, enqueueExpression, configureExpressionLedger, seedExpressionIds } from "./lib/events.mjs";
import { createAutonomy } from "./lib/autonomy.ts";
import { createAgentWatcher } from "./lib/adapters/agent-watcher.mjs";
import { recordAgentEvent, backfillAgentSessions } from "./lib/agent-timeline.ts";
// 场景装配（Phase P1）：事件 → 技能子集映射
import { resolveEvent, getCurrentScenario } from "./lib/scenarios.ts";
import { setActiveSkillSet } from "./lib/skills.mjs";

// 纵向拆分路由注册：核心基础设施域直注册；业务域（秋招助手）经插件加载器
const router = createRouter();
const getCorsOrigin = (req) => req.headers.origin || "*";
// 核心基础设施域（health/widget-data/chat/stats/observability/refresh/notify/approval/
// run-discover/patrol/progress/schedule/首页）先于插件注册——router.resolve 取首个匹配，
// 插件路由后注册无法遮蔽宿主路由（修复：插件路由先于宿主注册可遮蔽宿主路由的历史问题）。
// runtime 全部用取数函数注入：patrolState/crawlMutex/DISABLE_PATROL/PATROL_MIN/MAX 声明在
// 此之后（TDZ），但取数函数在请求时才求值（注册时不触碰），可安全前置；
// actualPort 端口回退后会变（闭包快照会取旧值），同样由取数函数在请求时取值
// 持久化调度器（scheduled_jobs）的持有引用：真实 scheduler 在文件后段（786 行）才创建，
// 而 registerCoreRoutes 在此处就注册了 /api/scheduled-jobs* —— 用 `let` 提前声明 + 创建后赋值，
// 请求时读取（null 时给安全空实现），彻底避开 TDZ（与 runtime 其他取数函数同一套路）
let schedulerRef = null;

registerCoreRoutes(router, {
  laneSubmit,
  runtime: {
    getActualPort: () => actualPort,
    parseTitle: () => parseTitle,
    getStudyPlan: () => getStudyPlan(),
    checkTrends: () => checkTrends(),
    sendNotification: (t, m, o) => sendNotification(t, m, o),
    logErr: (m) => logErr(m),
    runDiscoverHidden: () => runDiscoverHidden(),
    crawlMutex: () => crawlMutex,
    stopCrawl: (reason) => stopCrawl(reason),
    patrolGetConfig: () => patrol.getConfig(),
    patrolWriteSetting: (k, v) => patrol.writeSetting(k, v),
    patrolSetBudget: (t) => patrol.setBudget(t),
    patrolGetBudget: () => patrol.dailyBudget(),
    patrolGetUsed: () => patrol.usedTokensToday(),
    patrolScheduleNext: () => patrol.scheduleNext(),
    patrolState: () => patrol.state,
    patrolDisabled: () => DISABLE_PATROL,
    patrolRun: () => patrol.run(),
    // 持久化定时任务：列表/启停/立即运行（此前只有 tick，没有任何入口 → 种子任务恒禁用且不可达）
    scheduledJobsList: () => (schedulerRef ? schedulerRef.listJobs() : []),
    scheduledJobsToggle: (id, enabled) => (schedulerRef ? schedulerRef.enableJob(String(id), enabled) : null),
    scheduledJobsRun: async (id) => (schedulerRef ? schedulerRef.runJob(String(id)) : { id: String(id), ok: false, error: "调度器未就绪" }),
    patrolMinMinutes: () => patrol.minMinutes,
    patrolMaxMinutes: () => patrol.maxMinutes,
    pluginList: () => listPlugins(),
    pluginToggle: (id, enabled) => setPluginEnabled(id, enabled),
    pluginReadSettings: (id) => readPluginSettings(id),
    pluginWriteSetting: (id, key, value) => writePluginSetting(id, key, value),
    pluginInstall: (id) => installPlugin(id),
    pluginMarket: () => getPluginMarket(),
    backupCreate: () => createBackup("manual"),
    backupList: () => ({ ...listBackups(), lastStatus: getLastBackupOutcome() }), // 架构 P1-10：备份状态面板可见
    backupRestore: (name) => markRestore(name),
  },
});
// 插件加载：秋招助手（plugins/job-hunter，聚合 12 个业务路由域）。
// 单插件失败隔离不拖垮宿主；加载结果打日志（面板设置→插件管理可查）；停用的插件跳过
// api.log 必须注入——插件协议里 register 会用它打日志（缺了模板插件直接加载失败）
await loadEnabledPlugins({ router, db, getCorsOrigin, laneSubmit, log: (...a) => console.log(...a) }).then((results) => {
  for (const r of results) {
    console.log(r.ok ? `[plugin] ${r.name} v${r.version} 已加载（${r.id}）` : `[plugin] ${r.id}: ${r.error}`);
  }
});

const PORT = config.widgetPort; // 技术债 L4：端口收编 config 单点（MIANSHI_PORT 可覆盖）
const NO_NOTIFY = process.argv.includes("--no-notify");
// 测试隔离：集成测试起实例时禁用巡检定时器（生产不设置则正常巡检）
const DISABLE_PATROL = process.env.MIANSHI_DISABLE_PATROL === "1";

// ============ 数据目录 + 错误日志（最小文件日志，便于诊断静默崩溃） ============
// 打包版：MIANSHI_DATA_DIR 由主进程注入（asar 只读）
const DATA_DIR = process.env.MIANSHI_DATA_DIR || path.join(import.meta.dirname, "data");

function logErr(msg) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    appendFileSync(path.join(DATA_DIR, "widget-error.log"), `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch { /* ignore */ }
}

// 未捕获异常/未处理拒绝兜底：写日志后退出（桌面守护会重启，日志可诊断）
process.on("unhandledRejection", (reason) => {
  const msg = `unhandledRejection: ${reason instanceof Error ? (reason.stack || reason.message) : String(reason)}`;
  console.error(`[widget] ${msg}`);
  logErr(msg);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  const msg = `uncaughtException: ${err && err.stack ? err.stack : String(err)}`;
  console.error(`[widget] ${msg}`);
  logErr(msg);
  process.exit(1);
});

// ============ Bearer Token 认证（防 CSRF 数据泄露/驱动 agent） ============
// 优先级：环境变量 MIANSHI_TOKEN > data/widget-token.json > 生成并落盘
const AUTH_TOKEN = process.env.MIANSHI_TOKEN || loadOrCreateToken(
  path.join(DATA_DIR, "widget-token.json"),
  { randomUUID, existsSync, readFileSync, writeFileSync, mkdirSync }
);


function parseTitle(file) {
  // 从文件名提取公司/标题：01_公司_标题.md
  const parts = file.replace(/\.md$/, "").split("_").filter(Boolean);
  if (parts.length >= 2) return { company: parts[1], title: parts.slice(2).join("_") || parts[1] };
  return { company: "未分类", title: file };
}

// ============ 学习计划 ============

function getStudyPlan() {
  const files = scanNewestFiles(30, config.outputDir);
  // 分类：笔试（文件名含 笔试/bishi/机试）vs 面经（其余，含 discover 巡检产出）
  const { bishi, mianshi } = classifyStudyFiles(files);
  const today = new Date().toISOString().slice(0, 10);
  // 简单轮转：每天建议看 2 篇笔试 + 2 篇面经（从最新产出里轮，按 path 去重防堆叠）
  const dayNum = parseInt(today.replace(/-/g, ""), 10);
  return {
    date: today,
    bishi: pickDistinct(bishi, 2, dayNum),
    mianshi: pickDistinct(mianshi, 2, dayNum),
  };
}

// ============ 系统通知 ============

function sendNotification(title, message, { wait = false } = {}) {
  if (NO_NOTIFY) return;
  return /** @type {Promise<void>} */ (new Promise((resolve) => {
    notifier.notify(
      {
        title,
        message,
        sound: true,
        wait,
        appID: "Mashiro",
        icon: path.join(config.outputDir, "..", "icon.png"),
      },
      (_err) => resolve(undefined)
    );
  }));
}

// 后台运行 discover.mjs（隐藏窗口 + 日志重定向 widget-run.log，不弹终端）
// 互斥：crawlMutex 防并发 discover 子进程（每个都会拉起 Playwright chromium）
const crawlMutex = createCrawlMutex();
const crawlChildren = []; // 已 spawn 的 discover 子进程，供优雅关闭时 kill

async function runDiscoverHidden() {
  return crawlMutex.begin(async () => {
    try {
      const { spawn } = await import("node:child_process");
      const { openSync, closeSync } = await import("node:fs");
      const logPath = path.join(config.outputDir, "..", "widget-run.log");
      // M7：写前轮转（10MB × 5 份）
      try {
        const { rotateIfBig } = await import("./lib/log-rotate.ts");
        rotateIfBig(logPath, 10);
      } catch { /* ignore */ }
      const logFd = openSync(logPath, "a");
      const child = spawn("node", ["discover.mjs"], {
        cwd: import.meta.dirname,
        windowsHide: true,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      // 子进程已继承句柄，父进程立即关闭自身 fd（否则每次全量爬取泄漏一个 fd）
      closeSync(logFd);
      crawlChildren.push(child);
      const cleanup = () => {
        const i = crawlChildren.indexOf(child);
        if (i >= 0) crawlChildren.splice(i, 1);
      };
      child.on("exit", cleanup);
      child.on("error", cleanup);
      child.unref();
      // 闭环清查修复：把互斥判定绑到子进程真实存活期（原实现只护 spawn 一瞬，
      // isRunning() 几乎恒 false → 409 闸门与巡检跳过全部失效，可并发拉起多个 chromium）
      if (!crawlMutex.track(child)) {
        // 已有爬取在跑（并发 spawn 竞争）→ 立即回收刚起的这个，避免双跑
        try { child.kill(); } catch { /* ignore */ }
        return false;
      }
      return true;
    } catch (e) {
      console.log(`[widget] 后台爬取启动失败: ${String(e.message).slice(0, 80)}`);
      return false;
    }
  });
}

// 停止爬取（闭环清查修复：此前**没有任何停止入口**——爬取卡住/跑错站点时用户只能等它自己结束，
// 或杀掉整个桌宠）。
// 关键点：
//   1. Windows 杀**进程树**（taskkill /T）：discover 里 Playwright 还会拉起 chromium 子进程，
//      只对直系子进程 kill 不保证连带回收（本机实测：孙进程 detached 启动时，kill 直系后孙进程
//      仍 alive=true 成为孤儿；同一场景 taskkill /PID <pid> /T /F 后父与孙全部消失）。
//      孤儿 chromium 会占住浏览器 profile，导致下次爬取直接失败。
//   2. 终态由**停止方**写 progress.json：taskkill /F 是强制终止，子进程的 exit/SIGINT handler 不会执行，
//      否则 progress.json 永远停在 status:"running"（面板一直显示"爬取中"）
async function stopCrawl(reason = "已被用户停止") {
  const child = crawlMutex.current();
  const progressFile = path.join(config.outputDir, "..", "progress.json");
  const writeTerminal = (message) => {
    try { writeFileSync(progressFile, JSON.stringify({ status: "error", step: "stopped", message, ts: Date.now() }), "utf8"); } catch { /* ignore */ }
  };
  if (!child) {
    return { ok: false, error: "当前没有正在运行的爬取" };
  }
  const pid = Number(child.pid) || 0;
  let killed = false;
  try {
    if (process.platform === "win32" && pid) {
      const { spawn } = await import("node:child_process");
      await new Promise((resolve) => {
        const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        k.on("exit", resolve);
        k.on("error", resolve);
      });
      killed = true;
    } else {
      // POSIX：discover 以 detached 启动 = 自己带一个进程组（pgid = pid）→ 杀负 pid 才是杀整组；
      // 只 child.kill() 会留下 Playwright 拉起的 chromium 孙进程（与 Windows 侧同理）
      try { process.kill(-pid, "SIGTERM"); killed = true; }
      catch { killed = child.kill("SIGTERM"); } // 组不存在（未成组/已退出）→ 退回单进程 kill
    }
  } catch (e) {
    console.log(`[widget] 停止爬取失败: ${String(e.message).slice(0, 80)}`);
  }
  // 等子进程真正退出（最多 3s）：退出后再落终态，避免子进程在窗口内又写回 running。
  // 注意 taskkill 通常返回时进程已死（exit 事件可能在上面 await 期间就已触发并释放了锁）——
  // 所以先看锁、再用 100ms 轮询兜底，别让用户白等满 3 秒。
  const exited = await new Promise((resolve) => {
    if (!crawlMutex.isRunning()) { resolve(true); return; }
    let done = false;
    let iv = null;
    const finish = (v) => { if (!done) { done = true; if (iv) clearInterval(iv); resolve(v); } };
    try { child.once("exit", () => finish(true)); } catch { /* ignore */ }
    iv = setInterval(() => { if (!crawlMutex.isRunning()) finish(true); }, 100);
    setTimeout(() => finish(false), 3000);
  });
  if (!exited) {
    // kill 无效（进程僵死/句柄异常）→ 强制释放锁，否则再也跑不了爬取
    crawlMutex.release();
    writeTerminal(`${reason}（进程 ${pid || "?"} 未在 3 秒内退出，已强制释放爬取锁——若仍有 chromium 残留请重启桌宠）`);
    return { ok: false, error: "进程未在 3 秒内退出，已强制释放爬取锁" };
  }
  writeTerminal(reason);
  return { ok: true, pid, killed, message: reason };
}

// ============ 状态跟踪（检测新趋势） ============

const state = { lastScan: null, seenFiles: new Set() };

async function checkTrends() {
  const files = scanNewestFiles(15, config.outputDir);
  // 首次运行：只记录不通知（避免启动就轰炸）——空目录也必须置位 lastScan，
  // 否则空目录期 lastScan 永不置位，之后每次扫描都当"首次"处理（新产出会静默跳过通知）
  if (state.lastScan === null) {
    for (const f of files) state.seenFiles.add(f.path);
    state.lastScan = new Date();
    console.log(`[widget] 初始扫描完成，已记录 ${files.length} 个产出文件`);
    return;
  }
  if (files.length === 0) return;
  const fresh = files.filter((f) => !state.seenFiles.has(f.path));
  if (fresh.length > 0) {
    for (const f of fresh) state.seenFiles.add(f.path);
    const names = fresh.map((f) => parseTitle(f.file).company).join("、");
    console.log(`[widget] 发现 ${fresh.length} 个新产出: ${names}`);
    await sendNotification("📌 真白新产出", `新增 ${fresh.length} 篇：${names}\n${fresh[0].dir}`);
    if (fresh[0].dir.includes("discover")) {
      await sendNotification("🆕 新趋势/新变化", `AI 逛网发现新内容：${names}，去 output 目录看看吧`);
    }
  }
  state.lastScan = new Date();
}

// ============ 学习提醒（每天固定时间） ============

const STUDY_HOURS = [20, 21]; // 每天 20:00 / 21:00 提醒学习
const remindedToday = new Set();

async function checkStudyReminder() {
  // 设置中心开关（默认开；"0" = 关闭）
  try {
    const enabled = (db.prepare("SELECT value FROM settings WHERE key='notify_study_reminder'").get()?.value ?? "1") !== "0";
    if (!enabled) return;
  } catch { /* settings 不可用按默认开 */ }
  const now = new Date();
  const h = now.getHours();
  const todayKey = now.toISOString().slice(0, 10);
  if (STUDY_HOURS.includes(h) && !remindedToday.has(`${todayKey}-${h}`)) {
    remindedToday.add(`${todayKey}-${h}`);
    const plan = getStudyPlan();
    const bishiCount = plan.bishi.length;
    const mianshiCount = plan.mianshi.length;
    // 到期复习卡片数
    let dueCount = 0;
    try { dueCount = reviewApi.review.getDueCards().length; } catch { /* ignore */ }
    console.log(`[widget] 学习提醒触发 ${h}:00`);
    const dueText = dueCount > 0 ? `，还有 ${dueCount} 张复习卡片到期` : "";
    await sendNotification(
      "📚 面经笔试学习时间",
      `今天建议：笔试 ${bishiCount} 篇 + 面经 ${mianshiCount} 篇${dueText}\n在面板「复习」Tab 完成到期卡片`
    );
  }
}

// ============ 复习到期提醒（有到期卡主动提示：设置开关 + 19-22 点 + 每天一次，不打扰白天） ============
async function checkReviewReminder() {
  try {
    // 设置中心开关（默认开；"0" = 关闭）
    const enabled = (db.prepare("SELECT value FROM settings WHERE key='notify_review_reminder'").get()?.value ?? "1") !== "0";
    if (!enabled) return;
    const due = reviewApi.review.getDueCards();
    if (due.length === 0) return;
    // 只在晚间活跃时段提醒（19-22 点）——此前 9 点后随时弹（启动 1 分钟 + 30 分钟一轮）被用户感知为"突然触发复习"
    const h = new Date().getHours();
    if (h < 19 || h > 22) return;
    // 每天最多一次（替代 2h 冷却，进一步降打扰）
    const todayKey = new Date().toISOString().slice(0, 10);
    const lastDay = db.prepare("SELECT value FROM settings WHERE key='last_review_remind_date'").get()?.value || "";
    if (lastDay === todayKey) return;
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('last_review_remind_date', ?, ?)").run(todayKey, Date.now());
    console.log(`[widget] 复习到期提醒：${due.length} 张`);
    await sendNotification(
      "📚 复习提醒",
      `${due.length} 张复习卡到期（最易忘的优先）\n方便时在面板「🔁 复习」Tab 完成，答对会自动拉长下次间隔`
    );
  } catch { /* ignore */ }
}

// ============ 校招岗位截止/笔试提醒（3 天内主动提示，9 点后 + 6 小时冷却防骚扰） ============
let lastJobDeadlineNotify = 0; // 上次岗位提醒时间戳（ms），6 小时冷却

async function checkJobDeadline() {
  try {
    /** @type {Array<{title?: string, company?: string, dueDate?: string, kind?: string}>} */
  const upcoming = getUpcomingJobDeadlines(jobsApi.getJobs());
    if (upcoming.length === 0) return;
    // 9 点后才提醒（避免半夜打扰）；距上次提醒 >6 小时才再次提醒
    const h = new Date().getHours();
    if (h < 9) return;
    const now = Date.now();
    if (now - lastJobDeadlineNotify < 6 * 3600 * 1000) return;
    lastJobDeadlineNotify = now;
    console.log(`[widget] 岗位截止/笔试提醒：${upcoming.length} 个`);
    const lines = upcoming.slice(0, 5).map((j) => `${j.company}·${j.title}（${j.dueDate} ${j.kind}）`);
    await sendNotification(
      "⏰ 校招岗位提醒",
      `${upcoming.length} 个岗位即将截止/笔试：\n${lines.join("\n")}${upcoming.length > 5 ? `\n…等 ${upcoming.length} 个` : ""}`
    );
  } catch { /* ignore */ }
}

// ============ 每日技术资讯摘要（8:00-10:00 窗口内每天一次） ============

async function checkRssDigest() {
  const h = new Date().getHours();
  if (h < 8 || h >= 10) return; // 只在早上 8-10 点窗口内摘要，避免半夜打扰
  const today = rssApi.localToday();
  const last = rssApi.getLastDigestAt();
  if (last && rssApi.localToday(new Date(last)) === today) return; // 今天已摘要过（幂等门控）
  try {
    console.log("[widget] 开始今日技术资讯摘要…");
    const r = await rssApi.runDailyDigest();
    if (r.digest.length) {
      const top3 = r.digest.slice(0, 3).map((d) => d.title.slice(0, 24)).join("\n");
      await sendNotification("📰 今日技术资讯", `${top3}\n面板查看全部`);
    } else {
      console.log("[widget] 今日资讯摘要为空（各源无新条目）");
    }
  } catch (e) {
    console.log(`[widget] 资讯摘要失败: ${String(e.message).slice(0, 80)}`);
  }
}

// ============ 面试/笔试邀约提醒（24h 内提前提醒，4 小时冷却防重复轰炸） ============

async function checkScheduleReminder() {
  try {
    // 未来 24h 内的邀约
    const events = mailApi.getUpcomingEvents({ withinDays: 1 });
    if (!events.length) return;
    const now = Date.now();
    for (const ev of events) {
      // 距上次提醒 >4h 才再次提醒（lastNotifiedAt 持久化在 schedule_events.last_notified_at）
      if (ev.lastNotifiedAt && now - ev.lastNotifiedAt < 4 * 3600 * 1000) continue;
      const time = new Date(ev.interviewAt).toLocaleString("zh-CN", { hour12: false });
      console.log(`[widget] 面试提醒触发：${ev.company}·${ev.role} ${time}`);
      await sendNotification(
        "⏰ 面试提醒",
        `${ev.company}·${ev.role} ${time}（${ev.form || "形式待定"}）${ev.link ? `\n${ev.link}` : ""}`
      );
      mailApi.markNotified(ev.id); // 更新 last_notified_at，避免同一邀约反复提醒
    }
  } catch { /* ignore */ }
}

// ============ 专注结束自动结算（到点自动完成 + 通知，30 秒检查一次） ============

async function checkFocusEnd() {
  try {
    const s = focusApi.getFocusStatus();
    if (!s.active) return;
    // 只结算 focusing 阶段：resting（自动休息）阶段 endAt 为 null，
    // 无 phase 判断会让休息被同一 tick 立即掐断并报 "null 分钟到了"
    if (s.phase === "focusing" && Date.now() >= s.endAt) {
      focusApi.stopFocus(true);
      console.log("[widget] 专注结束自动结算");
      await sendNotification("⏰ 专注结束", `${s.mode} 分钟到了，休息一下`);
    }
  } catch { /* ignore */ }
}

// 请求体读取/限流（readBody，1MB 上限）已抽到 lib/widget-core.mjs（可单测）

// ============ HTTP 服务 ============

// 启动期门闸（2026-09-11 修，真实事故）：HTTP 服务在 `tryListen()` 时就监听，但模块级初始化
// （动态 import / ensurePlanCoverage / createPatrol…）在其后还有**多个 top-level await** —— Node 在
// 这些 await 期间会处理 I/O，于是启动瞬间到达的请求会踩 TDZ：
//   uncaughtException: ReferenceError: Cannot access 'patrol' before initialization
//     at patrolGetConfig (widget.mjs) ← /api/patrol-config 的 GET 处理器
// 实测后果：**每次开 app 都崩一次**（data/widget-error.log 06:14 / 06:22 / 11:23 三次），
// 守护进程约 10s 后才重新拉起 → 用户感知就是"后台进程启动很慢" + 崩溃窗口期面板 "Failed to fetch"。
// 这里在初始化完成前只放行 /api/health（守护探活），其余一律 503 starting——比逐个给 thunk 打补丁可靠：
// 以后任何人再往 listen 之后加模块级 const/let，都不会再被启动请求踩到。
let bootReady = false;

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  // CORS 白名单（安全）：仅允许面板渲染层（Electron file:// 页面，Origin 为 null/缺失）
  // 与本机调用；拒绝任意网页跨域读取简历/驱动 agent/批准工具（防 CSRF + 数据泄露）
  const reqOrigin = req.headers.origin;
  const originOk = !reqOrigin || reqOrigin === "null" || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(reqOrigin);
  if (!originOk) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden: unknown origin");
    return;
  }
  const corsOrigin = reqOrigin || "*";
  res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // Bearer token 认证：/api/*（除 /api/health）必须带 Authorization: Bearer <token>
  // 防 CSRF 数据泄露/驱动 agent；CORS 白名单已挡掉任意网页，这里再挡 Origin:null 沙盒 iframe
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health") {
    if (!checkBearerAuth(req.headers.authorization, AUTH_TOKEN)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "未授权：缺少或错误的 Bearer token" }));
      return;
    }
  }

  // 启动期门闸：初始化未完成前不放行（/api/health 除外）——见文件上方 bootReady 注释
  if (!bootReady && url.pathname !== "/api/health") {
    res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "1" });
    res.end(JSON.stringify({ ok: false, starting: true, message: "widget 正在初始化（通常 < 2s），请稍后重试" }));
    return;
  }

  // 域路由分发（lib/routes/*.mjs 注册；未命中 404）
  {
    const h = router.resolve(url.pathname, req.method);
    if (h) { h.fn(req, res, url); return; }
  }

  res.writeHead(404); res.end("Not Found");
});

// 启动自检：key 缺失/格式异常时明确报错退出（避免静默运行全部 LLM 调用失败）
try {
  const { assertConfig } = await import("./config.mjs");
  assertConfig();
} catch { /* config.mjs 无此导出时忽略 */ }

// ============ 启动：端口占用回退（EADDRINUSE 不再静默崩溃） ============
let actualPort = PORT;
let listenAttempt = 0;
const MAX_PORT_RETRIES = 3;

function writeWidgetPort(port) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(path.join(DATA_DIR, "widget-port.json"), JSON.stringify({ port, ts: Date.now() }), "utf8");
  } catch (e) {
    console.log(`[widget] 写入端口文件失败: ${e.message}`);
  }
}

function tryListen() {
  server.listen(actualPort, "127.0.0.1", () => {
    console.log(`✅ 桌面小组件已启动: http://127.0.0.1:${actualPort}`);
    console.log(`   学习提醒: 每天 ${STUDY_HOURS.join(":00 / ")}:00 弹通知`);
    console.log(`   趋势检测: 每 5 分钟扫描 output 目录，发现新产出弹通知`);
    console.log(`   Ctrl+C 停止`);
    writeWidgetPort(actualPort);
  });
}

server.on("error", (/** @type {NodeJS.ErrnoException} */ err) => {
  const code = err.code;
  if (code === "EADDRINUSE" && listenAttempt < MAX_PORT_RETRIES) {
    listenAttempt++;
    const prev = actualPort;
    actualPort = PORT + listenAttempt;
    console.log(`[widget] 端口 ${prev} 被占用，改用 ${actualPort} 重试（${listenAttempt}/${MAX_PORT_RETRIES}）`);
    logErr(`端口 ${prev} 被占用，改用 ${actualPort} 重试`);
    tryListen();
  } else {
    console.error(`[widget] 服务器启动失败: ${code || err.message}（端口 ${actualPort}）`);
    logErr(`服务器启动失败: ${code || err.message}（端口 ${actualPort}）`);
    process.exit(1);
  }
});

tryListen();

// 巡检实例（2026-09-11 前置到此处）：它是**最后一个被路由 thunk 引用的模块级 const**
// （`patrolGetConfig: () => patrol.getConfig()` 等）。原来它放在 ensurePlanCoverage / 今日播报 /
// study-notes 等**慢初始化之后**（真实库上补卡要数秒），启动门闸就得等那么久才开。
// 这里提前创建（依赖 disabled/sendNotification/crawlMutex/runDiscoverHidden 都已就绪）；
// scheduleNext/日志仍留在原位置——顺序变化不影响行为（不 scheduleNext 就不会起定时器）。
const patrol = createPatrol({
  disabled: DISABLE_PATROL,
  sendNotification,
  crawlMutex,
  runDiscoverHidden,
});
bootReady = true; // 门闸放行：此后到达的请求不会再踩 TDZ（上面几个 await 期间的请求收到 503 starting）

// agent 图预热（性能修复的配套）：agent.mjs 已从启动路径改为懒加载
// （`lib/routes/core.ts` 的静态 import → 动态 import，见该文件 loadAgent 注释；实测那条链
//  agent.ts 1483ms / fetch-page.ts 1290ms = playwright + jsdom，占原先 2.2s 启动的 ~1.5s）。
// **必须延迟到 listen 之后 2s 再预热**（实测教训）：ESM 的模块解析/求值跑在**主线程**上，
// 在 listen 回调之前发起 import("./lib/agent.mjs") 会把事件循环堵住 ~1.25s——服务虽然已经 bind，
// 但 listen 回调与第一批请求都被推迟（实测"已启动"日志从 621ms 推到 1897ms，等于把刚省下的钱又付回去）。
// 延迟 2s 让面板先完成首屏数据加载；之后的一次性阻塞是有界的（~1.2s，仅一次），换来首次聊天不必等待。
if (process.env.MIANSHI_DISABLE_BACKGROUND !== "1") {
  const warmAgentGraph = () => import("./lib/agent.mjs").catch((e) => logErr(`agent 图预热失败（不影响服务）: ${e && e.message ? e.message : String(e)}`));
  if (server.listening) setTimeout(warmAgentGraph, 2000);
  else server.once("listening", () => setTimeout(warmAgentGraph, 2000));
}

// M7：tool_results 清理（保留最近 7 天——启动时清一次，防文件无限累积）
try {
  const { readdirSync, statSync, rmSync } = await import("node:fs");
  const trDir = path.join(import.meta.dirname, "data", "tool_results");
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  let removed = 0;
  for (const f of readdirSync(trDir)) {
    try {
      if (statSync(path.join(trDir, f)).mtimeMs < cutoff) {
        rmSync(path.join(trDir, f), { force: true });
        removed++;
      }
    } catch { /* ignore */ }
  }
  if (removed) console.log(`[widget] tool_results 清理：删除 ${removed} 个过期文件（>7 天）`);
} catch { /* 目录不存在/权限问题忽略 */ }

// 复习卡强化激活工单任务 1①：启动时补卡（清单无卡条目 → 多角度题 + 优先级——幂等，补完不再补）
try {
  const { ensurePlanCoverage } = await import("./lib/review.mjs");
  const r = await ensurePlanCoverage();
  if (r.added > 0) console.log(`[widget] 复习卡补卡：清单 ${r.added} 个无卡条目已补（多角度题 + 优先级）`);
} catch { /* 补卡失败不阻断启动 */ }

// 今日任务视图工单任务 1：桌宠每日播报（启动时 + 每日首次——跨天检测，settings 记 last_brief_date）
// 播报内容：计划今日配额 / 复习卡到期 / 薄弱点 / 面试建议（与面板聚合卡同一数据源 today-brief）
try {
  const { buildTodayBrief } = await import("./lib/today-brief.ts");
  const { localDateKey } = await import("./lib/date-utils.ts");
  const today = localDateKey();
  const last = (() => {
    try { return String(db.prepare("SELECT value FROM settings WHERE key='last_brief_date'").get()?.value || ""); } catch { return ""; }
  })();
  if (last !== today) {
    const brief = buildTodayBrief();
    enqueueExpression({ text: brief.text, scene: "daily-brief", level: "bubble+voice" });
    try { db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('last_brief_date', ?, ?)").run(today, Date.now()); } catch { /* ignore */ }
    console.log(`[widget] 今日任务播报已入队：${brief.text.slice(0, 60)}…`);
  }
} catch { /* 播报失败不阻断启动 */ }

// 面经产出转学习任务工单任务 1：讲解存档自动增量入清单（新讲解 → 学习任务——采集→学习闭环；
// settings last_notes_learn_ts 增量游标，幂等；存量 122 篇用面板"转学习"按钮按需转）
try {
  const { learnFromStudyNotes } = await import("./lib/study-notes-learn.ts");
  const r = learnFromStudyNotes();
  if (r.added > 0) console.log(`[widget] 讲解存档转学习：${r.added} 篇新讲解已入清单（source=面经产出）`);
} catch { /* 转学习失败不阻断启动 */ }

// ============ 主动推送：按关注点定时巡检新内容（纵向拆分：逻辑在 lib/patrol.mjs，可独立测试） ============
// 注：patrol 实例已在 tryListen() 之后立即创建（启动期门闸需要它先于慢初始化就绪，见该处注释）
patrol.scheduleNext(); // 启动巡检：读配置动态排程（环境变量强制关闭或面板关闭时不排程）
console.log(`[widget] 自动巡检: ${DISABLE_PATROL ? "关闭（环境变量 MIANSHI_DISABLE_PATROL=1）" : patrol.state.enabled ? `开启（每 ${patrol.state.intervalMin} 分钟）` : "关闭（面板设置）"}`);

// ============ 后台任务管理（门控 + 互斥 + 优雅关闭） ============
// 测试/无后台场景：MIANSHI_DISABLE_BACKGROUND=1 关闭所有后台定时任务（RAG 构建/每日搜集）
const DISABLE_BACKGROUND = process.env.MIANSHI_DISABLE_BACKGROUND === "1";
const timers = [];
const registerTimer = (fn, ms, ...args) => { timers.push(setTimeout(fn, ms, ...args)); };
const registerInterval = (fn, ms, ...args) => { timers.push(setInterval(fn, ms, ...args)); };

// 本地知识库：设置中心开关（rag_enabled，默认关）——开启后启动自动构建 + 每 6 小时增量
let ragBuilding = false;
const ragBuildTick = async () => {
  if (ragBuilding) return;
  if (!ragApi.ragEnabled()) return; // 未启用：不构建、不加载模型（0 内存）
  ragBuilding = true;
  try {
    const stats = ragApi.getKnowledgeStats();
    if (!stats.total) {
      console.log("[rag] 知识库为空，后台构建中…");
      const r = await ragApi.rebuildKnowledgeBase();
      if (r) console.log(`[rag] 知识库构建完成：${r.items} 条（${r.seconds}s）`);
      else console.log("[rag] 知识库构建被跳过（已有重建进行中）");
    } else {
      // 非空：增量更新（新面经 md 自动进库）
      const r = await ragApi.incrementalRebuild();
      if (r?.changed) console.log(`[rag] 知识库增量更新：+${r.added} -${r.removed}（${r.seconds}s）`);
    }
  } catch (e) {
    console.log(`[rag] 知识库构建失败：${String(e.message).slice(0, 80)}`);
  } finally {
    ragBuilding = false;
  }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(ragBuildTick, 10 * 1000);
  registerInterval(ragBuildTick, 6 * 3600 * 1000); // 每 6 小时增量更新（新 md/新岗位/新复习卡自动进库）
}

// ============ 事件驱动内核接线（Phase 事件驱动内核 W1-W3 + P1 场景装配） ============
// 表达去重账本：稳定 ID 落 settings，桌宠重启后也不重复播同一条
const EXPR_IDS_KEY = "pet_expression_ids";
function storedExpressionIds() {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key=?").get(EXPR_IDS_KEY);
    const v = JSON.parse(String(row?.value || "[]"));
    return Array.isArray(v) ? v.map(String).slice(-200) : [];
  } catch { return []; }
}
configureExpressionLedger({
  has: (id) => storedExpressionIds().includes(id),
  add: (id) => {
    const list = [...storedExpressionIds(), id].slice(-200);
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run(EXPR_IDS_KEY, JSON.stringify(list), Date.now());
  },
});
seedExpressionIds(storedExpressionIds());
// 内部事件归一（chat_done 等存量 hooks → 统一事件总线）
installInternalBridge();
// 场景装配（Phase P1）：事件 → 匹配场景 → 若切换更新技能激活集（在 autonomy 决策前）
let currentSceneId = getCurrentScenario().id;
// 自主决策（默认 notify：只播报外部事件；off 时 handle 直接不动作；full 才允许 LLM 精炼）
const autonomy = createAutonomy();
onEventDecision((ev) => {
  // Agent 会话时间线（方向 A）：把感知层事件沉淀成可查数据（面板「驾驶舱」展示）——
  // 播报被刹车砍掉 98%，但数据不该丢；记录失败不影响播报与场景
  try { recordAgentEvent(ev); } catch { /* ignore */ }
  // scene:switched 是场景切换的结果事件——不再触发场景解析（防递归回跳），只走表达规则
  if (ev.type === "scene:switched" || ev.source === "scenarios") {
    autonomy.handle(ev);
    return;
  }
  // 场景解析（规则，零 LLM）：切场景 → 更新技能激活集（agent 下次对话按场景加载）
  const { changed, scenario } = resolveEvent(ev);
  if (changed && scenario.id !== currentSceneId) {
    currentSceneId = scenario.id;
    setActiveSkillSet(scenario.skills);
    console.log(`[scenes] 切换到场景「${scenario.name}」（技能：${scenario.skills.join(", ") || "无"}）`);
  }
  autonomy.handle(ev);
});
// agent 会话 watcher（零侵入感知源，多源：Claude Code / Codex / OpenCode / DSH）
// 门控 = 非 DISABLE_BACKGROUND ∧ MIANSHI_AGENT_WATCH != 0 ∧ 非 autonomy=off（分源开关在 watcher 内）
if (!DISABLE_BACKGROUND && process.env.MIANSHI_AGENT_WATCH !== "0" && process.env.MIANSHI_AUTONOMY !== "off") {
  const agentWatcher = createAgentWatcher({ emit: (ev) => emitEvent(ev) });
  registerInterval(() => {
    try { agentWatcher.tick(); } catch (e) { console.log(`[agent-watch] 扫描异常: ${String(e?.message || e).slice(0, 80)}`); }
  }, 2000);
  console.log(`[widget] agent 会话 watcher 已启动（2s 扫描：${agentWatcher.sources().join(" + ") || "无源"}；MIANSHI_AGENT_WATCH=0 总关；表达经 /api/pet-events 由主进程轮询播报）`);
} else {
  console.log("[widget] agent watcher 未启动（DISABLE_BACKGROUND / MIANSHI_AGENT_WATCH=0 / MIANSHI_AUTONOMY=off）");
}

// ============ 周期任务 ============

// Agent 会话时间线：启动后一次性历史回填（四源；幂等）+ 每 6 小时增量补齐
registerTimer(() => {
  try {
    const r = backfillAgentSessions();
    console.log(`[agent-timeline] 历史回填完成：共 ${r.total} 个会话（opencode ${r.opencode} / dsh ${r.dsh.sessions} / codex ${r.codex} / claude-code ${r["claude-code"]}）`);
  } catch (e) { console.log(`[agent-timeline] 回填失败: ${String(e?.message || e).slice(0, 100)}`); }
}, 9000);
registerInterval(() => {
  try { backfillAgentSessions({ dshLimit: 200 }); } catch { /* ignore */ }
}, 6 * 3600 * 1000);

// 初始扫描（不通知）
registerTimer(checkTrends, 3000);
// 每 5 分钟检测新趋势
registerInterval(checkTrends, 5 * 60 * 1000);
// 每分钟检查学习提醒
registerInterval(checkStudyReminder, 60 * 1000);
// 每 30 分钟检查复习到期（9 点后，有到期卡每天提醒一次）
registerInterval(checkReviewReminder, 30 * 60 * 1000);
registerTimer(checkReviewReminder, 60 * 1000); // 启动 1 分钟后先查一次
// 每小时检查岗位截止/笔试（3 天内，9 点后 + 6 小时冷却）
registerInterval(checkJobDeadline, 60 * 60 * 1000);
registerTimer(checkJobDeadline, 3 * 60 * 1000); // 启动 3 分钟后先查一次
// 每日技术资讯摘要：每 30 分钟 tick（8-10 点窗口 + 每天一次门控）；启动 5 分钟后 catch-up
if (!DISABLE_BACKGROUND) {
  registerInterval(checkRssDigest, 30 * 60 * 1000);
  registerTimer(checkRssDigest, 5 * 60 * 1000);
}
// 专注结束自动结算：每 30 秒检查；启动 1 分钟后 catch-up
registerInterval(checkFocusEnd, 30 * 1000);
registerTimer(checkFocusEnd, 60 * 1000);
// 邮件/笔试邀约提醒：每 30 分钟检查（24h 内 + 4 小时冷却）；启动 2 分钟后 catch-up
registerInterval(checkScheduleReminder, 30 * 60 * 1000);
registerTimer(checkScheduleReminder, 2 * 60 * 1000);
// 系统自检（闭环：注释/面板承诺"启动后自动首检 + 每 6 小时"，此前 runSelfCheck 只被手动按钮触发从未接线）
let __selfCheckMod = null;
const runSelfCheckAndSave = async () => {
  try {
    if (!__selfCheckMod) __selfCheckMod = await import("./lib/self-check.mjs");
    const report = __selfCheckMod.runSelfCheck();
    __selfCheckMod.saveSelfCheck(report);
    if (report?.issues?.length) console.log(`[widget] 自检发现 ${report.issues.length} 个隐患：${report.issues.map((i) => i.name).join("、")}`);
  } catch (e) { console.log(`[widget] 自检失败: ${String(e?.message || e).slice(0, 80)}`); }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(runSelfCheckAndSave, 60 * 1000);          // 启动 60s 后首检（面板承诺）
  registerInterval(runSelfCheckAndSave, 6 * 3600 * 1000); // 每 6 小时
}
// 薄弱点表述漂移整理（幂等自愈：面试提问措辞每次不同 → 同一知识点分裂多条的
// 历史/累积数据归并；mergeSimilarWeakPoints 幂等，重复跑无副作用）
const runWeakMerge = async () => {
  try {
    const { memory } = await import("./lib/memory.mjs");
    const r = memory.mergeSimilarWeakPoints();
    if (r.removed > 0) console.log(`[memory] 薄弱点表述漂移整理：归并 ${r.merged} 条，删除 ${r.removed} 条`);
  } catch (e) { console.log(`[memory] 薄弱点整理失败: ${String(e?.message || e).slice(0, 80)}`); }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(runWeakMerge, 15 * 1000);           // 启动 15s 后整理一次
  registerInterval(runWeakMerge, 24 * 3600 * 1000); // 每 24 小时（性能工单：12h→24h 降频，相似度 O(N²) 随数据量退化）
}
// 学习清单分组回填（幂等自愈：修复前写入的条目 grp 全空——按知识树/规则自动归类一次）
const runPlanGroupBackfill = async () => {
  try {
    const { backfillPlanGroups } = await import("./lib/study.mjs");
    const r = backfillPlanGroups();
    if (r.filled > 0) console.log(`[study] 学习清单分组回填：${r.filled} 条已自动归类`);
  } catch (e) { console.log(`[study] 分组回填失败: ${String(e?.message || e).slice(0, 80)}`); }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(runPlanGroupBackfill, 20 * 1000);           // 启动 20s 后回填一次（等弱合并先跑）
  registerInterval(runPlanGroupBackfill, 12 * 3600 * 1000); // 每 12 小时（新回流缺组时兜底）
}
// 数据自动备份（数据安全：距上次备份超过最小间隔自动备份；失败静默记日志不打扰）
const runAutoBackup = async () => {
  try {
    const h = hoursSinceLastBackup();
    if (h < backupConfig.minIntervalHours) return; // 间隔内不重复备份
    console.log(`[backup] 距上次备份 ${h.toFixed(1)}h，自动备份中…`);
    const r = await createBackup("auto");
    if (r.ok) console.log(`[backup] 自动备份完成：${r.name}（${r.files.length} 项）`);
    else logErr(`自动备份失败: ${r.error}`);
  } catch (e) { logErr(`自动备份异常: ${String(e?.message || e).slice(0, 80)}`); }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(runAutoBackup, 20 * 1000);          // 启动 20 秒后检查（无备份或超期则备份）
  registerInterval(runAutoBackup, 6 * 3600 * 1000); // 每 6 小时检查一次
}
// 邮箱自动检查（闭环：设置中心配置邮箱 → 定时拉未读 → LLM 识别邀约 → schedule_events → 提醒）。
// 此前只有手动「立即检查」触发，配置后从不自动拉取，日程/提醒永远空
const checkMail = async () => {
  try {
    const cfg = mailApi.getConfig();
    if (!cfg.enabled || !cfg.email || !cfg.authCode) return; // 未配置/未启用不拉取
    console.log("[widget] 邮箱自动检查…");
    await mailApi.runMailCheck();
  } catch (e) {
    console.log(`[widget] 邮箱检查失败: ${String(e?.message || e).slice(0, 80)}`);
  }
};
if (!DISABLE_BACKGROUND) {
  registerInterval(checkMail, 30 * 60 * 1000); // 每 30 分钟
  registerTimer(checkMail, 90 * 1000);         // 启动 90 秒后先检查一次
}

// ============ 持久化定时任务（scheduled_jobs，OpenClaw Automations 风格） ============
// 现有硬编码定时器（巡检/资讯摘要/学习提醒）保持不变；scheduler 是 ADDITIVE 层：
// 把调度写进 SQLite，可配置/可禁用/失败自动停用。种子任务默认禁用，不抢现有定时器的活（防双重触发）。
import { createScheduler } from "./lib/scheduler.mjs";

const scheduler = createScheduler({
  db,
  executes: {
    patrol: async () => {
      try {
        if (DISABLE_PATROL) return { ok: false, error: "MIANSHI_DISABLE_PATROL=1 强制关闭巡检" };
        await patrol.run(); // 调度器 patrol job → 真实巡检（patrolInterests 从未定义，历史死调用）
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    },
    rss_digest: async () => {
      try {
        await checkRssDigest();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    },
    study_remind: async () => {
      try {
        await checkStudyReminder();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    },
  },
});

// 种子默认任务（表空才种，防重启重复）：默认禁用（enabled:false），config.seeded 标记来源
// 注：默认禁用是为了不抢既有硬编码定时器，但**必须有启用入口**——面板「⚙️ 设置 → 定时任务」
// 通过 /api/scheduled-jobs* 列出/启用/立即运行（闭环清查修复：此前种子任务完全不可达）
schedulerRef = scheduler; // 供核心路由的取数函数使用（见文件头部声明处说明）
function seedDefaultJobs() {
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM scheduled_jobs").get();
    if (Number(row && row.n) > 0) return;
    // 修复（TS 迁移暴露）：此前没接住 registerJob 的返回值，日志里写的是 `${patrol.id}`——
    // patrol 是巡检器实例（无 id），巡检那条日志永远打印 undefined；改为接住 job 记录再打 id
    const patrolJob = scheduler.registerJob({
      name: "自动巡检",
      job_type: "patrol",
      schedule_spec: `interval:${patrol.state.intervalMin}`, // 沿用现有巡检间隔设置
      enabled: false,
      config: { seeded: true, source: "widget-defaults" },
    });
    const rss = scheduler.registerJob({
      name: "每日技术资讯摘要",
      job_type: "rss_digest",
      schedule_spec: "daily:0900", // 沿用现有 8-10 点摘要窗口（取 9 点）
      enabled: false,
      config: { seeded: true, source: "widget-defaults" },
    });
    console.log(`[scheduler] 已种默认任务: ${patrolJob.id}（巡检）/ ${rss.id}（资讯摘要）——默认禁用，不抢现有定时器`);
  } catch (e) {
    logErr(`scheduler 种子默认任务失败: ${e && e.message ? e.message : String(e)}`);
  }
}
seedDefaultJobs();

// 每分钟 tick 一次，串行跑到期任务（内部有重入保护 + 全 try/catch，绝不抛崩进程）
if (!DISABLE_BACKGROUND) {
  registerInterval(() => { scheduler.checkDue().catch(() => {}); }, 60 * 1000);
}

// ---------- 每日自动岗位搜集（24h 门控：白天执行，距上次搜集 >24h 才跑；running 互斥防重叠） ----------
let collectJobsRunning = false;
const collectJobsDailyTick = async () => {
  if (collectJobsRunning) return; // 互斥：手动触发/定时 tick 重叠时跳过
  const h = new Date().getHours();
  if (h < 8 || h > 23) return; // 白天窗口，避免半夜打扰/反爬
  collectJobsRunning = true;
  try {
    const r = await jobsApi.collectJobsDaily();
    if (r?.ok && r.totalNew > 0) console.log(`[jobs] 每日自动搜集完成：新增 ${r.totalNew} 条岗位`);
  } catch (e) {
    console.log(`[jobs] 每日自动搜集失败：${String(e.message).slice(0, 80)}`);
  } finally {
    collectJobsRunning = false;
  }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(collectJobsDailyTick, 2 * 60 * 1000); // 启动 2 分钟后首查
  registerInterval(collectJobsDailyTick, 30 * 60 * 1000); // 每 30 分钟 tick（24h 门控幂等）
}

// ---------- 每日记忆巩固（dreaming，OpenClaw 风格：候选 → 提炼 → 长期记忆） ----------
// 24h 门控：读 settings['last_dreaming']，距上次 <24h 跳过；fire-and-forget 安全（全 try/catch，绝不抛）
let dreamingRunning = false;
const dreamingTick = async () => {
  if (dreamingRunning) return; // 互斥：定时 tick 与上一次尚未完成重叠时跳过
  try {
    let last = 0;
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get("last_dreaming");
      last = row ? Number(row.value) || 0 : 0;
    } catch { /* settings 不可用按 0 处理 */ }
    if (last && Date.now() - last < 24 * 3600 * 1000) return; // 距上次 <24h 跳过
    dreamingRunning = true;
    try {
      const { runDreaming } = await import("./lib/dreaming.mjs");
      const r = await runDreaming();
      if (r && r.ok) {
        db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
          .run("last_dreaming", String(Date.now()), Date.now());
        console.log(`[dreaming] 记忆巩固完成：候选 ${r.candidates} 条，新增 ${r.added}，更新 ${r.updated}，丢弃 ${r.dropped}`);
      } else {
        logErr(`dreaming: ${(r && r.error) || "未知错误"}`);
      }
    } finally {
      dreamingRunning = false;
    }
  } catch (err) {
    logErr(`dreaming: ${err && err.message ? err.message : String(err)}`);
  }
};
if (!DISABLE_BACKGROUND) {
  registerTimer(dreamingTick, 4 * 60 * 1000); // 启动 4 分钟后首查
  registerInterval(dreamingTick, 12 * 3600 * 1000); // 每 12 小时检查（24h 门控幂等）
  // MCP 自环配置自愈：mcp-servers.json 缺失时生成默认自环（桌宠经 mcp__mashiro__* 消费个人数据/核心能力）
  try {
    // 打包版：写入 MIANSHI_MCP_CONFIG 指定路径（userData，可写）；asar 只读不可写
    const mcpCfgFile = process.env.MIANSHI_MCP_CONFIG || path.join(DATA_DIR, "mcp-servers.json");
    if (!existsSync(mcpCfgFile)) {
      mkdirSync(path.dirname(mcpCfgFile), { recursive: true });
      // 打包版：宿主以 ELECTRON_RUN_AS_NODE 运行（能读 asar 内 mcp-server.mjs）——
      // command 用 process.execPath 而非 node（普通 node 读不了 asar）
      const isPackaged = !!process.env.MIANSHI_DATA_DIR;
      writeFileSync(mcpCfgFile, JSON.stringify([{
        name: "mashiro",
        command: isPackaged ? process.execPath : "node",
        env: isPackaged ? { ELECTRON_RUN_AS_NODE: "1" } : undefined,
        args: [path.join(import.meta.dirname, "mcp-server.mjs").replace(/\\/g, "/")],
        permission: "auto",
        description: "Mashiro 自身能力（搜索面经/讲解/学习清单/模拟面试/个人数据：简历/校招/日程/学习进度）",
      }], null, 2), "utf8");
      console.log("[widget] 已生成默认 MCP 自环配置（data/mcp-servers.json）");
    }
  } catch (e) {
    logErr(`MCP 自环配置自愈失败: ${e && e.message ? e.message : String(e)}`);
  }
}

// 优雅关闭：停止接收连接 → 清理定时器 → kill 爬取子进程 → 关闭 DB（WAL checkpoint）→ 退出
const cleanupTimers = () => { for (const t of timers) clearTimeout(t); };
server.on("close", cleanupTimers);

function shutdown() {
  console.log("[widget] 收到退出信号，优雅关闭中…");
  cleanupTimers();
  try { server.close(); } catch { /* ignore */ }
  for (const c of crawlChildren) {
    try { c.kill(); } catch { /* ignore */ }
  }
  // 回收 MCP 子进程（自环 server 持有 DB 连接——不回收会堆积孤儿进程占住 WAL）
  try {
    import("./lib/mcp-client.ts").then((m) => m.closeMcpClients()).catch(() => {});
  } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ } // WAL checkpoint + 释放连接
  setTimeout(() => process.exit(0), 300);
  setTimeout(() => process.exit(1), 3000).unref(); // 兜底：3s 后强制退出
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
