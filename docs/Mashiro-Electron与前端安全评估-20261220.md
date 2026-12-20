# Mashiro · Electron 与前端安全评估（2026-12-20）

> 范围：桌面主进程 / 渲染进程、IPC 与 preload、`webPreferences`、XSS、CSRF、CSP、点击劫持、鉴权模型（Cookie/Session/JWT/OAuth）。
> 口径：先列**现状事实**（带代码位置），再列**本轮已修复**，最后列**残余风险与未做项**。不用"已加固"这种笼统说法代替证据。

## 1. 结论摘要

| 维度 | 现状 | 判定 |
| --- | --- | --- |
| 进程隔离（contextIsolation / nodeIntegration / sandbox） | 全部 4 个 `BrowserWindow` 显式 `contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`，只 `loadFile` 本地页面 | ✅ 基线正确，本轮加静态护栏防回退 |
| IPC 与 preload | preload 仅 `contextBridge.exposeInMainWorld("kanban", …)` 一个命名空间；主进程 `safeHandle` 统一校验 sender ∈ `KNOWN_WINDOWS` | ✅ 已有；本轮补 `will-attach-webview` 拦截 + 文件类参数白名单补漏 |
| Web 权限（摄像头/麦克风/定位/通知…） | **未设置** `setPermissionRequestHandler` → Electron 默认放行全部权限申请 | ❌ **本轮修复**：仅放行受信窗口的音频采集与纯文本剪贴板写入 |
| CSP | 面板/桌宠 6 个入口 HTML 均有 `<meta>` CSP，`script-src` 无 `unsafe-inline`；但**缺** `object-src/base-uri/form-action/frame-src`；**React 面板缺 `connect-src`，实测导致本机 fetch 被拦** | ❌ **本轮修复**（含 1 个真实功能缺陷） |
| XSS | 渲染层约 **219 处** `innerHTML` 模板，LLM/抓取文本经 `esc`/`rdEsc` 先转义再拼结构；讲解 Markdown 先转义再做格式替换；无 iframe/object；`<script>` 被 CSP 拦 | 🟡 关键出口正确，但靠编码纪律而非机制；逐点改造未做 |
| CSRF | 本地 API 用 `Authorization: Bearer`（非 Cookie），跨站请求无法自动携带；CORS 白名单只认 `null`/本机 Origin | ✅ 不成立；本轮把 token 比较改为**常量时间** |
| 点击劫持 | `widget.mjs` 只回 JSON 不回 HTML；`card-sync` 的 HTML 已带 `frame-ancestors 'none'`；桌面窗口不被网页嵌入 | ✅ 无实际攻击面 |
| 鉴权（Cookie/Session/JWT/OAuth） | 本项目无 Web 登录体系：无 Cookie、无 Session、无 JWT、无 OAuth；模型 Key 为用户本地配置，由主进程出站调用 | ➖ 不适用；余额/Key 属本机同用户信任边界（见 §7） |

**核心判断**：Electron 进程边界这一层（`contextIsolation`、`sandbox`、IPC 来源校验、外链/导航拦截、本地服务 Bearer 鉴权）此前已经做对；真正缺的是**浏览器侧的权限门禁**、**CSP 的完整性**（并因此暴露了 React 面板连不上本机服务的功能 bug）、以及**高权限 IPC 的路径参数白名单有一处漏网**（`tts:play-file`）。这三类本轮全部修掉，并加了 15 条护栏测试锁住。

---

## 2. 进程模型与窗口安全（主进程 / 渲染进程）

**窗口清单（`desktop/main.ts`）**

| 窗口 | 入口 | webPreferences |
| --- | --- | --- |
| 桌宠形象窗 | `renderer/index.html` | `preload` + `contextIsolation:true` + `nodeIntegration:false` + `sandbox:true` |
| 主面板 | `renderer/panel.html` | 同上 |
| React 面板 | `renderer/panel-react/dist/index.html` | 同上 |
| Vue 复习面板 | `renderer/panel-vue-review/dist/index.html` | 同上 |

- 4 处 `new BrowserWindow` ↔ 4 处 `registerWindow(...)` ↔ 4 个 `webPreferences` 块，一一对应；全部 `loadFile`，全仓无 `.loadURL(...)`。
- 未出现 `webSecurity:false`、`webviewTag:true`、`allowRunningInsecureContent:true`、`enableRemoteModule`。
- 外链策略（`registerWindow`）：`setWindowOpenHandler` 一律 `{action:"deny"}`，仅 `https?://` 交给系统浏览器；`will-navigate` 只放行 `file://` 与本机 `http://127.0.0.1|localhost`，其余 `preventDefault` 后同样交给系统浏览器。
- 本轮新增：`will-attach-webview` 一律 `preventDefault`（纵深防御：即便未来误开 `webviewTag` 也不放行）。

