// 联机复习 HTTPS 信任链（自签 CA）
//
// 实测结论（2026-12-04，本机用 data/card-sync-cert 复现）：
//   ① 桌面 Node 默认不信任这套自签 CA → fetch 报 UNABLE_TO_VERIFY_LEAF_SIGNATURE；
//   ② NODE_EXTRA_CA_CERTS **只在进程启动时读取**，运行中 process.env 赋值无效；
//   ③ node:https 显式传 ca 可以通过，且仍做主机名/SAN 校验。
// 因此分两层处理：
//   - 子进程（widget）：由桌面主进程在 spawn 前注入 NODE_EXTRA_CA_CERTS；
//   - 当前进程（主进程发布、widget 内回流）：用显式带 ca 的请求，不依赖启动时序。
// 另：证书 SAN 只覆盖签发时写入的局域网 IP，用 127.0.0.1 会主机名校验失败——
// 这里在发请求前就给出可执行的错误，而不是让用户去猜 TLS 报错。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { X509Certificate } from "node:crypto";
import path from "node:path";

/** 证书目录（可用 MIANSHI_CARD_SYNC_CERT_DIR 覆盖；打包版数据在 MIANSHI_DATA_DIR 下） */
export function cardSyncCertDir(): string {
  if (process.env.MIANSHI_CARD_SYNC_CERT_DIR) return path.resolve(process.env.MIANSHI_CARD_SYNC_CERT_DIR);
  const dataDir = process.env.MIANSHI_DATA_DIR || path.join(import.meta.dirname, "..", "data");
  return path.join(dataDir, "card-sync-cert");
}

export function cardSyncCaPath(): string {
  return process.env.MIANSHI_CARD_SYNC_CA ? path.resolve(process.env.MIANSHI_CARD_SYNC_CA) : path.join(cardSyncCertDir(), "ca.crt");
}

export function cardSyncServerCertPath(): string {
  return process.env.MIANSHI_CARD_SYNC_CERT ? path.resolve(process.env.MIANSHI_CARD_SYNC_CERT) : path.join(cardSyncCertDir(), "server.crt");
}

/** 读 CA（PEM）；缺失返回 null（调用方据此给出可执行提示，而不是裸 TLS 报错） */
export function readCardSyncCa(): { path: string; pem: string } | null {
  const p = cardSyncCaPath();
  try {
    if (!existsSync(p)) return null;
    const pem = readFileSync(p, "utf8");
    return pem.includes("BEGIN CERTIFICATE") ? { path: p, pem } : null;
  } catch { return null; }
}

/** 服务器证书 SAN 覆盖的地址（IP/DNS），读不到证书返回 null（表示"无法判断"，不是"不覆盖"） */
export function serverCertAltNames(): string[] | null {
  const p = cardSyncServerCertPath();
  try {
    if (!existsSync(p)) return null;
    const san = new X509Certificate(readFileSync(p)).subjectAltName || "";
    return san.split(",").map((s) => s.trim().replace(/^(IP Address|DNS):/i, "")).filter(Boolean);
  } catch { return null; }
}

/** 证书是否覆盖该主机；null = 读不到服务器证书，无法判断 */
export function certCoversHost(host: string): boolean | null {
  const names = serverCertAltNames();
  if (!names) return null;
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  return names.some((n) => n.toLowerCase() === h);
}

/** 覆盖情况说明（用于错误文案；读不到证书时返回空串） */
export function certCoverageHint(host: string): string {
  const names = serverCertAltNames();
  if (!names) return "";
  const covered = certCoversHost(host);
  return covered ? "" : `服务器证书 SAN 只覆盖 ${names.join(" / ")}，不含 ${host}；请把 MIANSHI_CARD_SYNC_URL 改成证书覆盖的局域网 IP，或用 bin/card-sync-cert.mjs 把当前 IP 签进 SAN 后重签（CA 不变时已装 APK 不用重构建）。`;
}

/**
 * 给子进程注入 CA 信任（NODE_EXTRA_CA_CERTS 只在子进程启动时读取，所以必须在 spawn 之前调用）。
 *
 * 注意：环境里可能**已经**有 NODE_EXTRA_CA_CERTS（例如系统 CA bundle）。直接"已设置就不动"
 * 会让子进程仍然不信任我们的自签 CA（实测：本机预置了 system-ca-bundle.pem）。
 * 因此这里做**合并**：把现有 bundle 与本项目 CA 合成一个文件再指向它；
 * 只增加信任锚点，不删除任何既有 CA，也不放宽校验。
 */
