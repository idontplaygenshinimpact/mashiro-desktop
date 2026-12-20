// Electron 与前端安全护栏测试（安全工单）：
// 1) 渲染层 Web 权限策略纯函数（lib/electron-permission-policy.ts）
// 2) 静态护栏：BrowserWindow 安全选项 / CSP 指令 / 权限处理器 / IPC 来源校验 / 常量时间鉴权
// 纯静态读取 + 纯函数，不启动 Electron、无网络。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decidePermission } from "../lib/electron-permission-policy.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const trusted = { trusted: true };

// ---------- 权限策略纯函数 ----------

test("decidePermission: 受信窗口音频采集 → 放行", () => {
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"], requestingUrl: "file:///D:/app/panel.html" }, trusted), true);
  assert.equal(decidePermission({ permission: "media", mediaTypes: [], requestingUrl: "http://127.0.0.1:8899/panel.html" }, trusted), true);
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"], requestingUrl: "http://localhost:8899/" }, trusted), true);
});

test("decidePermission: 摄像头 / 屏幕 / 混合类型 → 拒绝", () => {
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["video"], requestingUrl: "file:///panel.html" }, trusted), false);
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio", "video"], requestingUrl: "file:///panel.html" }, trusted), false);
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["unknown"], requestingUrl: "file:///panel.html" }, trusted), false);
});

test("decidePermission: 纯文本剪贴板写入 → 放行；其余权限 → 拒绝", () => {
  assert.equal(decidePermission({ permission: "clipboard-sanitized-write" }, trusted), true);
  for (const p of ["notifications", "geolocation", "midi", "midiSysex", "openExternal", "pointerLock", "fullscreen", "clipboard-read", "clipboard-write", "window-management", "speaker-selection", "mediaKeySystem", "unknown"]) {
    assert.equal(decidePermission({ permission: p }, trusted), false, `权限 ${p} 不应放行`);
  }
});

test("decidePermission: 非受信窗口一律拒绝（即使权限本身在白名单内）", () => {
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"] }, { trusted: false }), false);
  assert.equal(decidePermission({ permission: "clipboard-sanitized-write" }, { trusted: false }), false);
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"] }, null), false);
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"] }, undefined), false);
});

test("decidePermission: 非本应用来源（外部网页 / 未知 scheme）→ 拒绝", () => {
  for (const url of ["https://evil.example/", "http://192.168.1.5:8899/", "http://localhost.evil.com/", "data:text/html,x", "about:blank", "javascript:alert(1)"]) {
    assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"], requestingUrl: url }, trusted), false, `来源 ${url} 不应放行`);
  }
  // 空来源（未提供 requestingUrl）不做来源拒绝，交由 trusted 门禁兜底
  assert.equal(decidePermission({ permission: "media", mediaTypes: ["audio"] }, trusted), true);
});

// ---------- CSP 静态护栏 ----------

const CSP_PAGES = [
  "desktop/renderer/panel.html",
  "desktop/renderer/index.html",
  "desktop/renderer/panel-react/index.html",
  "desktop/renderer/panel-react/dist/index.html",
  "desktop/renderer/panel-vue-review/index.html",
  "desktop/renderer/panel-vue-review/dist/index.html",
];
const PANEL_PAGES = CSP_PAGES.filter((p) => !p.endsWith("renderer/index.html"));

function cspOf(rel) {
  const html = read(rel);
  const m = html.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/i);
  assert.ok(m, `${rel} 缺少 CSP meta`);
  return m[1];
}