**残余**：`will-navigate` 放行的是"任意 `127.0.0.1/localhost` URL"而非精确到 widget 源；本机 widget 服务只返回 JSON（无 HTML 响应，已 grep 核实），导航结果是无脚本的纯文本页面，风险低。收紧到精确源会牵扯本机端口回退与开发调试，留作后续项。

## 3. IPC 与 preload

- **preload（`desktop/preload.js`）**：只调用一次 `contextBridge.exposeInMainWorld("kanban", …)`，逐方法 `ipcRenderer.invoke`；流式接口用 `streamPromise` 封装。不暴露 `ipcRenderer` 本体，不 `require("fs"/"child_process")` 等高权限模块。渲染层拿不到 Node 能力，只能调用白名单内的方法。
- **sender 校验**：所有通道经 `safeHandle` 注册，内部校验 `KNOWN_WINDOWS.has(e.sender.id)`，非本应用登记的窗口一律抛"IPC 来源非法"；全文件 `ipcMain.handle(` 只出现在 `safeHandle` 内 1 处。窗口销毁时从集合移除，并有 `safeSend` 做销毁竞态防护。
- **参数侧**（本轮补漏）：
  - `window:open-file`：已有目录白名单（`ROOT/output`、`ROOT/data`，大小写归一化 + `path.sep` 前缀比较）。
  - `mascot:set-model`：已有白名单（只接受 `scanMascotModels()` 返回的本地模型项）。
  - **`tts:play-file`（修复）**：此前直接 `ffplay <渲染层传入的任意路径>`。现改为双层白名单——只接受「语音包目录 `VOICE_DIR` 内文件」或「系统临时目录下 `mashiro-tts-<数字>.wav`」；拒绝分支返回"路径不在允许范围"；播放后仅在确为合成临时文件时删除（原逻辑按路径包含 `mashiro-tts-` 子串删除任意文件）。
  - `window:open-output`、`openExternal` 等不接受任意 URL；可调用的 `openExternal` 目标均在主进程内写死。
- **残余**：渲染层若被 XSS，仍可调用 `window.kanban.*` 全部方法（这是它被设计出来的用途）。因此 XSS 的价值不只是"页面被改"，而是"获得 IPC 能力"——这也是本轮同时收紧 CSP 与权限策略的原因。

## 4. CSP（内容安全策略）

6 个入口 HTML 均为 `<meta http-equiv="Content-Security-Policy">`（`file://` 页面无法用响应头，meta 是唯一途径；meta 中 `frame-ancestors` 会被浏览器忽略，故不写入以免制造"已防护"的假象）。

| 入口 | 修复前问题 | 修复后 |
| --- | --- | --- |
| `renderer/panel.html` | 缺 `object-src/base-uri/form-action/frame-src` | 全部补 `'none'`；保留 `script-src 'self'`（无内联）、`connect-src` 仅本机 |
| `renderer/index.html`（桌宠） | 同上；`script-src` 含 `'unsafe-eval'` | 补 4 条指令；`'unsafe-eval'` **保留**（见下） |
| `renderer/panel-react/index.html` + `dist/index.html` | **缺 `connect-src`** → 降级到 `default-src 'self' file:`，**http://127.0.0.1 的 fetch 被拦** | 补 `connect-src 'self' file: http://127.0.0.1:* http://localhost:*`、`media-src`、`font-src` 及 4 条收紧指令；源码与 dist 同步 |
| `renderer/panel-vue-review/index.html` + `dist/index.html` | 缺 4 条收紧指令 | 补齐，源码与 dist 同步 |

**React 面板 CSP 缺陷的证据**（真实 Chromium，临时脚本，未入库）：

- 旧 CSP（`default-src 'self' file:; …`）加载 `file://` 页面后 `fetch("http://127.0.0.1:<port>/x")` → `Failed to fetch`，控制台 2 条 CSP 违规；
- 新 CSP → `ok:true`，0 条违规。

