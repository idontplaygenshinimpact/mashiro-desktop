// 看板娘 Electron 主进程
// 透明无边框窗口 + 置顶 + 拖拽 + 系统托盘
// 全量 TS 升级工单阶段 4（桌面）：实现迁至 main.ts，main.mjs 保留同名薄桶
// （package.json "main" 与 electron-builder build.files 均按 desktop/main.mjs 走 → 入口与打包路径零改动）
import { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage, shell, session } from "electron";
import type { MenuItemConstructorOptions, IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ChildProcess } from "node:child_process";
import { writeFileSync, readFileSync, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { WIDGET_URL, loadTokenFromFile, shouldInjectAuth, widgetFetchFactory, healthUrl } from "../lib/widget-auth.ts";
import { decidePermission } from "../lib/electron-permission-policy.ts";
// 纵向拆分：widget 服务守护 / 窗口位置持久化 / 重启设施（desktop/lib/*.mjs，无 electron 依赖可单测）
import { safeSpawn, createWidgetServer } from "./lib/widget-server.mjs";
import { readWindowState as readWinState, scheduleSaveWindowState as scheduleSaveWinState, isOnScreen as isRectOnScreen } from "./lib/window-state.ts";
import { rendererBundleStale as bundleStale, rebuildRendererBundle as rebuildBundle, killAllWidgetProcesses as killAllWidgets } from "./lib/restart.ts";
// 事件驱动表达轮询（B6 接线：companion-poller 2s 拉 pet-events → petSay；autonomy=off 不启动）
import { startCompanionPoller } from "./lib/companion-poller.ts";
// 联机复习 HTTPS：自签 CA 不在系统信任库。NODE_EXTRA_CA_CERTS 只在进程启动时读取，
// 所以这里只能为**子进程**（widget）注入；主进程自身的请求走显式带 CA 的 createCaFetch。
import { applyNodeExtraCaCerts, readCardSyncCa, certCoverageHint, createCaFetch } from "../lib/card-sync-tls.ts";

/** 错误信息提取（catch 变量在 strict 下是 unknown） */
const eMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** widget IPC 转发的返回形状（各调用点只关心 ok / error） */
interface WidgetResult { ok: boolean; error?: string }

/** 语音包模块形状（懒加载 ./voice-pack.mjs；typeof import 取类型不影响运行时的动态 import） */
type VoicePackModule = typeof import("./voice-pack.ts");
/** edge-tts 语音模块形状（懒加载 ./tts-edge.mjs） */
type TtsEdgeModule = typeof import("./tts-edge.ts");

/** 专注监督状态（widget /api/focus/status 的 JSON；字段全部宽松——widget 端按需返回） */
interface FocusStatusPayload {
  ok?: boolean;
  phase?: string;
  active?: boolean;
  restDone?: boolean;
  sessionId?: number | string;
}

/** ASR worker → 主进程的转写消息 */
interface AsrWorkerMessage { id?: number; ok?: boolean; text?: string; error?: string }
/** ASR 待转写 promise 的 settle 句柄 */
interface AsrPending { resolve: (v: AsrResult) => void; reject: (e: Error) => void }
/** 转写结果（worker 成功/失败都走这个形状） */
interface AsrResult { ok?: boolean; text?: string; error?: string; segments?: number }

// ---------- 启动加速 ----------
// 注意：透明窗口 + disable-gpu 会导致窗口不渲染（看不到）。
// 先用保守配置保证可见，后续再优化。
// app.commandLine.appendSwitch("disable-gpu");
// app.commandLine.appendSwitch("disable-gpu-compositing");
// app.commandLine.appendSwitch("disable-software-rasterizer");
// app.disableHardwareAcceleration();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// ---------- 打包环境（asar 只读：数据/产出/插件全部重定向到可写目录） ----------
// 必须在任何模块读取数据路径之前设置（mascot-models 等模块顶层求值）；
// widget 子进程继承这些 env（desktop/lib/widget-server.mjs 再补 ELECTRON_RUN_AS_NODE）
if (app.isPackaged) {
  const userData = app.getPath("userData");
  process.env.MIANSHI_DATA_DIR ||= path.join(userData, "data");
  process.env.MIANSHI_OUTPUT_DIR ||= path.join(userData, "output");
  process.env.MIANSHI_PLUGINS_DIR ||= path.join(process.resourcesPath, "app.asar.unpacked", "plugins");
  process.env.MIANSHI_MCP_CONFIG ||= path.join(userData, "mcp-servers.json");
  // 静态资源（语音包/图标）：打包后 app.asar 只含 desktop/lib/... ，assets/ 在 asar 之外，
  // 而 desktop/voice-pack.ts 与 lib/music.ts 是相对**源码树**向上找 assets/ 的
  // → 打包版会找不到（loadLines() 静默 catch 成 {}，语音包整块失效且不报错）。
  // 故在此显式指向 extraResources 落点；widget 子进程继承本 env。
  process.env.MIANSHI_ASSETS_DIR ||= path.join(process.resourcesPath, "assets");
  // 本地 ASR 模型（sherpa-onnx，~230MB）：默认**不随包分发**（体积），需 scripts/download-paraformer.mjs 下载。
  // 这里指向 resources/models，用户把模型放进去即可用；缺失时 lib/speech.ts 会给下载指引。
  process.env.MIANSHI_MODELS_DIR ||= path.join(process.resourcesPath, "models");
  console.log(`[kanban] 打包模式：数据=${process.env.MIANSHI_DATA_DIR}`);
}

// ---------- 主进程日志持久化（追加模式） ----------
// 无论手动启动/双击/一键重启（app.relaunch），日志都累积到 data/desktop-main.log。
// 教训：Start-Process 重定向是覆盖写，relaunch 的新进程会截断日志 → 诊断数据丢失。
try {
  const logStream = createWriteStream(path.join(process.env.MIANSHI_DATA_DIR || path.join(ROOT, "data"), "desktop-main.log"), { flags: "a" });
  const ts = () => new Date().toISOString().slice(11, 23);
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  console.log = (...a) => { origLog(...a); logStream.write(`[${ts()}] ${a.map(String).join(" ")}\n`); };
  console.error = (...a) => { origErr(...a); logStream.write(`[${ts()}] [ERR] ${a.map(String).join(" ")}\n`); };
  // M7：日志轮转（10MB × 5 份——每小时检查，防 append 无轮转磁盘膨胀）
  const LOG_PATH = path.join(process.env.MIANSHI_DATA_DIR || path.join(ROOT, "data"), "desktop-main.log");
  setInterval(() => {
    import("../lib/log-rotate.ts").then(({ rotateIfBig }) => {
      if (rotateIfBig(LOG_PATH, 10)) console.log("[main] desktop-main.log 已轮转");
    }).catch(() => {});
  }, 3600 * 1000);
} catch { /* 日志失败不影响运行 */ }

// 启动时读取上次保存的桌宠形象（默认真白·旅行装；面板可切换并持久化）
const { scanMascotModels, getCurrentModel } = await import("../lib/mascot-models.ts");
const savedModelPath = getCurrentModel(scanMascotModels());

let win: BrowserWindow | null = null;
let panelWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let fitReceived = false; // 渲染层是否已上报 window:fit（用于兜底显示）

// ---------- 单实例锁（防注册表自启 + 用户双击 → 双托盘/双守护） ----------
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    // 已有实例：聚焦现有窗口（优先面板，其次桌宠）
    if (panelWin && !panelWin.isDestroyed()) {
      panelWin.show();
      panelWin.focus();
    } else if (win && !win.isDestroyed()) {
      win.show();
    }
  });
}

// ---------- 后端 widget 服务守护（desktop/lib/widget-server.mjs） ----------
// widgetFetch 在下方定义（依赖 token 轮询），此处用函数引用；守护在 app ready 后启动
// 必须在 spawn widget 之前注入 CA：NODE_EXTRA_CA_CERTS 由子进程在启动时读取，晚了无效。
try {
  const ca = applyNodeExtraCaCerts();
  console.log(`[kanban] 联机复习 CA：${ca.reason}（${ca.path}）`);
} catch { /* 证书读取失败不阻断启动 */ }
const widgetServer = createWidgetServer({
  widgetFetch: (url, opts) => widgetFetch(url, opts),
  // 修复：键名必须与 createWidgetServer 解构/JSDoc 一致（healthUrl）——此前传 healthUrlValue
  // 键被 TS 捕获，运行时 healthUrl 恒 undefined（守护探测缺豁免端点）
  healthUrl: healthUrl(),
  root: app.isPackaged ? app.getAppPath() : ROOT,
  isPackaged: app.isPackaged,
});
// 持续守护：每 30 秒探测，挂了自动重启
if (gotSingleInstanceLock) setInterval(() => widgetServer.ensure(), 30000);
// 技术债 L13：退出清理——widget 服务 + ASR worker（此前只 cleanup widget——asrWorker
// 残留进程不 terminate——退出后语音识别进程仍占资源）
app.on("before-quit", () => {
  widgetServer.cleanup();
  try { if (asrWorker) asrWorker.terminate().catch(() => {}); } catch { /* ignore */ }
  // 清全屏检测定时器（修复：退出时窗口销毁中定时器回调 win.hide() 报 "Object has been destroyed"）
  if (desktopScopeTimer) { clearInterval(desktopScopeTimer); desktopScopeTimer = null; }
});

// ---------- 托盘图标（用字符画生成简单图标） ----------
function createTrayIcon() {
  // 生成一个 16x16 的图标：紫色圆点 + 白边，表示"看板娘在线"
  const size = 16;
  const canvasData = Buffer.alloc(size * size * 4);
  const cx = 8, cy = 8, r = 6;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - cx + 0.5, y - cy + 0.5);
      const idx = (y * size + x) * 4;
      if (d <= r) {
        canvasData[idx] = 138; canvasData[idx + 1] = 90; canvasData[idx + 2] = 220; // #8a5adc
        canvasData[idx + 3] = 255;
        if (d > r - 1.5) { canvasData[idx] = 255; canvasData[idx + 1] = 255; canvasData[idx + 2] = 255; }
      } else {
        canvasData[idx + 3] = 0;
      }
    }
  }
  return nativeImage.createFromBitmap(canvasData, { width: size, height: size });
}

// ---------- 窗口位置持久化（desktop/lib/window-state.mjs；data/window-state.json 防抖保存） ----------
const STATE_FILE = path.join(ROOT, "data", "window-state.json");
// 初值用 undefined（而非 null）与 window-state.ts 的 Partial<WindowRect> 口径一致：
// 语义等价（两者都"未保存过"，写盘时 JSON.stringify 都会省略该字段），只是类型上允许缺失
let mascotState: { x?: number; y?: number } = { x: undefined, y: undefined };
let panelState: { x?: number; y?: number; width?: number; height?: number } = { x: undefined, y: undefined, width: undefined, height: undefined };
const getWinState = () => ({ mascot: mascotState, panel: panelState });
const scheduleSaveWindowState = scheduleSaveWinState(STATE_FILE, getWinState);
function readWindowState() { return readWinState(STATE_FILE); }
function isOnScreen(x: number, y: number, w: number, h: number) {
  try { return isRectOnScreen(screen.getPrimaryDisplay().workArea, x, y, w, h); } catch { return false; }
}