test("CSP: 每个入口页均收紧 object-src / base-uri / form-action / frame-src，且脚本禁止内联", () => {
  for (const rel of CSP_PAGES) {
    const csp = cspOf(rel);
    assert.match(csp, /object-src 'none'/, `${rel} 缺 object-src 'none'`);
    assert.match(csp, /base-uri 'none'/, `${rel} 缺 base-uri 'none'`);
    assert.match(csp, /form-action 'none'/, `${rel} 缺 form-action 'none'`);
    assert.match(csp, /frame-src 'none'/, `${rel} 缺 frame-src 'none'`);
    const scriptSrc = csp.match(/script-src([^;]*)/)?.[1] || "";
    assert.ok(scriptSrc.includes("'self'"), `${rel} script-src 应含 'self'`);
    assert.ok(!scriptSrc.includes("'unsafe-inline'"), `${rel} script-src 不得含 'unsafe-inline'`);
    // 仅桌宠渲染层（PixiJS 生成 uniform 同步函数）允许 'unsafe-eval'
    if (rel.endsWith("renderer/index.html")) assert.ok(scriptSrc.includes("'unsafe-eval'"));
    else assert.ok(!scriptSrc.includes("'unsafe-eval'"), `${rel} script-src 不得含 'unsafe-eval'`);
  }
});

test("CSP: 三个面板均允许直连本机 widget 服务（127.0.0.1 / localhost）且不放开任意外网", () => {
  for (const rel of PANEL_PAGES) {
    const csp = cspOf(rel);
    const connect = csp.match(/connect-src([^;]*)/)?.[1] || "";
    assert.ok(connect.includes("http://127.0.0.1:*"), `${rel} connect-src 缺 http://127.0.0.1:*`);
    assert.ok(connect.includes("http://localhost:*"), `${rel} connect-src 缺 http://localhost:*`);
    assert.ok(!/connect-src[^;]*\*/.test(connect.replace(/127\.0\.0\.1:\*|localhost:\*/g, "")), `${rel} connect-src 不应含通配 *`);
    assert.ok(!/connect-src[^;]*https?:/.test(connect.replace(/http:\/\/(127\.0\.0\.1|localhost):\*/g, "")), `${rel} connect-src 不应放开非本机 http(s)`);
  }
});

test("CSP: React / Vue 面板源码入口与构建产物 dist 的 CSP 保持一致（防改一漏一）", () => {
  assert.equal(cspOf("desktop/renderer/panel-react/index.html"), cspOf("desktop/renderer/panel-react/dist/index.html"));
  assert.equal(cspOf("desktop/renderer/panel-vue-review/index.html"), cspOf("desktop/renderer/panel-vue-review/dist/index.html"));
});

// ---------- 主进程 / preload 静态护栏 ----------

const mainSrc = read("desktop/main.ts");