**`'unsafe-eval'` 为何保留在桌宠窗口**：PixiJS 的 uniform 同步器用 `new Function(...)` 生成 setter（`renderer/app.bundle.js` 约 13681/13726/14856 行）。该窗口只加载本地 bundle、不渲染任何外部文本为 HTML；去掉 `'unsafe-eval'` 会使 Live2D 渲染直接失效，故记为**已接受风险**，并以"仅此一个入口、源码与 dist 一致、其余入口禁止"作为边界。

## 5. XSS 面评估

- 危险数据源：LLM 输出（讲解、对话回复、候选题）、爬取面经/邮件正文、RAG 片段、简历解析结果。
- 关键出口已核实：
  - 讲解 Markdown（`panel-study.js` `renderMd`/`inlineMd`）：先 `esc()` 转义整行，再对转义后的文本做 `**粗体**`、`` `代码` ``、`[文字](https?://…)` 替换；链接 href 额外清洗实体并截断，结果只可能是 `http(s)` 链接。
  - 对话气泡（`panel-chat.js`）：用户消息 `esc()`，助手消息走 `renderMd`；会话列表标题/ID `esc()`。
  - 就绪度与候选题（`panel-readiness.js`）：统一 `rdEsc`。
- 机制侧防线：`script-src 'self'`（无 `'unsafe-inline'`）使注入的 `onerror=`/`onclick=`/`javascript:` 不执行；`object-src 'none'`、`frame-src 'none'`、`base-uri 'none'`、`form-action 'none'` 关掉插件、嵌套、base 劫持与表单外发；`connect-src` 只放行本机 widget 源，注入脚本即使产生也难以把数据带出本机。
- **残余**：约 219 处 `innerHTML` 仍靠"每处都记得 `esc`"的纪律；没有机制强制。建议后续（未做）：抽统一模板函数/标签化模板，或对 `innerHTML` 赋值点做 lint 规则；逐点重写工作量大且回归风险高，本轮不做。另 `style-src 'unsafe-inline'` 保留（大量内联样式与动态宽度），仅影响样式注入，不影响脚本执行。

## 6. CSRF / 点击劫持 / 本地服务鉴权

- **本地 HTTP 服务（`widget.mjs`，`127.0.0.1:8899` 起）**
  - 除 `/api/health` 外全部 `/api/*` 需 `Authorization: Bearer <token>`；
  - 进入鉴权前先做 Origin 闸：缺 Origin、`Origin: null`、或 `http(s)://127.0.0.1|localhost|[::1](:port)` 才放行，其余 403；
  - token 文件 `data/widget-token.json`（首次启动生成）；主进程通过 `session.defaultSession.webRequest.onBeforeSendHeaders` 仅在目标为 widget 端口且 host 为 127.0.0.1/localhost 时注入 `Authorization`（`lib/widget-auth.ts` `shouldInjectAuth`/`isWidgetAuthTarget`）——**渲染层 JS 不持有 token**。
  - 本轮：`checkBearerAuth` 由 `===` 改为 SHA-256 摘要 + `timingSafeEqual`（摘要等长，不泄露长度与前缀匹配时序）。
- **TTS 服务（`bin/tts-server.mjs`，仅 `127.0.0.1`）**：`MIANSHI_TTS_TOKEN` 非空时校验 Bearer；本轮同样改为常量时间比较。注意：主进程 `tts:synth` 调用未附带该头，若用户自行设置 `MIANSHI_TTS_TOKEN` 合成会 401——属既有配置口径问题，未改，记录在案。
- **CSRF 结论**：无 Cookie/Session，鉴权头必须由脚本显式设置，跨站表单/图片/`fetch(no-cors)` 均无法携带 → 经典 CSRF 不成立。`Origin: null`（沙盒 iframe）被 Origin 闸放行但依然缺 token，仍被 401 拦住。
- **点击劫持**：应用窗口不是网页，不能被站点用 iframe 嵌入；`widget.mjs` 无 HTML 输出；`card-sync-server.ts` 的静态页响应头含 `frame-ancestors 'none'` 与 `X-Content-Type-Options` 类 CSP。无需额外 `X-Frame-Options`。

## 7. 鉴权体系（Cookie / Session / JWT / OAuth）