// ---------- 创建透明悬浮窗 ----------
function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  // 固定窗口尺寸（创建即锁定，绝不做 setSize——透明窗口 setSize 会被系统二次调整导致"长按增大"）
  const W = 220, H = 360;
  console.log(`[kanban] workArea: x=${workArea.x} y=${workArea.y} w=${workArea.width} h=${workArea.height}`);
  // 恢复上次保存的桌宠位置（校验在屏内，避免恢复到屏幕外）
  let winX = workArea.x + workArea.width - W - 12;
  let winY = workArea.y + workArea.height - H - 12;
  const savedMascot = readWindowState().mascot;
  if (savedMascot && Number.isFinite(savedMascot.x) && Number.isFinite(savedMascot.y) && isOnScreen(savedMascot.x as number, savedMascot.y as number, W, H)) {
    // 断言说明：Number.isFinite 已保证两者是有限 number（Partial 的宽类型需要一次显式收窄），语义不变
    winX = Math.round(savedMascot.x as number);
    winY = Math.round(savedMascot.y as number);
  }
  console.log(`[kanban] window pos: ${winX}, ${winY}`);

  win = new BrowserWindow({
    width: W,
    height: H,
    x: winX,
    y: winY,
    // 透明窗口（角色本体悬浮，无背景块）——模型渲染已修复，透明应正常
    transparent: true,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    // 窗口/任务栏图标（椎名真白——assets/mashiro-icon.ico；缺失时回退默认）
    icon: path.join(ROOT, "assets", "mashiro-icon.ico"),
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    backgroundColor: "#00000000",
    show: false, // 先隐藏，等渲染层模型就绪再显示
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // 渲染进程沙箱（preload 仅用 contextBridge/ipcRenderer，兼容）
      // 给渲染层传模型绝对路径（避免 file:// 相对路径问题；启动读保存的形象）
      additionalArguments: [
        `--model-path=${savedModelPath || path.join(ROOT, "node_modules", "live2d-widget-model-mashiro-zamp", "assets", "model", "Sakurasou", "mashiro", "ryoufuku.model.json")}`,
      ],
    },
  });

  // 创建即锁死尺寸（min=max=初始值），杜绝任何窗口尺寸变化
  win.setMinimumSize(W, H);
  win.setMaximumSize(W, H);
  registerWindow(win); // 安全工单 S4：登记已知窗口 + 外链走系统浏览器 + 导航限制

  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.on("did-finish-load", () => console.log("[kanban] page loaded"));
  win.webContents.on("did-fail-load", (e, code, desc) => console.log(`[kanban] FAIL load: ${code} ${desc}`));
  win.webContents.on("console-message", (e, level, message) => console.log(`[renderer] ${message}`));

  win.loadFile(path.join(__dirname, "renderer", "index.html"));
  // 兜底：渲染层 15s 内未上报 window:fit（模型加载失败/渲染层崩溃）→ 强制显示，避免应用永远不可见
  const fitFallbackTimer = setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible() && !fitReceived) {
      win.showInactive();
      console.log("[kanban] 渲染层未上报就绪，兜底显示窗口");
    }
  }, 15000);
  // 位置持久化：拖动后防抖保存
  win.on("moved", () => {
    try {
      const w = win; // 局部收窄：回调可能晚于 closed（此时 win 已置 null）
      if (!w) return;
      const [x, y] = w.getPosition();
      mascotState = { x, y };
      scheduleSaveWindowState();
    } catch { /* ignore */ }
  });
  win.on("closed", () => { clearTimeout(fitFallbackTimer); win = null; });
}

// ---------- 托盘 ----------
// 桌宠快捷菜单 → 面板指定 Tab（chat/settings 等）
// ---------- IPC 来源校验（安全工单 S4：全部 IPC handler 校验 sender 是已知窗口） ----------
// 此前所有 ipcMain.handle 无 e.sender 校验——任意渲染进程（含被 XSS 的窗口/外部加载的页面）
// 都能调用主进程能力（读文件/执行命令/访问 widget）。修复：KNOWN_WINDOWS 登记所有
// 本应用创建的窗口 webContents.id——safeHandle 包装器统一校验（伪造 sender 的调用被拒）
const KNOWN_WINDOWS = new Set<number>();
function registerWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  // 注册时保存 webContents.id（修复：destroyed 回调里访问 win.webContents.id 报
  // "Object has been destroyed"——事件触发时 webContents 已销毁，属性访问即抛错）
  const wcId = win.webContents.id;
  KNOWN_WINDOWS.add(wcId);
  win.webContents.on("destroyed", () => KNOWN_WINDOWS.delete(wcId));
  // 外链一律走系统浏览器（安全工单 S4：不新开 Electron 窗口——防 window.open 逃逸）
  win.webContents.setWindowOpenHandler(({ url }) => {
    try { if (/^https?:/i.test(url)) shell.openExternal(url); } catch { /* ignore */ }
    return { action: "deny" };
  });
  // 纵深防御：禁止任何渲染页面附着 <webview>（即便未来误开 webviewTag 也不放行）
  win.webContents.on("will-attach-webview", (e) => { e.preventDefault(); });
  // 页面导航限制：只允许本应用页面（file:// 或本地 dev server）——外链导航拦截
  win.webContents.on("will-navigate", (e, url) => {
    const ok = url.startsWith("file://") || url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost");
    if (!ok) { e.preventDefault(); try { if (/^https?:/i.test(url)) shell.openExternal(url); } catch { /* ignore */ } }
  });
}
function safeHandle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!KNOWN_WINDOWS.has(e.sender.id)) {
      console.warn(`[ipc] 拒绝非法来源调用 ${channel}（sender ${e.sender.id} 非已知窗口）`);
      throw new Error("IPC 来源非法");
    }
    return fn(e, ...args);
  });
}
/** 安全发送到窗口（webContents 销毁竞态防护——修复 "Object has been destroyed"：
 * win.isDestroyed() 检查的是 BrowserWindow，窗口销毁时 webContents 先销毁
 * （短暂窗口期 isDestroyed 仍 false）→ send 报错。统一封装：webContents.isDestroyed + try/catch） */
function safeSend(win: BrowserWindow | null, channel: string, payload?: unknown): void {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  } catch { /* 窗口销毁竞态——忽略（重启/关闭时常见） */ }
}
safeHandle("panel:goto-tab", (_e, { tab }: { tab?: unknown }) => {
  safeSend(panelWin, "panel:goto-tab", { tab: String(tab || "") });
  return { ok: true };
});
// 气泡动作：记住用户怎么处理（打开/稍后/关闭/业务完成）
safeHandle("expression:action", async (_e, args: { id?: unknown; action?: unknown; targetType?: unknown; targetId?: unknown } = {}) => {
  try {
    return await widgetPost("/api/expression/action", {
      id: String(args.id || ""), action: String(args.action || ""),
      targetType: String(args.targetType || ""), targetId: String(args.targetId || ""),
    });
  } catch { return { ok: false, error: "处理记录暂不可用" }; }
});
// 打开面板并定位到指定 Agent 会话详情（复用安全窗口与 IPC 来源校验）
safeHandle("agent:open-session", (_e, { id }: { id?: unknown } = {}) => {
  const sessionId = String(id || "");
  if (!sessionId) return { ok: false, error: "缺少会话 ID" };
  createPanelWindow();
  setTimeout(() => {
    safeSend(panelWin, "panel:goto-tab", { tab: "dashboard" });
    safeSend(panelWin, "panel:goto-session", { id: sessionId });
  }, 600);
  return { ok: true };
});

// 渲染层切换（方案 B：面板内下拉入口）——复用独立窗口创建（React 模拟面试 / Vue 复习卡）
safeHandle("panel:open-react", () => {
  createReactPanelWindow();
  return { ok: true };
});
safeHandle("panel:open-vue", () => {
  createVueReviewWindow();
  return { ok: true };
});

// 打开面板并定位到「手写/算法题库」区块（panel.js 监听 panel:goto-challenges）
function openPanelChallenges() {
  createPanelWindow();
  setTimeout(() => {
    safeSend(panelWin, "panel:goto-challenges");
  }, 600); // 等面板加载
}