test("BrowserWindow: 每个窗口都显式启用 contextIsolation + sandbox，禁用 nodeIntegration", () => {
  const windows = (mainSrc.match(/new BrowserWindow\(/g) || []).length;
  const blocks = (mainSrc.match(/webPreferences:\s*\{/g) || []).length;
  assert.ok(windows >= 4, `应至少有 4 个窗口，实际 ${windows}`);
  assert.equal(blocks, windows, `webPreferences 块数（${blocks}）应等于窗口数（${windows}）`);
  const parts = mainSrc.split(/webPreferences:\s*\{/).slice(1);
  for (const part of parts) {
    const head = part.slice(0, 400);
    assert.match(head, /contextIsolation:\s*true/, "窗口缺 contextIsolation: true");
    assert.match(head, /nodeIntegration:\s*false/, "窗口缺 nodeIntegration: false");
    assert.match(head, /sandbox:\s*true/, "窗口缺 sandbox: true");
    assert.ok(!/webSecurity:\s*false/.test(head), "不得关闭 webSecurity");
    assert.ok(!/webviewTag:\s*true/.test(head), "不得开启 webviewTag");
    assert.ok(!/allowRunningInsecureContent:\s*true/.test(head), "不得允许混合内容");
  }
});

test("主进程: 只加载本地 file 页面，不 loadURL 远程内容", () => {
  assert.ok(!/\.loadURL\(/.test(mainSrc), "主进程不应 loadURL 远程页面");
  assert.ok((mainSrc.match(/\.loadFile\(/g) || []).length >= 4, "所有窗口都应 loadFile 本地页面");
});

test("主进程: 权限请求/检查处理器已注册，且委托给 decidePermission", () => {
  assert.ok(mainSrc.includes("setPermissionRequestHandler("), "缺少 setPermissionRequestHandler");
  assert.ok(mainSrc.includes("setPermissionCheckHandler("), "缺少 setPermissionCheckHandler");
  assert.ok(mainSrc.includes("decidePermission("), "权限处理器应调用 decidePermission");
  assert.ok(/app\.whenReady\(\)\.then\(\(\) => \{[\s\S]{0,200}registerPermissionPolicy\(\)/.test(mainSrc), "whenReady 内应先注册权限策略");
});

test("主进程: IPC 全量 sender 校验 + 外链/导航/内嵌 webview 拦截", () => {
  assert.ok(mainSrc.includes("KNOWN_WINDOWS.has(e.sender.id)"), "缺少 IPC sender 白名单校验");
  assert.ok(mainSrc.includes("setWindowOpenHandler("), "缺少 window.open 拦截");
  assert.ok(/action:\s*"deny"/.test(mainSrc), "window.open 应一律 deny");
  assert.ok(mainSrc.includes("will-navigate"), "缺少导航限制");
  assert.ok(mainSrc.includes("will-attach-webview"), "缺少 webview 附着拦截");
  const regs = (mainSrc.match(/registerWindow\(/g) || []).length;
  assert.ok(regs >= 4, `registerWindow 调用应覆盖全部窗口，实际 ${regs}`);
  // IPC 通道统一经 safeHandle 注册，不直接裸用 ipcMain.handle（避免绕过来源校验）
  const rawHandles = (mainSrc.match(/ipcMain\.handle\(/g) || []).length;
  assert.equal(rawHandles, 1, "仅 safeHandle 内部允许出现一次 ipcMain.handle");
});

test("preload: 仅通过 contextBridge 暴露白名单 API，不直接透出 ipcRenderer / require", () => {
  const preload = read("desktop/preload.js");
  assert.equal((preload.match(/exposeInMainWorld\(/g) || []).length, 1, "preload 只应暴露一个命名空间");
  assert.ok(preload.includes('exposeInMainWorld("kanban"'), "应暴露 kanban 命名空间");
  assert.ok(!/exposeInMainWorld\([^)]*ipcRenderer/.test(preload), "不得把 ipcRenderer 直接暴露给渲染层");
  assert.ok(!/\brequire\(\s*["'](node:)?(fs|child_process|http|net|os)["']\s*\)/.test(preload), "preload 不应引入高权限 Node 模块");
});

test("高权限 IPC: 文件/路径类参数有白名单（open-file 限 output/data；tts:play-file 限预设目录与合成临时 wav）", () => {
  // open-file：仅 output / data
  assert.ok(mainSrc.includes('path.join(ROOT, "output"), path.join(ROOT, "data")'), "open-file 白名单缺失");
  // tts:play-file：必须是预设语音包目录内文件或系统临时目录的 mashiro-tts-<ts>.wav
  assert.ok(mainSrc.includes("mashiro-tts-\\d+\\.wav"), "tts:play-file 缺合成临时文件名校验");
  assert.ok(mainSrc.includes("inPresetDir"), "tts:play-file 缺预设目录白名单");
  assert.ok(mainSrc.includes("路径不在允许范围"), "tts:play-file 缺拒绝分支");
  // mascot:set-model：只允许本地扫描列表内的模型
  assert.ok(mainSrc.includes("模型不在本地列表中"), "mascot:set-model 白名单缺失");
});

test("鉴权: 本地服务 Bearer 校验使用常量时间比较（widget-core / tts-server）", () => {
  const core = read("lib/widget-core.ts");
  assert.ok(core.includes("timingSafeEqual("), "checkBearerAuth 应使用 timingSafeEqual");
  assert.ok(!/=== `Bearer \$\{token\}`/.test(core), "不得再用 === 直接比较 token");
  const tts = read("bin/tts-server.mjs");
  assert.ok(tts.includes("timingSafeEqual("), "tts-server 鉴权应使用 timingSafeEqual");
});