- 本项目是本地优先桌面应用，**不存在** Cookie 会话、Session 存储、JWT 签发/校验、OAuth 授权码流程；本地 API 为单用户静态 Bearer。故这些攻击面（会话固定、JWT `alg:none`/弱密钥、OAuth `redirect_uri` 混淆、CSRF token 失效）在当前架构下不适用。
- 模型供应商 Key 保存在本机数据目录（用户自填），出站调用由主进程发起；已有 `MIANSHI_EGRESS_POLICY` 出境策略与 `MIANSHI_MASK_PII=1` 脱敏（见安全设施方案文档）。
- 信任边界说明：token 文件与 Key 文件对"同用户的本机进程"可读；本机同用户进程本就能读 `data/` 与注入调试，属本地优先应用的固有权衡。未接入 OS 钥匙串（Keychain/DPAPI），记为后续项。
- 若未来增加账号/云同步登录，才需要引入：HttpOnly+SameSite Cookie 或 Authorization 头二选一、服务端会话失效、JWT 强算法白名单与短过期、OAuth `state`+PKCE；当前不预埋。

## 8. 本轮改动清单

| 文件 | 改动 |
| --- | --- |
| `lib/electron-permission-policy.ts`（新增） | 纯函数 `decidePermission`：受信窗口 + 本应用来源；`media` 仅 `audio`；`clipboard-sanitized-write` 放行；其余（摄像头/定位/通知/MIDI/openExternal/全屏/剪贴板读…）全拒 |
| `desktop/main.ts` | 新增 `registerPermissionPolicy()`（`setPermissionRequestHandler` + `setPermissionCheckHandler`，`whenReady` 内先于建窗注册）；`registerWindow` 增 `will-attach-webview` 拒绝；`tts:play-file` 路径白名单 + 精确删除条件 |
| `desktop/voice-pack.ts` | 导出 `VOICE_DIR` 供路径白名单使用 |
| `lib/widget-core.ts` | `checkBearerAuth` 改常量时间比较（SHA-256 + `timingSafeEqual`） |
| `bin/tts-server.mjs` | token 比较改常量时间 |
| `desktop/renderer/panel.html` / `index.html` / `panel-react/{index,dist/index}.html` / `panel-vue-review/{index,dist/index}.html` | CSP 补 `object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'`；React 面板补 `connect-src`（修本机 fetch 被拦）与 `media-src`/`font-src` |
| `desktop/renderer/bundle-hashes.json` | 因 `index.html` 改动同步刷新 `app` 组哈希（`gen-renderer-hashes.mjs app`） |
| `tests/electron-security.test.mjs`（新增） | 15 项：权限策略 5 项（音频/摄像头/白名单/非受信/非本应用来源）+ CSP 3 项（指令完整性、本机源、源码↔dist 一致）+ 主进程/preload 5 项 + 高权限 IPC 白名单 1 项 + 常量时间鉴权 1 项 |

## 9. 验证结果

- `tests/electron-security.test.mjs`：**15 / 15 通过**；`tests/widget-core.test.mjs`（含 `checkBearerAuth` 语义）通过。
- 真实 Chromium 实测：旧 React 面板 CSP 下本机 fetch `Failed to fetch`（2 条 CSP 违规）→ 新 CSP `ok:true`（0 违规）。
- `tsc -p tsconfig.desktop.json`、`tsc --noEmit && tsc -p tsconfig.strict.json --noEmit`：0 错误。
- `eslint`（改动文件，`--max-warnings=0`）：0 问题。
- 全量 `npm test`：**1647 单元 + 40 集成全部通过，0 失败**（含新增 15 项）；全仓审计同步刷新为 705 文件 / 149 个 lib 实现 / 215 个测试文件。

## 10. 未做 / 待验（如实标注）

1. **真实 Electron 运行时验证**：权限处理器在真实桌面进程里对「首次弹出麦克风授权、复制按钮写入剪贴板」的端到端表现，需有显示设备的桌面环境人工点一次；本环境只做了纯函数单测 + 静态护栏。
2. **219 处 `innerHTML` 逐点审计**：只核实了 LLM/抓取文本的关键出口；未逐文件重写为集中式安全模板。
3. **`will-navigate` 精确到 widget 源**：现为任意 `127.0.0.1/localhost`，因本机服务无 HTML 输出判定为低风险，未收紧。
4. **`tts:synth` 与 `MIANSHI_TTS_TOKEN` 的配套**：如启用 TTS token，主进程 fetch 需同步带头；现未带。
5. **OS 钥匙串存 Key/token**：未接入 DPAPI/Keychain，数据目录权限仍依赖系统默认。
6. **桌宠窗口 `'unsafe-eval'`**：PixiJS 依赖，已接受；若未来升级 Pixi 可移除再回收该指令。
7. Cookie/Session/JWT/OAuth：当前架构不适用，未实现也不建议提前实现。