// 换肤菜单动态构建（含托盘子菜单 + 桌宠右键弹同一菜单）；切换后重建刷新勾选
async function buildTrayMenu(): Promise<void> {
  if (!tray) return;
  let mascotItems: MenuItemConstructorOptions[];
  try {
    const { scanMascotModels, getCurrentModel, saveCurrentModel } = await import("../lib/mascot-models.ts");
    const list = scanMascotModels();
    const cur = getCurrentModel(list);
    mascotItems = list.length
      ? list.map((m): MenuItemConstructorOptions => ({
          label: m.name,
          type: "radio",
          checked: m.path === cur,
          click: async () => {
            saveCurrentModel(m.path);
            safeSend(win, "mascot-model-changed", { path: m.path, name: m.name });
            buildTrayMenu(); // 刷新勾选
          },
        }))
      : [{ label: "未找到模型", enabled: false }];
  } catch {
    mascotItems = [{ label: "模型扫描失败", enabled: false }];
  }
  const menu = Menu.buildFromTemplate([
    { label: "📌 看板娘", enabled: false },
    { type: "separator" },
    { label: "显示/隐藏", click: () => { if (win) { win.isVisible() ? win.hide() : win.show(); } } },
    { label: "打开面板", click: () => { createPanelWindow(); } },
    { label: "打开面板（React 版）", click: () => { createReactPanelWindow(); } },
    { label: "打开复习卡（Vue 版）", click: () => { createVueReviewWindow(); } },
    { label: "✍️ 手写/算法题库", click: () => { openPanelChallenges(); } },
    { label: "🎀 换肤", submenu: mascotItems },
    await musicSubmenu(), // 🎵 樱花庄音乐（扫描 assets/music/）
    { label: "立即爬取", click: () => { widgetPost("/api/run-discover", {}).catch(() => {}); } },
    { label: "📥 检查邮箱邀约", click: () => { widgetPost("/api/mail/check", {}).then((r) => { if (r && r.ok === false) console.log(`[mail] ${r.error}`); }).catch(() => {}); } },
    { label: "🛰️ 立即巡检", click: () => { widgetPost("/api/patrol-run", {}).catch(() => {}); } },
    { label: "打开输出目录", click: () => { safeSpawn("explorer", [path.join(ROOT, "output")]); } },
    { type: "separator" },
    { label: "退出", click: () => { app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

// 🎵 樱花庄音乐子菜单：播放/停止/下一首 + 曲目列表 + 音量 + 自动播放开关
async function musicSubmenu(): Promise<MenuItemConstructorOptions> {
  const m = await musicApi();
  const tracks = m.scanMusic();
  const st = m.getMusicState();
  const items: MenuItemConstructorOptions[] = [];
  if (!tracks.length) {
    items.push({ label: "未找到音乐（把 mp3 放入 assets/music/，如樱花庄 OP/ED）", enabled: false });
  } else {
    for (const t of tracks.slice(0, 12)) {
      items.push({
        label: `♪ ${t.name}`,
        click: async () => { const mm = await musicApi(); mm.playMusic(t.file); },
      });
    }
    if (tracks.length > 12) items.push({ label: `…共 ${tracks.length} 首`, enabled: false });
    items.push({ type: "separator" });
  }
  items.push({
    label: st.playing ? `⏹ 停止（正在播：${String(st.current || "").slice(0, 14)}）` : "▶ 播放",
    click: async () => {
      const mm = await musicApi();
      if (st.playing) mm.stopMusic();
      else mm.playMusic();
    },
  });
  items.push({ label: "⏭ 下一首", click: async () => { const mm = await musicApi(); mm.nextMusic(); } });
  items.push({ type: "separator" });
  items.push({
    label: `🔊 音量 ${st.volume}%`,
    submenu: [30, 50, 70, 90, 100].map((v) => ({
      label: `${v}%${v === st.volume ? " ✓" : ""}`,
      type: "radio", checked: v === st.volume,
      click: async () => { const mm = await musicApi(); mm.setMusicVolume(v); },
    })),
  });
  items.push({
    label: `🎵 启动自动播放${st.autoplayOn ? " ✓" : ""}`,
    type: "checkbox", checked: !!st.autoplayOn,
    click: async (item) => { const mm = await musicApi(); mm.setMusicAutoplay(item.checked); },
  });
  return { label: "🎵 樱花庄音乐", submenu: items };
}

function createTray() {
  tray = new Tray(createTrayIcon());
  const t = tray; // 赋值后本地收窄：回调内不再可能为 null（语义与原来一致，托盘创建即常驻）
  t.setToolTip("真白 · Mashiro 桌宠");
  t.on("click", () => { if (win) { win.isVisible() ? win.hide() : win.show(); } });
  buildTrayMenu();
}

// 桌宠右键 → 弹出换肤菜单（与托盘同一菜单）
safeHandle("mascot:menu", async () => {
  await buildTrayMenu();
  tray?.popUpContextMenu();
  return { ok: true };
});

// ---------- IPC ----------
// 架构 P1-4：渲染层 API 基址单一来源——widget 端口回退（EADDRINUSE → +1/+2）后同步实际端口。
// 与主进程 widgetFetch 共用 resolveWidgetBase()（同一权威端口，避免两条链路指向不同端口）
safeHandle("widget:api-base", () => ({ base: resolveWidgetBase() }));
safeHandle("widget:data", async () => {
  try {
    const res = await widgetFetch(`${WIDGET_URL}/api/widget-data`);
    return await res.json();
  } catch {
    return { error: "widget 服务未启动" };
  }
});

safeHandle("widget:run-discover", async () => {
  try {
    const res = await widgetFetch(`${WIDGET_URL}/api/run-discover`);
    return await res.json();
  } catch {
    return { error: "widget 服务未启动" };
  }
});

// 停止爬取（杀 discover 进程树 + 落 progress.json 终态，实现在 widget.mjs /api/stop-discover）
safeHandle("widget:stop-discover", () => widgetPost("/api/stop-discover"));

safeHandle("widget:progress", async () => {
  try {
    const res = await widgetFetch(`${WIDGET_URL}/api/progress`);
    return await res.json();
  } catch {
    return { status: "idle", message: "widget 服务未启动" };
  }
});

// 对话 + 学习清单转发（widget 服务实现）
// 返回值是 widget 的任意 JSON（各 handler 只透传给渲染层）→ 用 any 作为动态边界（注释说明见文件顶约定）
async function widgetPost(pathname: string, body?: unknown): Promise<any> {
  try {
    const res = await widgetFetch(`${WIDGET_URL}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return await res.json();
  } catch {
    return { error: "widget 服务未启动" };
  }
}
async function widgetGet(pathname: string): Promise<any> {
  try {
    const res = await widgetFetch(`${WIDGET_URL}${pathname}`);
    return await res.json();
  } catch {
    return { error: "widget 服务未启动" };
  }
}
safeHandle("widget:chat", (_e, { message, history, sessionId }: { message?: unknown; history?: unknown; sessionId?: unknown }) => widgetPost("/api/chat", { message, history, sessionId }));

// 架构 P1-5：IPC SSE 流式转发统一 helper（chat/detail/append/consolidate/cluster 5 处同构重复收敛）
// main 转发 widget SSE → 渲染层事件（避开渲染层 CORS/webSecurity 限制）；
// 并发隔离：preload 每次调用带 __streamToken，chunk 定向发送到 `channel:token`（曾广播串流）
// 非 SSE 响应（一次性 JSON：有文件/路由降级）同样转发——调用方按既有 jsonMode 处理
/** streamForward 参数：init 为 fetch 的 init（透传，故用 RequestInit 精确类型） */
interface StreamForwardOpts {
  channel: string;
  pathname: string;
  init?: RequestInit;
  token?: string;
}
async function streamForward(e: IpcMainInvokeEvent, { channel, pathname, init = {}, token }: StreamForwardOpts): Promise<WidgetResult & { mode?: string }> {
  const chan = token ? `${channel}:${token}` : channel;
  try {
    const res = await widgetFetch(`${WIDGET_URL}${pathname}`, init || {});
    const ctype = res.headers.get("content-type") || "";
    if (!ctype.includes("text/event-stream")) {
      const j = await res.json();
      e.sender.send(chan, JSON.stringify(j));
      return { ok: true, mode: "json" };
    }
    // SSE 响应体必然存在（body 为 null 只出现在 204/HEAD 等无内容响应，不会是 text/event-stream）；
    // 这里显式判空只为满足 strict 的可空类型，保持原有"读流转发"行为不变
    if (!res.body) return { ok: false, error: "响应无 body" };
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        e.sender.send(chan, event); // 原样转发 data: {...}
      }
    }
    return { ok: true, mode: "sse" };
  } catch (err) {
    return { ok: false, error: eMsg(err) };
  }
}
// 对话（流式过程版）：agent 工具事件实时转发（token 定向，复用流式隔离模式）
safeHandle("widget:chat-stream", (e, { message, history, sessionId, __streamToken: token }: { message?: unknown; history?: unknown; sessionId?: unknown; __streamToken?: string }) =>
  streamForward(e, {
    channel: "chat-chunk",
    pathname: "/api/chat-stream",
    token,
    init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, history, sessionId }) },
  })
);
safeHandle("widget:chat-history", () => widgetGet("/api/chat-history"));
safeHandle("widget:chat-sessions", () => widgetGet("/api/chat/sessions"));
safeHandle("widget:chat-messages", (_e, { sessionId }: { sessionId?: unknown }) => widgetGet(`/api/chat/messages?session=${encodeURIComponent(String(sessionId || "default"))}`));
safeHandle("widget:chat-session-delete", (_e, { id }: { id?: unknown }) => {
  return widgetFetch(`${WIDGET_URL}/api/chat/session`, {
    method: "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  }).then((r) => r.json());
});
safeHandle("widget:study-plan", () => widgetGet("/api/study-plan"));
safeHandle("widget:interview-history", () => widgetGet("/api/interview/history"));
safeHandle("interview:status", () => widgetGet("/api/interview/status"));
safeHandle("widget:stats", () => widgetGet("/api/stats"));
safeHandle("widget:observability", () => widgetGet("/api/observability"));
// 自动巡检配置：无参数 GET 读取，有参数 POST 修改（即时重排定时器）
// cfg 是渲染层传来的任意配置袋（键随面板而变）→ 用 Record 容纳动态键，避免退化成 any
safeHandle("widget:patrol-config", (_e, cfg: Record<string, unknown>) => (cfg && Object.keys(cfg).length ? widgetPost("/api/patrol-config", cfg) : widgetGet("/api/patrol-config")));
safeHandle("widget:patrol-run", () => widgetPost("/api/patrol-run", {}));
// 持久化定时任务（scheduled_jobs）：设置区管理入口（列表/启停/立即运行）
safeHandle("widget:scheduled-jobs", () => widgetGet("/api/scheduled-jobs"));
safeHandle("widget:scheduled-jobs-toggle", (_e, { id, enabled }: { id?: unknown; enabled?: unknown }) => widgetPost("/api/scheduled-jobs/toggle", { id, enabled }));
safeHandle("widget:scheduled-jobs-run", (_e, { id }: { id?: unknown }) => widgetPost("/api/scheduled-jobs/run", { id }));
// 本地知识库（RAG）开关：无参数 GET 读取，有参数 POST 修改
safeHandle("widget:settings-rag", (_e, cfg: Record<string, unknown>) => (cfg && Object.keys(cfg).length ? widgetPost("/api/settings/rag", cfg) : widgetGet("/api/settings/rag")));
safeHandle("widget:interview-notes", (_e, { topics }: { topics?: unknown }) => widgetPost("/api/interview-notes", { topics }));
safeHandle("widget:study-detail", (_e, { id }: { id?: unknown }) => widgetGet(`/api/study-detail?id=${encodeURIComponent(String(id))}`));
// 流式讲解/追问/整理/归并：main 转发 widget SSE → 渲染层（统一走 streamForward —— 架构 P1-5）
safeHandle("widget:study-detail-stream", (e, { id, noSimilar, __streamToken: token }: { id?: unknown; noSimilar?: unknown; __streamToken?: string }) =>
  streamForward(e, {
    channel: "study-detail-chunk",
    // noSimilar=1（重新生成）：跳过相似条目存档复用，强制生成本条自己的讲解
    pathname: `/api/study-detail-stream?id=${encodeURIComponent(String(id))}${noSimilar ? "&noSimilar=1" : ""}`,
    token,
  })
);
// 讲解追问补充：main 转发 widget append-stream SSE → 渲染层（独立事件通道）
// 讲解追问交互增强工单第二步 B：ref 参数（引用段落——"基于此段追问"）
safeHandle("widget:study-append-stream", (e, { id, question, ref, __streamToken: token }: { id?: unknown; question?: unknown; ref?: { text?: unknown; source?: unknown }; __streamToken?: string }) =>
  streamForward(e, {
    channel: "study-append-chunk",
    pathname: `/api/study-append-stream?id=${encodeURIComponent(String(id))}&question=${encodeURIComponent(String(question))}${ref?.text ? `&ref=${encodeURIComponent(String(ref.text))}&refSource=${encodeURIComponent(String(ref.source || "讲解正文"))}` : ""}`,
    token,
  })
);
// 整理讲解全文：main 转发 widget consolidate-stream SSE → 渲染层（独立事件通道）
safeHandle("widget:study-consolidate-stream", (e, { id, __streamToken: token }: { id?: unknown; __streamToken?: string }) =>
  streamForward(e, {
    channel: "study-consolidate-chunk",
    pathname: `/api/study-consolidate-stream?id=${encodeURIComponent(String(id))}`,
    token,
  })
);
// 多条目归并：main 转发 widget cluster-stream SSE → 渲染层（独立事件通道）
safeHandle("widget:study-cluster-stream", (e, { ids, __streamToken: token }: { ids?: unknown; __streamToken?: string }) =>
  streamForward(e, {
    channel: "study-cluster-chunk",
    pathname: "/api/study-cluster-stream",
    token,
    init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) },
  })
);
safeHandle("widget:study-generate", () => widgetPost("/api/study-generate"));
safeHandle("widget:study-check", (_e, { id, done }: { id?: unknown; done?: unknown }) => widgetGet(`/api/study-check?id=${encodeURIComponent(String(id))}&done=${done ? "1" : "0"}`));
safeHandle("widget:study-review", () => widgetPost("/api/study-review"));
safeHandle("widget:study-answer", (_e, { answers }: { answers?: unknown }) => widgetPost("/api/study-answer", { answers }));

// 模拟面试转发
safeHandle("interview:start", (_e, cfg: Record<string, unknown>) => widgetPost("/api/interview/start", cfg || {}));
safeHandle("interview:answer", (_e, { answer }: { answer?: unknown }) => widgetPost("/api/interview/answer", { answer }));
safeHandle("interview:end", () => widgetPost("/api/interview/end", {}));

// 复习转发
        safeHandle("review:due", () => widgetGet("/api/review/due"));
        safeHandle("review:submit", (_e, { id, rating }: { id?: unknown; rating?: unknown }) => widgetPost("/api/review/submit", { id, rating }));
        safeHandle("review:feedback", () => widgetGet("/api/review/feedback"));
        safeHandle("review:retry", () => widgetGet("/api/review/retry"));
        safeHandle("widget:mastery", () => widgetGet("/api/mastery"));

function cardSyncOrigin(): string {
  const url = new URL(process.env.MIANSHI_CARD_SYNC_URL || "http://127.0.0.1:8911");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("联机复习需要 HTTPS 服务地址，或本机 HTTP 服务");
  }
  return url.origin;
}

safeHandle("card-sync:open", async () => {
  try {
    await shell.openExternal(cardSyncOrigin());
    return { ok: true };
  } catch { return { ok: false, error: "无法打开联机卡组，请检查服务地址" }; }
});

safeHandle("card-sync:publish", async (_e, { id }: { id?: unknown } = {}) => {
  if (typeof id !== "string" || !id) return { ok: false, error: "缺少复习卡 ID" };
  const token = process.env.MIANSHI_CARD_SYNC_TOKEN;
  if (!token || token.length < 32) return { ok: false, error: "桌面端尚未设置联机复习凭据" };
  try {
    const origin = cardSyncOrigin();
    // 只有本地存在自签 CA 时才做覆盖校验：用公共证书时不该被本地这份证书误拦。
    const ca = readCardSyncCa();
    if (origin.startsWith("https:") && ca) {
      const hint = certCoverageHint(new URL(origin).hostname);
      if (hint) return { ok: false, error: hint };
    }
    const result = await widgetGet("/api/review/publishable-card?id=" + encodeURIComponent(id));
    if (!result?.ok || !result.card) return { ok: false, error: "无法读取本地复习卡" };
    // 主进程自身已启动，NODE_EXTRA_CA_CERTS 改不回来 → 用显式带 CA 的请求（只补信任锚点，不放宽校验）
    const post = ca ? createCaFetch(ca.pem) : null;
    const response = post
      ? await post(new URL("/api/sync/cards", origin).toString(), {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(result.card),
      })
      : await fetch(new URL("/api/sync/cards", origin), {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(result.card),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
    if (response.status >= 200 && response.status < 300) return { ok: true };
    if (response.status === 400) return { ok: false, error: "题目或答案超出联机卡片长度限制" };
    if (response.status === 401) return { ok: false, error: "联机复习凭据无效" };
    if (response.status === 409) return { ok: false, error: "联机卡组已保存这张卡的旧内容" };
    return { ok: false, error: "联机卡组暂时无法保存" };
  } catch { return { ok: false, error: "无法连接联机复习服务，请检查地址和服务状态" }; }
});

safeHandle("widget:notify", async (_e, { title, message }: { title?: unknown; message?: unknown }) => {
  // 系统通知（复用 node-notifier 同款 toast）
  // 安全：参数经 base64 + -EncodedCommand 传递（旧实现直接拼 PS 字符串有注入面）
  console.log(`[kanban] 通知: ${title} — ${String(message || "").slice(0, 40)}`);
  try {
    const { buildToastScript, encodePowerShellCommand } = await import("../lib/win-toast.ts");
    const ps = buildToastScript(String(title ?? ""), String(message ?? ""));
    // 说明：win-toast 内部本就 String(title ?? "")/String(message ?? "")，这里显式转换是同一语义（strict 下 title/message 为 unknown）
    safeSpawn("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(ps)]);
  } catch { /* ignore */ }
  return { ok: true };
});

safeHandle("window:quit", () => app.quit());

// 一键重启（面板按钮）：杀全部 widget 子进程（含外部残留）→ relaunch 自身
// 渲染产物防呆 / 杀进程逻辑在 desktop/lib/restart.ts（可单测）
const RENDERER_DIR = path.join(__dirname, "renderer");
const RENDERER_SRC = ["app.js", "index.html", "style.css"];

safeHandle("app:restart", async () => {
  // 任何一步失败都不静默：返回错误让面板提示（此前重建步骤 EINVAL 抛错被吞 → 按钮卡死无重启）
  try {
    // 渲染源码比 bundle 新 → 先自动重建（改代码后点面板重启即生效，无需手动构建）
    if (bundleStale(RENDERER_DIR, RENDERER_SRC)) {
      console.log("[renderer] 检测到渲染源码更新，重启前自动重建 bundle…");
      await rebuildBundle(ROOT);
    }
    try { widgetServer.cleanup(); } catch { /* ignore */ }
    killAllWidgets();
    console.log("[kanban] 重启中（relaunch + exit）…");
    app.relaunch();
    app.exit(0);
    return { ok: true };
  } catch (err) {
    console.error("[kanban] 重启失败:", eMsg(err));
    return { ok: false, error: `重启失败: ${eMsg(err).slice(0, 120)}` };
  }
});

// 打开指定文件（用系统默认程序，如 md 编辑器/浏览器）
safeHandle("window:open-file", async (_e, { filePath }: { filePath?: unknown }) => {
  if (!filePath) return { ok: false, error: "no path" };
  // 白名单：仅允许打开 ROOT/output 与 ROOT/data 内的文件（防任意路径打开/执行）
  // Windows 路径大小写不敏感 → 比较前统一 toLowerCase（分隔符处理保持）
  const target = path.resolve(String(filePath)).toLowerCase();
  const allowed = [path.join(ROOT, "output"), path.join(ROOT, "data")].map((d) => d.toLowerCase());
  const inAllowed = allowed.some((dir) => target === dir || target.startsWith(dir + path.sep));
  if (!inAllowed) return { ok: false, error: "路径不在允许范围" };
  try {
    // 修复：shell.openPath 返回 Promise<string>（失败时为错误描述、成功为空串），旧实现是"发出去不管"的假同步调用，
    // 打开失败（文件被删/无关联程序）仍返回 ok:true（面板不提示，用户只看到"没反应"）。
    // 现在 await 并回传 openPath 的错误描述——成功路径行为不变（err 为空串 → 仍 { ok: true }），失败路径从"静默成功"改为如实报错
    const err = await shell.openPath(target);
    if (err) return { ok: false, error: err };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: eMsg(e) };
  }
});

// 打开输出目录（explorer）
safeHandle("window:open-output", () => {
  safeSpawn("explorer", [path.join(ROOT, "output")]);
  return { ok: true };
});

// 语音播放：edge-tts 神经语音（日语声线，真白人设）→ 失败降级系统 TTS（也是日语）
// 语音文本按"真白人设"由 agent 生成后传入；显示中文、播放日语声
let ttsEdge: TtsEdgeModule | null = null;
async function getTtsEdge(): Promise<TtsEdgeModule | null> {
  if (!ttsEdge) {
    try { ttsEdge = await import("./tts-edge.mjs"); } catch { ttsEdge = null; }
  }
  return ttsEdge;
}
// 固定语音包场景播放（无文本事件：点击/托盘等 → 直接播预设日语台词，零延迟）
safeHandle("window:play-scene", async (_e, { scene }: { scene?: unknown }) => {
  try {
    const vp: VoicePackModule = await import("./voice-pack.mjs");
    const r = vp.playScene(String(scene || ""));
    return r || { ok: false };
  } catch {
    return { ok: false };
  }
});
// 长句场景播放（GPT-SoVITS 真白声线长句：日常关怀/完成庆祝等；无长句回退短句）
safeHandle("window:play-long-scene", async (_e, { scene }: { scene?: unknown }) => {
  try {
    const vp: VoicePackModule = await import("./voice-pack.mjs");
    const r = vp.playLongScene(String(scene || ""));
    return r || { ok: false };
  } catch {
    return { ok: false };
  }
});
// 单击应答：随机播一条短句（2-8s 快速反馈；长句留给空闲关怀/庆祝）
safeHandle("window:play-click-short", async () => {
  try {
    const vp = await import("./voice-pack.mjs");
    const r = vp.playClickShort();
    return r || { ok: false };
  } catch {
    return { ok: false };
  }
});
// 长句应答：随机播一条新合成长句（GPT-SoVITS 27-36s；空闲关怀/庆祝等"说一段话"场合）
safeHandle("window:play-click-long", async () => {
  try {
    const vp: VoicePackModule = await import("./voice-pack.mjs");
    const r = vp.playClickLong();
    return r || { ok: false };
  } catch {
    return { ok: false };
  }
});

// ============ 🎵 樱花庄音乐（lib/music.mjs：assets/music/ 目录扫描 + ffplay 播放） ============
const MUSIC_STATE_FILE = path.join(ROOT, "data", "music-state.json");
// 音乐状态文件是自管理的 JSON 袋（volume/autoplay/updatedAt，键随版本增减）→ 用宽松值类型
type MusicState = Record<string, any>;
function loadMusicState(): MusicState {
  try {
    return JSON.parse(readFileSync(MUSIC_STATE_FILE, "utf8")) || {};
  } catch { /* 首次无状态 */ }
  return {};
}
function saveMusicState(extra: MusicState = {}): void {
  try {
    writeFileSync(MUSIC_STATE_FILE, JSON.stringify({ ...loadMusicState(), ...extra, updatedAt: Date.now() }, null, 2), "utf8");
  } catch { /* ignore */ }
}
async function musicApi() {
  return await import("../lib/music.ts");
}
// 以下 3 个 handler 的入参是渲染层传来的动态参数袋（字段随调用点可选）→ 用可选字段对象容纳；
// 默认值 {} 与原来 `= /** @type {any} */ ({})` 等价（无参数调用时解构出 undefined）
safeHandle("music:play", async (_e, { file, loop }: { file?: string; loop?: boolean } = {}) => {
  const m = await musicApi();
  return m.playMusic(file || "", { loop });
});
safeHandle("music:stop", async () => {
  const m = await musicApi();
  return m.stopMusic();
});
safeHandle("music:next", async () => {
  const m = await musicApi();
  return m.nextMusic();
});
safeHandle("music:state", async () => {
  const m = await musicApi();
  return m.getMusicState();
});
safeHandle("music:volume", async (_e, { volume }: { volume?: unknown } = {}) => {
  const m = await musicApi();
  const r = m.setMusicVolume(volume);
  if (r.ok) saveMusicState({ volume: m.getMusicState().volume });
  return r;
});
safeHandle("music:autoplay", async (_e, { on }: { on?: unknown } = {}) => {
  const m = await musicApi();
  const r = m.setMusicAutoplay(on);
  if (r.ok) saveMusicState({ autoplay: !!on });
  return r;
});
// 启动时注入持久化状态；自动播放开关开启且有音乐文件 → 启动 6s 后自动播放
async function initMusic() {
  try {
    const st = loadMusicState();
    const m = await musicApi();
    m.setMusicPrefs({ volume: Number(st.volume) || 70, autoplay: !!st.autoplay });
    if (st.autoplay) {
      setTimeout(() => {
        // playMusic 是同步返回 MusicResult（lib/music.ts）——不是 Promise，原来的 `.catch?.()` 是死代码；
        // music.mjs → music.ts 迁移后 tsc 直接报 TS2339（desktop 配置此前漏开 allowImportingTsExtensions，
        // 该错误被 133 处 TS5097 噪音掩盖）。行为不变：调用照旧、不处理返回值。
        m.playMusic();
      }, 6000);
    }
  } catch { /* ignore */ }
}
// 语音全局开关：面板 🔊 切换 → 广播到所有窗口（桌宠 app.js 订阅同步静音/恢复）
safeHandle("voice:set", (_e, enabled: unknown) => {
  const on = !!enabled;
  for (const w of BrowserWindow.getAllWindows()) {
    safeSend(w, "voice-changed", on);
  }
  return { ok: true, enabled: on };
});
// 语音输入：本地 ASR 转写（面板 🎤 → Float32Array → 文本）
// 关键：ASR 推理跑在 worker 线程（lib/speech-worker.ts）——WASM/ONNX 推理是同步计算，
// 放主进程会冻结整个 Electron 应用（历史卡顿根因）。worker 常驻，模型只加载一次。
let asrWorker: Worker | null = null;
let asrSeq = 0;
const asrPending = new Map<number, AsrPending>(); // id → {resolve, reject}

function getAsrWorker(): Worker {
  if (asrWorker) return asrWorker;
  const w = new Worker(path.join(__dirname, "..", "lib", "speech-worker.ts"));
  w.on("message", (m: AsrWorkerMessage) => {
    const p = m?.id !== undefined ? asrPending.get(m.id) : undefined;
    if (!p) return;
    asrPending.delete(m.id as number);
    if (m.ok) p.resolve({ ok: true, text: m.text || "" });
    else p.reject(new Error(m.error || "识别失败"));
  });
  w.on("error", (err: Error) => {
    console.error("[speech-worker] 异常:", eMsg(err));
    failAllPending("语音识别进程异常，请重试");
    w.terminate().catch(() => {});
  });
  w.on("exit", (code) => {
    asrWorker = null;
    if (code !== 0) failAllPending("语音识别进程已退出，请重试");
  });
  asrWorker = w;
  return w;
}

function failAllPending(msg: string): void {
  if (!asrPending.size) return;
  for (const [, p] of asrPending) p.reject(new Error(msg));
  asrPending.clear();
}

safeHandle("speech:transcribe", async (_e, { audio }: { audio?: unknown }) => {
  try {
    if (!audio || !(audio instanceof Float32Array) || audio.length < 1600) {
      console.log("[speech] 拒绝音频:", audio ? `${(audio as Float32Array).constructor?.name} len=${(audio as Float32Array).length}` : "null");
      return { ok: false, error: "音频数据无效（过短或格式错误）" };
    }
    console.log(`[speech] 收到音频 ${audio.length} 采样（${(audio.length / 16000).toFixed(1)}s）`);
    // 诊断落盘（MIANSHI_KEEP_ASR_AUDIO=1）：真实录音问题（口音/语速/噪声/串句）无法用合成音频复现，
    // 留下"送 ASR 的原始 PCM + 识别结果"才能定位。默认关闭（录音属隐私）；在 transfer 前拷贝（buffer 会转移给 worker）
    const debugPcm = ASR_DEBUG ? audio.slice() : null;
    const worker = getAsrWorker();
    const id = ++asrSeq;
    const result = await new Promise<AsrResult>((resolve, reject) => {
      asrPending.set(id, { resolve, reject });
      // transfer 零拷贝；audio.buffer 是结构化克隆后的独立副本，转移安全
      // 断言说明：Float32Array 的 buffer 类型是 ArrayBufferLike，而 postMessage 的 transfer 列表要求 Transferable
      // （运行时它就是 ArrayBuffer）——不改变转移行为
      const buf = audio.buffer as ArrayBuffer;
      try {
        worker.postMessage({ id, audio: buf }, [buf]);
      } catch (err) {
        // postMessage 失败（如 worker 已退出）→ 清 pending，避免 promise 永久悬挂
        asrPending.delete(id);
        reject(err);
      }
    });
    if (!result?.ok) throw new Error(result?.error || "识别失败");
    console.log(`[speech] 转写成功: ${String(result.text || "").slice(0, 60)}`);
    if (debugPcm) saveAsrDebug(debugPcm, result);
    return { ok: true, text: result.text || "" };
  } catch (err) {
    console.error("[speech] 转写异常:", eMsg(err));
    return { ok: false, error: eMsg(err).slice(0, 120) };
  }
});

// ASR 诊断样本落盘（MIANSHI_KEEP_ASR_AUDIO=1 时启用）：data/asr-debug/<ts>.wav + .txt（+ .json 元信息）
const ASR_DEBUG = process.env.MIANSHI_KEEP_ASR_AUDIO === "1";
function saveAsrDebug(pcm: Float32Array, result: AsrResult): void {
  try {
    const dir = path.join(process.env.MIANSHI_DATA_DIR || path.join(__dirname, "..", "data"), "asr-debug");
    mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    writeFileSync(path.join(dir, `${ts}.wav`), wav16kBuffer(pcm));
    writeFileSync(path.join(dir, `${ts}.txt`), String(result?.text || ""), "utf8");
    writeFileSync(path.join(dir, `${ts}.json`), JSON.stringify({ secs: +(pcm.length / 16000).toFixed(2), peak: +pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0).toFixed(4), segments: result?.segments ?? 1 }, null, 2), "utf8");
    console.log(`[speech] 诊断样本已存: ${dir}\\${ts}.wav（${(pcm.length / 16000).toFixed(1)}s）`);
  } catch { /* 落盘失败不影响识别 */ }
}

/** Float32 PCM（16k mono）→ wav 16bit 字节（诊断用，零依赖） */
function wav16kBuffer(pcm: Float32Array): Buffer {
  const n = pcm.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767))), 44 + i * 2);
  }
  return buf;
}

// ASR 预热：启动 5s 后后台加载语音模型（worker 内，不占主进程），
// 用户第一次点 🎤 语音时无需再等模型加载（首次加载约 2-4s）
setTimeout(() => {
  try {
    const worker = getAsrWorker();
    const id = ++asrSeq;
    asrPending.set(id, { resolve: () => {}, reject: () => {} }); // 预热结果直接丢弃
    const warm = new Float32Array(1600); // 0.1s 静音，触发模型加载 + 一次解码
    worker.postMessage({ id, audio: warm.buffer }, [warm.buffer]);
  } catch { /* 预热失败不影响使用（首次调用会正常重试） */ }
}, 5000);

// 文档解析公共实现（简历解析 + 面经导入共用）：pdf/docx → 纯文本
// 原因：浏览器端 bare specifier import + CDN worker 不可靠（无网络/被墙即失败）
// data 是渲染层传来的二进制（结构化克隆后是 ArrayBuffer；也兼容 Uint8Array）→ 收成 unknown 后在入口归一化
// 解析结果（ok=false 时带 error；成功带 text + msg）
interface DocParseResult { ok: boolean; text?: string; error?: string; msg?: string }
function docBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(0);
}
async function parseDocFile(ext: string, data: unknown): Promise<DocParseResult> {
  if (ext === ".pdf") {
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { pathToFileURL } = await import("node:url");
    // 中文 PDF 需要 cmap 数据（CID 字体映射）；Node 端要求 file:// URL（含尾斜杠）
    const pdfjsRoot = path.join(import.meta.dirname, "..", "node_modules", "pdfjs-dist");
    // pdfjs 的 DocumentInitParameters 未声明 isEvalSupported（运行时仍接受；legacy 构建本来就不用 eval），
    // 故整袋初始化参数用真实类型断言（不是 any）——单一处，逻辑与取值完全不变
    const pdf = await getDocument({
      data: docBytes(data),
      cMapUrl: pathToFileURL(path.join(pdfjsRoot, "cmaps") + path.sep).toString(),
      cMapPacked: true,
      standardFontDataUrl: pathToFileURL(path.join(pdfjsRoot, "standard_fonts") + path.sep).toString(),
      useWorkerFetch: false,
      isEvalSupported: false,
      disableFontFace: true,
    } as Parameters<typeof getDocument>[0]).promise;
    const pages: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      // TextMarkedContent 没有 str（仅标记），TextItem 才有 → 用 in 收窄，语义与原 String(it.str || "") 一致
      pages.push(content.items.map((it) => ("str" in it && typeof it.str === "string" ? it.str : "")).filter(Boolean).join(" "));
    }
    const text = pages.join("\n").trim();
    if (!text) return { ok: false, error: "PDF 没有可提取文本，可能是图片型 PDF，请复制文本粘贴" };
    return { ok: true, text, msg: `已解析 PDF（${pdf.numPages} 页）` };
  }
  if (ext === ".docx") {
    const mammoth = (await import("mammoth")).default;
    const bytes = docBytes(data);
    // 传字节视图的 backing buffer + 偏移/长度（与原来 Buffer.from(Uint8Array) 的取值一致：同样只覆盖该视图区间）
    const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    const text = (result.value || "").trim();
    if (!text) return { ok: false, error: "Word 文件中没有可分析文本" };
    return { ok: true, text, msg: "已解析 Word 文档" };
  }
  return { ok: false, error: "unsupported" };
}

// 简历文件解析（PDF/docx）：Node 端本地解析
safeHandle("resume:parse-file", async (_e, { name, data }: { name?: unknown; data?: unknown }) => {
  const n = String(name || "");
  const ext = n.slice(n.lastIndexOf(".")).toLowerCase();
  try {
    return await parseDocFile(ext, data);
  } catch (err) {
    return { ok: false, error: `解析失败: ${eMsg(err).slice(0, 120)}` };
  }
});

// 面经导入文档解析：md/txt/html/docx/pdf → 纯文本（面板「📥 导入面经」用）
safeHandle("import:parse-file", async (_e, { name, data }: { name?: unknown; data?: unknown }) => {
  const n = String(name || "");
  const ext = n.slice(n.lastIndexOf(".")).toLowerCase();
  const bytes = docBytes(data);
  try {
    if (ext === ".md" || ext === ".txt") {
      const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8").trim();
      if (!text) return { ok: false, error: "文件内容为空" };
      return { ok: true, text, msg: `已读取 ${ext} 文档` };
    }
    if (ext === ".html" || ext === ".htm") {
      const html = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) return { ok: false, error: "HTML 中没有可提取的文本内容" };
      return { ok: true, text, msg: "已提取 HTML 正文文本" };
    }
    const r = await parseDocFile(ext, bytes);
    if (r.ok) return r;
    return { ok: false, error: `暂不支持 ${ext || "未知"} 格式（支持 md/txt/html/docx/pdf）` };
  } catch (err) {
    return { ok: false, error: `解析失败: ${eMsg(err).slice(0, 120)}` };
  }
});

safeHandle("window:speak", async (_e, { text }: { text?: unknown }) => {
  if (!text || !String(text).trim()) return { ok: false };
  // 全部日语预设：按文本关键词匹配语音包场景 → 播日语 wav；未命中播 ack 通用应答
  // 不做任何实时 TTS 合成（内容对不上且开销大）
  try {
    const tts = await getTtsEdge();
    if (tts) {
      const r = await tts.speak(String(text));
      if (r.ok) return { ok: true, engine: "voicepack", scene: r.scene };
      return { ok: false, error: r.error };
    }
  } catch { /* ignore */ }
  return { ok: false };
});

// ---------- 实时语音（GPT-SoVITS 本地服务 :8900；渲染层 speech-queue 调度） ----------
// 两阶段流水线：tts:synth 准备音频（预设命中→返回资产路径；未命中→合成写临时文件）→ tts:play-file 播放（播完 resolve）
// 渲染层在播放当前句时预取下一句（合成与播放重叠，掩盖合成延迟）
let ttsPlayingProc: ChildProcess | null = null;
safeHandle("tts:synth", async (_e, { text }: { text?: unknown }) => {
  const clean = String(text || "").trim().slice(0, 60);
  if (!clean) return { ok: false, error: "empty" };
  try {
    const tts = await getTtsEdge();
    if (tts) {
      const p = await tts.presetFile(clean); // 预设命中返回文件路径（不播放）
      if (p.mode === "preset") return { ok: true, kind: "preset", path: p.path, scene: p.scene };
    }
    const ttsPort = Number(process.env.MIANSHI_TTS_PORT) || 8900;
    // 鉴权头配套：tts-server 支持 MIANSHI_TTS_TOKEN；此前这里不带 Authorization，设了 token 的部署合成会 401
    const ttsToken = process.env.MIANSHI_TTS_TOKEN || "";
    const res = await fetch(`http://127.0.0.1:${ttsPort}/api/tts/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(ttsToken ? { Authorization: `Bearer ${ttsToken}` } : {}) },
      body: JSON.stringify({ text: clean }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 503) return { ok: false, error: "tts not ready" };
    if (!res.ok) return { ok: false, error: `tts http ${res.status}` };
    const data = await res.json();
    const { writeFileSync: wfs } = await import("node:fs");
    const tmp = path.join(app.getPath("temp"), `mashiro-tts-${Date.now()}.wav`);
    wfs(tmp, Buffer.from(data.wav, "base64"));
    return { ok: true, kind: "wav", path: tmp, ms: data.ms };
  } catch (err) {
    return { ok: false, error: eMsg(err).slice(0, 120) };
  }
});
safeHandle("tts:play-file", async (_e, { path: wavPath }: { path?: unknown }) => {
  if (!wavPath || !String(wavPath).trim()) return { ok: false, error: "no path" };
  try {
    const vp: VoicePackModule = await import("./voice-pack.mjs");
    const ffplay = vp.resolveFfplay();
    // 路径白名单（安全工单）：只接受①语音包预设文件（VOICE_DIR 内）②tts:synth 刚写入系统临时目录的
    // mashiro-tts-<ts>.wav。渲染层可传任意字符串 → 不能把任意本地文件交给 ffplay 解析。
    const abs = path.resolve(String(wavPath));
    const isSynthTmp = path.dirname(abs).toLowerCase() === path.resolve(app.getPath("temp")).toLowerCase()
      && /^mashiro-tts-\d+\.wav$/.test(path.basename(abs));
    const presetDir = path.resolve(vp.VOICE_DIR);
    const inPresetDir = path.dirname(abs).toLowerCase().startsWith(presetDir.toLowerCase() + path.sep);
    if (!isSynthTmp && !inPresetDir) return { ok: false, error: "路径不在允许范围" };
    // ffplay 不可用（resolveFfplay 返回 false）→ 明确报错，别把 false 当命令传给 spawn（同步抛错走 catch，日志里看不出根因）
    if (!ffplay) return { ok: false, error: "ffplay 不可用（可设 FFPLAY_PATH 指定路径）" };
    await new Promise<void>((resolve) => {
      const proc = safeSpawn(ffplay, ["-nodisp", "-autoexit", "-volume", "80", abs], { stdio: "ignore" });
      ttsPlayingProc = proc;
      const done = () => { ttsPlayingProc = null; resolve(); };
      // safeSpawn 失败（返回 null）时原实现会在 proc.on 上抛 TypeError 走 catch——这里显式判空，
      // 返回同样的"没有进程可播"结果（行为等价：原来也是立刻 reject 到 catch 分支）
      if (!proc) return done();
      proc.on("close", done);
      proc.on("error", done);
    });
    // 合成临时文件播完即删（预设资产路径不删）
    if (isSynthTmp) {
      try { const { unlinkSync } = await import("node:fs"); unlinkSync(abs); } catch { /* ignore */ }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: eMsg(err).slice(0, 120) };
  }
});
safeHandle("tts:speak-stop", () => {
  if (ttsPlayingProc) { try { ttsPlayingProc.kill(); } catch { /* ignore */ } ttsPlayingProc = null; }
  return { ok: true };
});

// ---------- 桌宠形象（Live2D 模型切换） ----------
// 模型枚举/持久化在 lib/mascot-models.mjs（纯函数可测）；主进程只做 IPC 与广播
safeHandle("mascot:models", async () => {
  const { scanMascotModels, getCurrentModel } = await import("../lib/mascot-models.ts");
  const list = scanMascotModels();
  return { ok: true, models: list, current: getCurrentModel(list) };
});

safeHandle("mascot:set-model", async (_e, { path: modelPath }: { path?: unknown }) => {
  try {
    const { scanMascotModels, saveCurrentModel } = await import("../lib/mascot-models.ts");
    const list = scanMascotModels();
    const match = list.find((m) => m.path === String(modelPath || ""));
    if (!match) return { ok: false, error: "模型不在本地列表中" };
    saveCurrentModel(match.path);
    // 广播到桌宠窗口 → app.js 重载模型（面板切换后立即生效）
    safeSend(win, "mascot-model-changed", { path: match.path, name: match.name });
    buildTrayMenu(); // 同步托盘换肤菜单勾选
    return { ok: true, model: match };
  } catch (err) {
    return { ok: false, error: eMsg(err) };
  }
});

// 渲染层模型加载完成后，通知主进程显示桌宠窗口（尺寸已固定锁定）
safeHandle("window:fit", async () => {
  const w = win; // 本地收窄（回调内不再可能为 null；语义不变——原实现每次重新读全局 win）
  if (!w) return { ok: false };
  if (mascotHidden) return { ok: true }; // 面板打开中，不显示桌宠
  const firstShow = !fitReceived;
  fitReceived = true;
  w.showInactive(); // 不抢焦点（避免透明窗口 isFocused 永久 true 导致全屏不隐藏）
  if (!firstShow) return { ok: true }; // 仅首次显示时校正位置，之后不强制拉回（用户已拖动的不要再弹回）
  // show 后延迟强制拉回一次（透明窗口 show 时 DWM 可能调整）
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    const { workArea } = screen.getPrimaryDisplay();
    const expectX = workArea.x + workArea.width - 220 - 12;
    const expectY = workArea.y + workArea.height - 360 - 12;
    // 若用户在延迟期内已拖动，则不强制复位
    const [cx, cy] = win.getPosition();
    if (Math.abs(cx - expectX) > 2 || Math.abs(cy - expectY) > 2) return;
    win.setBounds({ x: expectX, y: expectY, width: 220, height: 360 });
    win.setMinimumSize(220, 360);
    win.setMaximumSize(220, 360);
  }, 1200);
  return { ok: true };
});

// ---------- 独立面板窗口（学习清单/模拟面试/对话/产出） ----------
// React 版面板（渲染层可替换性验证）：同一 preload IPC 桥 + 同一 API 层，只换渲染层
// 原生版=性能对照（零依赖启动快）；React 版=产品化可维护性重写核心交互（模拟面试）
let reactPanelWin: BrowserWindow | null = null;
function createReactPanelWindow(): BrowserWindow {
  if (reactPanelWin && !reactPanelWin.isDestroyed()) {
    reactPanelWin.show();
    reactPanelWin.focus();
    return reactPanelWin;
  }
  const { workArea } = screen.getPrimaryDisplay();
  const W = Math.min(720, Math.round(workArea.width * 0.9));
  const H = Math.min(800, Math.round(workArea.height * 0.9));
  const x = Math.round(workArea.x + (workArea.width - W) / 2);
  const y = Math.round(workArea.y + (workArea.height - H) / 2);
  reactPanelWin = new BrowserWindow({
    width: W,
    height: H,
    x,
    y,
    minWidth: 480,
    minHeight: 600,
    title: "真白",
    backgroundColor: "#171322",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"), // 同一 IPC 桥：74 方法 + SSE 流
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--panel-window=1`],
    },
  });
  reactPanelWin.loadFile(path.join(__dirname, "renderer", "panel-react", "dist", "index.html"));
  registerWindow(reactPanelWin); // 安全工单 S4
  reactPanelWin.on("closed", () => { reactPanelWin = null; });
  return reactPanelWin;
}

// Vue 版复习卡窗口（渲染层可替换性验证 #2）：同一 preload IPC 桥 + 同一 API 层（reviewDue/reviewSubmit）
// 与 React 版同模式：独立窗口 + 单例 + 托盘一键切换；主面板 tab-review 保持原生复习 UI 独占
let vueReviewWin: BrowserWindow | null = null;
function createVueReviewWindow(): BrowserWindow {
  if (vueReviewWin && !vueReviewWin.isDestroyed()) {
    vueReviewWin.show();
    vueReviewWin.focus();
    return vueReviewWin;
  }
  const { workArea } = screen.getPrimaryDisplay();
  const W = Math.min(560, Math.round(workArea.width * 0.8));
  const H = Math.min(720, Math.round(workArea.height * 0.85));
  const x = Math.round(workArea.x + (workArea.width - W) / 2);
  const y = Math.round(workArea.y + (workArea.height - H) / 2);
  vueReviewWin = new BrowserWindow({
    width: W,
    height: H,
    x,
    y,
    minWidth: 420,
    minHeight: 520,
    title: "真白",
    backgroundColor: "#171322",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"), // 同一 IPC 桥
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--panel-window=1`],
    },
  });
  vueReviewWin.loadFile(path.join(__dirname, "renderer", "panel-vue-review", "dist", "index.html"));
  registerWindow(vueReviewWin); // 安全工单 S4
  vueReviewWin.on("closed", () => { vueReviewWin = null; });
  return vueReviewWin;
}

function createPanelWindow() {
  if (panelWin && !panelWin.isDestroyed()) {
    panelWin.show();
    panelWin.focus();
    // 面板显示时隐藏桌宠（避免遮挡）
    hideMascot();
    return;
  }
  const { workArea } = screen.getPrimaryDisplay();
  // 面板尺寸：宽 560 适合模拟面试（问题+评分+回答并排），高 720 内容不挤
  // 上限不超过屏幕 90%，小屏自动缩小
  let W = Math.min(560, Math.round(workArea.width * 0.9));
  let H = Math.min(720, Math.round(workArea.height * 0.9));
  // 屏幕居中
  let x = Math.round(workArea.x + (workArea.width - W) / 2);
  let y = Math.round(workArea.y + (workArea.height - H) / 2);
  // 恢复上次保存的面板位置/尺寸（校验在屏内，避免恢复到屏幕外）
  const savedPanel = readWindowState().panel;
  if (savedPanel && Number.isFinite(savedPanel.x) && Number.isFinite(savedPanel.y) &&
      Number.isFinite(savedPanel.width) && Number.isFinite(savedPanel.height) &&
      isOnScreen(savedPanel.x as number, savedPanel.y as number, savedPanel.width as number, savedPanel.height as number)) {
    // 断言说明：Number.isFinite 已保证四个字段是有限 number（Partial 的宽类型需要一次显式收窄），语义不变
    x = Math.round(savedPanel.x as number);
    y = Math.round(savedPanel.y as number);
    W = Math.round(savedPanel.width as number);
    H = Math.round(savedPanel.height as number);
  }
  panelWin = new BrowserWindow({
    width: W,
    height: H,
    x,
    y,
    minWidth: 420,
    minHeight: 560,
    title: "真白",
    backgroundColor: "#171322",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // 渲染进程沙箱
      additionalArguments: [
        `--model-path=${path.join(ROOT, "node_modules", "live2d-widget-model-mashiro-zamp", "assets", "model", "Sakurasou", "mashiro", "ryoufuku.model.json")}`,
        `--panel-window=1`,
      ],
    },
  });
  panelWin.loadFile(path.join(__dirname, "renderer", "panel.html"));
  registerWindow(panelWin); // 安全工单 S4
  const pWin = panelWin; // 本地收窄：回调内固定引用刚创建的窗口（原实现每次读全局，此处窗口尚未被替换，语义等价）
  pWin.webContents.on("console-message", (e, level, message) => {
    console.log(`[panel] ${message}`);
  });
  // 面板位置/尺寸持久化：移动/缩放后防抖保存
  const trackPanelBounds = () => {
    try {
      const [px, py] = pWin.getPosition();
      const [pw, ph] = pWin.getSize();
      panelState = { x: px, y: py, width: pw, height: ph };
      scheduleSaveWindowState();
    } catch { /* ignore */ }
  };
  pWin.on("moved", trackPanelBounds);
  pWin.on("resized", trackPanelBounds);
  pWin.on("closed", () => {
    panelWin = null;
    showMascot(); // 面板被关闭 → 恢复桌宠
  });
  // 面板显示时隐藏桌宠（避免遮挡）
  hideMascot();
}

