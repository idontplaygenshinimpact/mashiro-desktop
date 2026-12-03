// widget 鉴权核心逻辑（纯 Node，无 Electron 依赖，可单测）
// 从 desktop/main.mjs 抽取：token 轮询 / 注入判断 / fetch 包装 / 健康探测 URL。
//
// 生产事故教训（对应历史故障点）：
//  1. 主进程 fetch 不经过 webRequest 的 onBeforeSendHeaders 注入，必须显式带 Bearer 头，
//     否则面板所有请求 401（loadWidgetToken / widgetFetch 一度零测试覆盖）。
//  2. 健康探测必须用认证豁免端点 /api/health；探测需要鉴权的 /api/refresh 会被 401 误判
//     widget 未启动 → 疯狂重复 spawn（无限重启循环事故）。
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { config } from "../config.mjs";

/** widget 数据服务地址（技术债 L4：端口收编 config 单点——widget.mjs 监听同一端口） */
export const WIDGET_URL = `http://127.0.0.1:${config.widgetPort}`;

/**
 * 健康探测路径：/api/health 是 widget 侧认证豁免端点（合同约定）。
 * 探测它不会触发 401，从而避免误判 widget 未启动导致的无限 respawn 循环。
 */
export const HEALTH_PATH = "/api/health";

// 默认 fs 实现（真实 node:fs.readFileSync）；测试注入 fake fs 模拟"文件延迟出现"
const nodeFs = { readFileSync };

/**
 * 从 token 文件原文提取 token。
 * 支持三种合法格式：
 *   - JSON 对象 { token } 或 { value }（widget.mjs 写 { token, ts }）
 *   - 裸字符串（旧版 widget 直接写 token，或 JSON 字符串 "..."）
 * 损坏 JSON（以 { / [ / " 开头却解析失败）与空对象等垃圾 → 返回 ""。
 */
export function extractToken(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 非 JSON：以 JSON 结构字符开头视为损坏 JSON → ""；否则视为裸字符串 token
    const c0 = text[0];
    if (c0 === "{" || c0 === "[" || c0 === '"') return "";
    return text;
  }
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as { token?: unknown; value?: unknown };
    const t = obj.token || obj.value || "";
    return typeof t === "string" ? t : "";
  }
  return "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 持续轮询 token 文件，直到读到 token 才返回（forever 语义）。
 * widget 冷启动要 15-30s 才写 data/widget-token.json → 不能 10s 放弃，
 * 否则面板所有请求永远 401。
 *
 * 参数：
 *   fsImpl        注入的文件读取实现（默认 node:fs 的 readFileSync）
 *   pollIntervalMs 轮询间隔（默认 500ms）
 *   onLoaded       token 成功读取后的回调（可选，便于测试/埋点）
 */
export async function loadTokenFromFile(
  tokenFile: string,
  { pollIntervalMs = 500, fsImpl = nodeFs, onLoaded = null }: { pollIntervalMs?: number; fsImpl?: typeof nodeFs; onLoaded?: ((token: string) => void) | null } = {}
): Promise<string> {
  for (;;) {
    let token = "";
    try {
      token = extractToken(String(fsImpl.readFileSync(tokenFile, "utf8") ?? ""));
    } catch {
      // 文件尚未生成 / 读取失败 → 继续轮询
    }
    if (token) {
      if (typeof onLoaded === "function") onLoaded(token);
      return token;
    }
    await sleep(pollIntervalMs);
  }
}

/** 权威端口文件：widget 在 EADDRINUSE 时 +1/+2 重试并把真实端口写这里（main.ts resolveWidgetBase 同源）。
 * 只接受正整数，损坏/缺失返回 null——回退到 config.widgetPort，不放宽匹配口径。 */
export function readAuthorityPort(dataDir?: string): number | null {
  try {
    const dir = dataDir || process.env.MIANSHI_DATA_DIR || path.join(import.meta.dirname, "..", "data");
    const p = path.join(dir, "widget-port.json");
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, "utf8")) as { port?: unknown };
    return j && Number.isInteger(j.port) && (j.port as number) > 0 ? (j.port as number) : null;
  } catch { return null; }
}

/**
 * 判断是否应对某请求注入 Authorization 头。
 * 仅当 token 非空 且 url 指向本机 widget 服务（127.0.0.1 或 localhost）时才注入。
 *
 * 技术债 L4 收尾：localhost 分支曾写死 8899（自定义 MIANSHI_PORT 失效）；更深一层的
 * 事故（数据链路审计 S1）：端口运行时回退（8899 占用→8890）后，main.ts 的 widgetFetch
 * 已用权威端口重写 URL，但 webRequest 注入仍按 config.widgetPort 判断 → 8890 请求
 * 不注入 token → 面板全站 401。这里把权威端口纳入白名单，与 widgetFetch 取址口径对齐。
 */
export function shouldInjectAuth(url: unknown, token: unknown): boolean {
  const allowed = [config.widgetPort];
  const authority = readAuthorityPort();
  if (authority !== null && authority !== config.widgetPort) allowed.push(authority);
  return isWidgetAuthTarget(url, token, allowed);
}

/**
 * 纯函数版注入判断：端口显式传入，便于多端口场景直接验证（无需 mock config/fs）。
 * 传单个端口兼容旧调用；传数组时任一命中即注入。
 * 仅 127.0.0.1 / localhost 两个本机 host 注入，其他主机（含 example.com:8899）一律不注入。
 */
export function isWidgetAuthTarget(url: unknown, token: unknown, ports: number | string | Array<number | string>): boolean {
  if (!token) return false;
  const u = String(url || "");
  const list = Array.isArray(ports) ? ports : [ports];
  return list.some((port) => u.startsWith(`http://127.0.0.1:${port}`) || u.startsWith(`http://localhost:${port}`));
}

/**
 * 生成主进程 fetch 包装：自动附 Bearer token。
 * 关键：主进程 fetch 不经过 webRequest 注入 → 必须显式带 header，否则全部 401。
 * 纯函数：注入 fake fetchImpl 即可捕获 header 断言。
 */
export function widgetFetchFactory(token: string | null | undefined, fetchImpl: typeof fetch) {
  return (url: string, opts: { headers?: Record<string, string> } & Record<string, unknown> = {}) => {
    const headers = { ...(opts.headers || {}) };
    if (token) headers["Authorization"] = "Bearer " + token;
    return fetchImpl(url, { ...opts, headers });
  };
}

/** 健康探测完整 URL（认证豁免端点，避免 401 误判 → 无限 respawn） */
export function healthUrl() {
  return WIDGET_URL + HEALTH_PATH;
}
