// PII / 密钥脱敏：用于可选出站模型内容（MIANSHI_MASK_PII=1）与安全事件摘要，避免手机号/邮箱/身份证/API Key 外泄或落日志。
// 口径：只做确定性格式脱敏（不做姓名识别）；替换为固定占位符，便于审计时确认「已脱敏」而不复原原文。

interface MaskRule {
  /** 替换为 */
  tag: string;
  /** 匹配模式（全局） */
  re: RegExp;
}

const RULES: MaskRule[] = [
  // Authorization: Bearer <token> —— 先于通用 key 规则，避免只替换前缀
  { tag: "Bearer [KEY]", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi },
  // 常见 API Key 形态：sk-… / oc_sk_… / ghp_… / xoxb-…
  { tag: "[KEY]", re: /\b(?:sk|oc_sk|ghp|gho|ghs|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g },
  // 邮箱
  { tag: "[EMAIL]", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  // 中国大陆手机号（前后不能是数字）
  { tag: "[PHONE]", re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  // 居民身份证号（18 位，末位可为 X）
  { tag: "[ID]", re: /(?<![0-9Xx])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![0-9Xx])/g },
];

/** 是否开启出站 PII 脱敏（默认关，保持既有行为；合规部署可开启） */
export function maskPiiEnabled(): boolean {
  return process.env.MIANSHI_MASK_PII === "1" || process.env.MIANSHI_MASK_PII === "on";
}

/** 对单段文本做 PII/密钥脱敏 */
export function maskPii(raw: unknown): string {
  let s = String(raw ?? "");
  if (!s) return s;
  for (const rule of RULES) s = s.replace(rule.re, rule.tag);
  return s;
}

/** 对 LLM messages 数组做内容脱敏（保留 role/name/tool_call 等其他字段不变） */
export function maskPiiMessages<T extends { content?: unknown }>(messages: T[]): T[] {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    return typeof m.content === "string" ? ({ ...m, content: maskPii(m.content) } as T) : m;
  });
}