let mascotHidden = false; // 面板打开时桌宠被隐藏（全屏检测跳过恢复）

// 隐藏桌宠（面板打开时调用）——置 mascotHidden 标记，防止全屏检测定时器弹回来
function hideMascot() {
  if (win && !win.isDestroyed()) {
    // 双保险：窗口隐藏 + 强制鼠标穿透（即使未隐藏成功也不挡面板操作）
    try { win.setIgnoreMouseEvents(true, { forward: true }); } catch { /* ignore */ }
    if (win.isVisible()) {
      win.hide();
      console.log("[kanban] 面板打开，桌宠隐藏");
    }
  }
  mascotHidden = true;
}

// 恢复桌宠显示（面板关闭/隐藏时调用）
function showMascot() {
  mascotHidden = false;
  if (win && !win.isDestroyed() && !win.isVisible()) {
    win.showInactive(); // 不抢焦点
    console.log("[kanban] 面板关闭，桌宠恢复");
  }
}

// 面板窗口开关（角色点击/托盘触发）
safeHandle("window:toggle-panel", () => {
  const p = panelWin; // 本地收窄（回调内不再可能为 null）
  if (p && !p.isDestroyed() && p.isVisible()) {
    p.hide();
    showMascot(); // 面板关闭 → 恢复桌宠
  } else {
    createPanelWindow();
  }
  return { ok: true };
});