export function applyNodeExtraCaCerts(env: NodeJS.ProcessEnv = process.env): { applied: boolean; path: string; reason: string } {
  const caPath = cardSyncCaPath();
  if (!existsSync(caPath)) return { applied: false, path: caPath, reason: "未找到 CA 证书文件（联机复习走 HTTP 或未生成证书）" };
  let caPem: string;
  try { caPem = readFileSync(caPath, "utf8"); } catch { return { applied: false, path: caPath, reason: "CA 证书不可读" }; }

  const existing = String(env.NODE_EXTRA_CA_CERTS || "").trim();
  if (existing) {
    try {
      const prev = readFileSync(existing, "utf8");
      if (prev.includes(caPem.trim())) return { applied: false, path: existing, reason: "现有 CA bundle 已包含本项目 CA" };
      const merged = path.join(path.dirname(caPath), "ca-bundle.merged.pem");
      writeFileSync(merged, `${prev.trimEnd()}\n${caPem.trim()}\n`, "utf8");
      env.NODE_EXTRA_CA_CERTS = merged;
      return { applied: true, path: merged, reason: "已把本项目 CA 合并进现有 CA bundle（子进程生效）" };
    } catch {
      // 现有 bundle 读不了：退回只用本项目 CA，至少我们自己的链路能通
      env.NODE_EXTRA_CA_CERTS = caPath;
      return { applied: true, path: caPath, reason: "现有 CA bundle 不可读，改用本项目 CA" };
    }
  }
  env.NODE_EXTRA_CA_CERTS = caPath;
  return { applied: true, path: caPath, reason: "已为子进程注入 CA 信任" };
}

/** 显式带 CA 的最小响应形状（与 reflow 的 ReflowFetcher 兼容） */
export interface CaResponse {
  status: number;
  json(): Promise<unknown>;
}

export interface CaRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

/** 网络错误改成可读中文（否则界面上只会出现 "socket hang up" / "aborted"） */
function describeNetError(e: unknown): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  const code = String((err as NodeJS.ErrnoException).code || "");
  if (["ECONNRESET", "EPIPE", "ECONNABORTED", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET"].includes(code)
    || /socket hang up|aborted|premature close|terminated/i.test(err.message)) {
    return new Error("联机复习连接中断（服务提前关闭响应）");
  }
  return err;
}

/**
 * 显式信任指定 CA 的 HTTPS 请求（不跟随重定向：3xx 原样返回状态，由调用方按错误处理）。
 * 仅用于 https；http 走全局 fetch。
 *
 * 响应体半途断开（服务被 kill / 网络断 / 代理截断）时，`res` 只会发 error 或 close，
 * **不会发 end**。旧实现只监听 end → Promise 永不 settle，界面就"卡在同步中"。
 * 这里三重兜底：res.error / res.aborted / close 且 !res.complete；外加整体超时。
 * 只补信任锚点，不放宽证书校验。
 */
export function createCaFetch(caPem = ""): (url: string, init?: CaRequestInit) => Promise<CaResponse> {
  return (url, init = {}) => new Promise<CaResponse>((resolve, reject) => {
    let target: URL;
    try { target = new URL(url); } catch (e) { reject(e); return; }

    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      fn();
    };
    const fail = (err: Error): void => finish(() => reject(err));
    const deadline = Math.max(1000, Number(init.timeoutMs) || 8000);
    timer = setTimeout(() => fail(new Error("联机复习服务响应超时")), deadline);

    if (target.protocol !== "https:") {
      const controller = new AbortController();
      const acTimer = setTimeout(() => controller.abort(), deadline);
      fetch(url, { method: init.method || "GET", headers: init.headers, body: init.body, redirect: "error", signal: controller.signal })
        .then(async (r) => {
          // 先读完 body 再 resolve：半截响应在这里就会抛，不会留给调用方一个"空响应"
          const text = await r.text();
          finish(() => resolve({ status: r.status, json: async () => { try { return JSON.parse(text); } catch { return null; } } }));
        })
        .catch((e) => fail(describeNetError(e)))
        .finally(() => clearTimeout(acTimer));
      return;
    }

    const req = httpsRequest(target, {
      method: init.method || "GET",
      headers: init.headers,
      ...(caPem ? { ca: [caPem] } : {}), // 没有自签 CA 时按系统信任库校验
      rejectUnauthorized: true, // 只补信任锚点，不放宽校验
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        if (!res.complete) { fail(new Error("联机复习响应不完整（连接提前关闭）")); return; }
        const text = Buffer.concat(chunks).toString("utf8");
        finish(() => resolve({
          status: res.statusCode ?? 0,
          json: async () => { try { return JSON.parse(text); } catch { return null; } },
        }));
      });
      // Node 16+：中途断开走 error；老版本可能只发 aborted/close
      res.on("error", (e: Error) => fail(new Error(`联机复习响应中断：${e.message}`)));
      res.on("aborted", () => fail(new Error("联机复习响应中断（连接被中止）")));
      res.on("close", () => {
        if (!res.complete) fail(new Error("联机复习响应中断（连接提前关闭）"));
      });
    });
    req.setTimeout(deadline, () => req.destroy(new Error("联机复习服务响应超时")));
    req.on("error", (e: Error) => fail(describeNetError(e)));
    if (init.body) req.write(init.body);
    req.end();
  });
}
