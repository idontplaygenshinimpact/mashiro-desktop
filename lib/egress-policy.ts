// 模型端点出境/外呼策略：本地优先项目的合规控制点。
// 环境变量：
//   MIANSHI_EGRESS_POLICY=all（默认，保持兼容）| no-overseas（阻断未识别为本地/境内的端点）| local-only（仅本机/私网）
//   MIANSHI_EGRESS_ALLOW_HOSTS=host1,*.example.com（显式白名单，最高优先级）
// 说明：region 判定为保守静态分类（不联网查 GeoIP），未知域名在 no-overseas 下按海外阻断。

export type EgressPolicy = "all" | "no-overseas" | "local-only";
export type EndpointRegion = "local" | "domestic" | "overseas";

/** 明确属于境内的模型服务域名（含常见厂商；.cn 后缀自动按境内处理） */
const DOMESTIC_SUFFIXES: readonly string[] = [
  "deepseek.com",
  "aliyuncs.com",
  "baidubce.com",
  "volces.com",
  "tencentcloudapi.com",
  "hunyuan.tencent.com",
  "xf-yun.com",
  "bigmodel.cn",
  "minimaxi.com",
  "sensetime.com",
  "baichuan-ai.com",
  "stepfun.com",
  "01.ai",
];

export function currentEgressPolicy(): EgressPolicy {
  const raw = String(process.env.MIANSHI_EGRESS_POLICY || "all").trim().toLowerCase();
  if (raw === "no-overseas" || raw === "local-only" || raw === "all") return raw;
  return "all";
}

export function allowedEgressHosts(): string[] {
  return String(process.env.MIANSHI_EGRESS_ALLOW_HOSTS || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

/** 判定端点归属：本地/私网 → local；境内域名 → domestic；其余 → overseas */
export function classifyEndpoint(url: string): EndpointRegion {
  const host = hostOf(url);
  if (!host) return "overseas";
  if (
    host === "localhost" || host === "::1" || host === "[::1]" || host === "0.0.0.0" ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host) ||
    host.endsWith(".local") || host.endsWith(".internal")
  ) return "local";
  if (host.endsWith(".cn")) return "domestic";
  for (const suffix of DOMESTIC_SUFFIXES) {
    if (host === suffix || host.endsWith("." + suffix)) return "domestic";
  }
  return "overseas";
}

function matchesAllow(host: string, allow: string[]): boolean {
  return allow.some((a) => {
    const rule = a.startsWith("*.") ? a.slice(1) : a;
    return host === rule || host.endsWith(rule.startsWith(".") ? rule : "." + rule);
  });
}

export interface EgressDecision {
  allowed: boolean;
  region: EndpointRegion;
  policy: EgressPolicy;
  host: string;
  reason: string;
}

/** 评估一个外呼端点是否被当前策略允许 */
export function evaluateEgress(url: string): EgressDecision {
  const policy = currentEgressPolicy();
  const host = hostOf(url);
  const region = classifyEndpoint(url);
  if (!host) return { allowed: false, region, policy, host, reason: "非法端点 URL" };
  const allow = allowedEgressHosts();
  if (allow.length && matchesAllow(host, allow)) {
    return { allowed: true, region, policy, host, reason: "命中 MIANSHI_EGRESS_ALLOW_HOSTS 白名单" };
  }
  if (policy === "all") return { allowed: true, region, policy, host, reason: "策略 all 放行" };
  if (policy === "local-only") {
    return region === "local"
      ? { allowed: true, region, policy, host, reason: "local-only 放行本机/私网端点" }
      : { allowed: false, region, policy, host, reason: `local-only 阻断非本机端点 ${host}` };
  }
  // no-overseas：只放行本地与已识别境内端点
  return region === "local" || region === "domestic"
    ? { allowed: true, region, policy, host, reason: "no-overseas 放行本地/境内端点" }
    : { allowed: false, region, policy, host, reason: `no-overseas 阻断境外/未识别端点 ${host}` };
}