// 鼠标穿透：透明区域不拦截点击，角色区域可交互
// ignore=true → 窗口忽略鼠标事件（forward 让 renderer 仍能收到 mousemove 用于检测）
safeHandle("window:set-ignore", (_e, { ignore }: { ignore?: unknown }) => {
  if (!win || win.isDestroyed()) return { ok: false };
  win.setIgnoreMouseEvents(!!ignore, { forward: true });
  return { ok: true };
});

// 拖拽：用 setBounds 同时指定固定尺寸（setPosition 只给位置会让 DWM 重新计算尺寸导致漂移；
// setBounds 完整指定位置+尺寸，从根源避免透明窗口漂移）
safeHandle("window:move", (_e, { x, y }: { x?: unknown; y?: unknown }) => {
  if (!win) return { ok: false };
  win.setBounds({ x: Math.round(Number(x)), y: Math.round(Number(y)), width: 220, height: 360 });
  return { ok: true };
});

// ---------- 全屏检测：全屏应用（游戏/视频）时隐藏桌宠，其余情况保持显示 ----------
// 用 koffi FFI 直调 Win32（毫秒级，替代慢速 PowerShell）
import { detectForegroundSync, getForegroundInfo } from "./foreground.mjs";

function detectForeground(): Promise<string> {
  return new Promise((resolve) => {
    resolve(detectForegroundSync());
  });
}

let _panelOpen = false; // 渲染层上报：面板是否打开（打开时强制显示）
let expressionForeground = "normal"; // 前台类型；全屏/作答/专注时合并非紧急轻提示
safeHandle("window:panel-state", (_e, { open }: { open?: unknown }) => {
  _panelOpen = !!open;
  return { ok: true };
});

let desktopScopeTimer: ReturnType<typeof setInterval> | null = null; // 全屏检测定时器（退出时清理——防窗口销毁后回调报 "Object has been destroyed"）
function startDesktopScopeCheck() {
  let checking = false;
  desktopScopeTimer = setInterval(async () => {
    if (!win || win.isDestroyed()) return;
    if (checking) return;
    checking = true;
    try {
      const fg = await detectForeground();
      expressionForeground = String(fg || "normal");
      // await 后窗口可能已销毁（退出/关闭竞态）——复检（修复：此前 await 后直接操作 win，
      // 退出时窗口销毁中 hide/showInactive 报 "Object has been destroyed"）
      if (!win || win.isDestroyed()) return;
      // 面板打开（mascotHidden）：桌宠保持隐藏，全屏检测不干预
      if (mascotHidden) {
        if (win.isVisible()) win.hide(); // 兜底：确保隐藏
        return;
      }
      // 显示条件：非全屏（桌面/普通窗口）或面板打开
      // 注意：不用 isFocused() 豁免——透明窗口焦点状态不可靠（fit 时曾 focus 后永远 true）
      // 用户点击桌宠时它自然成为前台窗口（fg=normal 小窗口），不会误隐藏
      const shouldShow = fg !== "fullscreen";
      if (shouldShow && !win.isVisible()) {
        win.showInactive();
        console.log("[kanban] 显示桌宠（前台:", fg + "）");
      } else if (!shouldShow && win.isVisible()) {
        win.hide();
        console.log("[kanban] 全屏应用，隐藏桌宠");
      }
    } catch (e) {
      console.log("[kanban] 检测异常:", eMsg(e));
    } finally {
      checking = false;
    }
  }, 1000);
}

// ---------- 专注监督（番茄钟）：陪伴 + 分心应用检测 + 气泡/语音提醒 ----------
// 轮询 widget /api/focus/status（每 5 秒）：专注中检测前台窗口标题，命中黑名单 → 记录分心 + 真白提醒
// 状态跃迁：开始 → focus-start 气泡；完成结束 → focus-done 气泡（"监督"核心价值）
const FOCUS_NUDGE_COOLDOWN = 3 * 60 * 1000; // 分心提醒冷却（3 分钟，防骚扰）

let focusBlacklist: string[] = [];          // 分心黑名单（从 widget 拉取缓存）
let focusWhitelist: string[] = [];          // 白名单（命中不报分心；如 IDE/浏览器）
let focusPrevPhase: string | null = null;   // 上一次专注阶段（null=首轮，跳过跃迁判断）
let focusLastNudge = 0;                     // 上次分心提醒时间戳
let focusLastNudgeSession: number | string | null = null; // 分心提醒冷却所属会话 id（新会话重置冷却）
let focusEncourageSession: number | string | null = null; // 中途鼓励所属会话 id
let focusLastEncourage = 0;       // 上次中途鼓励时间戳

// 广播 pet-say 到所有窗口（桌宠 app.js 订阅显示气泡 + 播语音；面板未订阅则忽略）
function petSay(text: string, scene?: string): void {
  for (const w of BrowserWindow.getAllWindows()) {
    safeSend(w, "pet-say", { text, scene });
  }
}

/** 完整表达事件：带稳定 ID / 目标 / 动作，气泡可直接「查看会话 / 稍后」 */
function petSayEvent(ev: {
  text?: unknown; scene?: unknown; id?: string; level?: string;
  targetType?: string; targetId?: string; actions?: Array<{ action: string; label: string }>;
}): void {
  const payload = {
    text: String(ev.text || ""), scene: String(ev.scene || "default"), id: String(ev.id || ""),
    level: String(ev.level || "bubble"), targetType: String(ev.targetType || ""),
    targetId: String(ev.targetId || ""), actions: Array.isArray(ev.actions) ? ev.actions : [],
  };
  for (const w of BrowserWindow.getAllWindows()) safeSend(w, "pet-say", payload);
}

async function fetchFocusBlacklist(): Promise<void> {
  try {
    const res = await widgetFetch(`${WIDGET_URL}/api/focus/blacklist`);
    const j = await res.json();
    if (j?.ok) {
      if (Array.isArray(j.blacklist)) focusBlacklist = j.blacklist;
      if (Array.isArray(j.whitelist)) focusWhitelist = j.whitelist;
    }
  } catch { /* widget 未启动忽略 */ }
}

async function checkFocusSupervision(): Promise<void> {
  let status: FocusStatusPayload | null = null;
  try {
    const res = await widgetFetch(`${WIDGET_URL}/api/focus/status`);
    status = await res.json();
  } catch { /* widget 未启动忽略 */ }
  if (!status || status.ok === false) return;

  const phase: string = status.phase || (status.active ? "focusing" : "idle");
  const prev = focusPrevPhase;
  focusPrevPhase = phase;

  // 黑名单/白名单懒加载（首次成功拿到后缓存；每 5 分钟刷新一次由独立定时器兜底）
  if (!focusBlacklist.length && !focusWhitelist.length) await fetchFocusBlacklist();

  // 状态跃迁：开始专注 / 专注完成进休息 / 休息结束可下一轮
  if (prev === null) return; // 首轮仅记录，避免启动时误触发问候
  if (phase === "focusing" && prev !== "focusing") {
    petSay("集中して。真白も一緒にいるよ。", "focus-start");
  } else if (phase === "resting" && prev !== "resting") {
    petSay("お疲れさま。5 分休憩しよう。", "focus-done");
  } else if (phase === "idle" && prev === "resting" && status.restDone) {
    petSay("休憩完了。次のラウンド、始める？", "rest-done");
  }

  if (phase !== "focusing") return;

  // 专注中途鼓励（每 10 分钟一次）
  const now = Date.now();
  const sessionId = status.sessionId ?? null;
  if (sessionId !== focusEncourageSession) {
    focusEncourageSession = sessionId;
    focusLastEncourage = now; // 新会话从此刻起算：首次鼓励在专注满 10 分钟后才触发
  }
  if (now - focusLastEncourage >= 10 * 60 * 1000) {
    focusLastEncourage = now;
    petSay("いい調子。続けよう。", "focus-encourage");
  }

  // 专注中：检测前台窗口是否命中分心黑名单（标题/进程名；白名单优先）
  let fg = { title: "", processName: "" };
  try { fg = getForegroundInfo(); } catch { /* 检测失败跳过 */ }
  if (!fg.title && !fg.processName) return;
  const { isDistracting } = await import("../lib/focus.mjs");
  const hit = isDistracting(fg, focusBlacklist, focusWhitelist);
  if (!hit.distracting) return;

  // 冷却：同一会话内 3 分钟只提醒一次；新会话重置
  if (sessionId !== focusLastNudgeSession) {
    focusLastNudgeSession = sessionId;
    focusLastNudge = 0;
  }
  if (now - focusLastNudge < FOCUS_NUDGE_COOLDOWN) return;
  focusLastNudge = now;

  // 记录分心 + 真白提醒
  widgetFetch(`${WIDGET_URL}/api/focus/distract`, { method: "POST" }).catch(() => {});
  petSay("集中して。", "focus-nudge");
}

function startFocusSupervision(): void {
  fetchFocusBlacklist(); // 启动即拉一次黑名单
  setInterval(checkFocusSupervision, 5000);
  setInterval(fetchFocusBlacklist, 5 * 60 * 1000); // 每 5 分钟刷新黑名单（面板改黑名单后生效）
}

// ---------- widget 鉴权：给面板/桌宠对 8899 的请求注入 Bearer token ----------
// 核心逻辑抽到 lib/widget-auth.ts（纯函数、可单测）：token 轮询 / 注入判断 / fetch 包装 / 健康探测 URL。
// 主进程这里只保留 Electron 相关的 session API 绑定与 token 变量。
let widgetToken = "";
async function loadWidgetToken() {
  const tokenFile = path.join(process.env.MIANSHI_DATA_DIR || path.join(ROOT, "data"), "widget-token.json");
  // widget 冷启动要 15-30s 才写 token 文件 → 持续轮询直到读到（不能 10s 放弃，
  // 否则面板所有请求永远 401，学习清单/复习/对话全部加载不出来）
  widgetToken = await loadTokenFromFile(tokenFile);
  console.log("[kanban] widget token 已加载");
}
function registerWidgetAuth() {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    if (shouldInjectAuth(details.url || "", widgetToken)) {
      details.requestHeaders["Authorization"] = "Bearer " + widgetToken;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
}

// 主进程 fetch widget 的统一包装：自动附 Bearer token，并统一按**权威端口**取址。
//
// 2026-10-17 修复（跨层矛盾）：`WIDGET_URL` 是 lib/widget-auth.ts 里按 config 单点端口(8899)
// 算出的**常量**，而 widget 实际监听端口在 EADDRINUSE 时会 +1/+2，并把真实端口写进
// widget-port.json；渲染层（IPC widget:api-base）读该文件，主进程却一直用常量 →
// **同一个应用里两条链路指向不同端口**。叠加 tests 曾经用随机端口覆盖真实
// data/widget-port.json，面板就被指到死端口（这正是"测试污染生产数据"能造成实际伤害的路径）。
// 现在 widgetFetch 把目标 origin 重写到权威端口，13 处调用点无需改动即一致。
function resolveWidgetBase(): string {
  try {
    // 与 widget:api-base / 打包模式同一落点（main.ts 顶部已设 MIANSHI_DATA_DIR）
    const portFile = path.join(process.env.MIANSHI_DATA_DIR || path.join(ROOT, "data"), "widget-port.json");
    if (existsSync(portFile)) {
      const j = JSON.parse(readFileSync(portFile, "utf8")) as { port?: unknown };
      if (j && Number.isInteger(j.port) && (j.port as number) > 0) {
        return `http://127.0.0.1:${j.port as number}`;
      }
    }
  } catch { /* 端口文件缺失/损坏 → 回退 config 端口 */ }
  return WIDGET_URL;
}

function widgetFetch(url: string, opts: RequestInit = {}): Promise<Response> {
  // 把指向默认端口的 URL 重写到权威端口（保留 path/query）
  let target = url;
  try {
    const base = resolveWidgetBase();
    if (base !== WIDGET_URL && url.startsWith(WIDGET_URL)) {
      target = base + url.slice(WIDGET_URL.length);
    }
  } catch { /* 解析失败按原 URL 走 */ }
  // widgetFetchFactory 的 opts 形参是 { headers?: Record<string,string> } & Record<string, unknown>
  // （比 RequestInit 宽松，方法/body 等字段按 unknown 透传）→ 传参处做一次显式断言，运行期取值与原来完全一致
  return widgetFetchFactory(widgetToken, fetch)(target, opts as { headers?: Record<string, string> } & Record<string, unknown>);
}

// ---------- 事件驱动表达轮询（companion-poller 接线，B6 选 b） ----------
// 2s 拉 widget /api/pet-events（事件内核表达队列，仅非空才返回数据）→ petSay 气泡+语音。
// widget 未就绪时 tick 静默重试（不崩溃）；MIANSHI_AUTONOMY=off 时内部直接不启动。
// 注：widgetFetch 需要完整 URL，这里适配 companion-poller 的相对路径调用。
const quietHours = (() => {
  const raw = process.env.MIANSHI_QUIET_HOURS || "";
  const m = raw.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return undefined;
  const start = Math.max(0, Math.min(23, Number(m[1])));
  const end = Math.max(0, Math.min(23, Number(m[2])));
  return [start, end] as [number, number];
})();
const _companionPoller = startCompanionPoller({
  widgetFetch: (path) => widgetFetch(`${WIDGET_URL}${path}`),
  petSay,
  petSayEvent,
  quietHours,
  // 全屏 / 专注作答时合并非紧急提示（用户订阅的会话仍可在面板里查看）
  shouldSuppress: () => expressionForeground === "fullscreen" || focusPrevPhase === "focus",
});

// ---------- Web 权限策略（安全工单：最小权限） ----------
// 未设置处理器时 Electron 默认放行全部 Web 权限请求（摄像头/麦克风/定位/通知/剪贴板/MIDI…）。
// 策略纯函数在 lib/electron-permission-policy.ts：仅对 KNOWN_WINDOWS 中登记的本应用页面
// 放行「音频采集（语音作答）」与「纯文本剪贴板写入（复制命令）」，其余一律拒绝。
function registerPermissionPolicy(): void {
  const trusted = (wc: unknown): boolean => {
    try {
      const id = (wc as { id?: unknown } | null)?.id;
      return typeof id === "number" && KNOWN_WINDOWS.has(id);
    } catch { return false; }
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const d = (details || {}) as { mediaTypes?: string[]; requestingUrl?: string };
    callback(decidePermission(
      { permission, mediaTypes: d.mediaTypes, requestingUrl: d.requestingUrl },
      { trusted: trusted(wc) },
    ));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const d = (details || {}) as { mediaType?: string };
    return decidePermission(
      { permission, mediaTypes: d.mediaType ? [d.mediaType] : [], requestingUrl: requestingOrigin },
      { trusted: trusted(wc) },
    );
  });
}

// ---------- 生命周期 ----------
app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  registerPermissionPolicy();
  registerWidgetAuth();
  loadWidgetToken();
  widgetServer.ensure();
  setTimeout(createWindow, 800); // 等 widget 服务起来
  createTray();
  startDesktopScopeCheck();
  startFocusSupervision();
  initMusic(); // 🎵 音乐状态注入 + 启动自动播放
  // 渲染产物防呆：源码比 bundle 新 → 启动告警（避免"改了没生效"的困惑）
  setTimeout(() => {
    if (bundleStale(RENDERER_DIR, RENDERER_SRC)) {
      console.log("[renderer] ⚠️ 检测到 app.js/index.html/style.css 比 app.bundle.js 新——改动尚未生效！请重启桌宠（会自动重建）或运行 npm run build:renderer");
    }
  }, 1500);
  // 开发辅助：MIANSHI_OPEN_PANEL=1 时启动即打开面板（便于 UI 调试/自动化验证）
  if (process.env.MIANSHI_OPEN_PANEL === "1") {
    setTimeout(createPanelWindow, 1600);
  }
}).catch(() => { /* 单实例锁未获取时提前退出，ready 可能 reject，忽略 */ });

app.on("window-all-closed", () => {
  // 看板娘关窗口不退出（托盘常驻）
});

