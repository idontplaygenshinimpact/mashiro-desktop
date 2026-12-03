// 产品化 P0-4：错误文案脱水（前端上屏前的最后一道防线）
// 背景：后端契约层 catch(e) 会把 `String(e.message)` 原样返回，SSE 错误事件也带英文代号；
// 面板（尤其 readiness）历史上把 j.error 原样上屏 → 用户看到 VALIDATION_ERROR / SQL 片段 / 堆栈。
// 本函数是纯函数、零依赖：中文人话原样透传（保护既有人话护栏），只把技术痕迹替换成可读文案。
// 注意：这是"呈现层"脱水，不掩盖错误本身——statusCode 与原始 body 仍保留在 ApiError 上供调试。

/** 把后端错误文本转成用户可读文案；已是中文人话的原样返回。 */
export function toUserMessage(raw: unknown, fallback = "操作未完成，请稍后重试"): string {
  const text = String(raw ?? "").trim();
  if (!text || text === "undefined" || text === "null" || text === "None") return fallback;
  // 中文人话（含中文字符）直接透传——readiness 等域已有严格的人话护栏，不能改写它们。
  if (/[\u4e00-\u9fff]/.test(text)) return text.slice(0, 160);

  // 已知技术代号 → 中文
  const CODES: Record<string, string> = {
    VALIDATION_ERROR: "提交的内容不符合要求，请检查后重试",
    SCHEMA_MISMATCH: "服务返回的数据格式异常，请稍后重试",
    NOT_FOUND: "找不到对应的内容",
    UNAUTHORIZED: "登录状态失效，请重试",
    FORBIDDEN: "没有操作权限",
    TIMEOUT: "请求超时，请稍后重试",
    INTERNAL_ERROR: "服务暂时不可用，请稍后重试",
    ECONNREFUSED: "后台服务未启动，请稍候或重启桌宠",
    ENOTFOUND: "网络连接失败，请检查网络",
    ENOENT: "需要的文件不存在，请稍后重试",
  };
  if (CODES[text]) return CODES[text];

  // 纯大写英文代号（如 BAD_REQUEST / RATE_LIMITED）→ 通用文案，不暴露英文
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(text)) return fallback;

  // 含堆栈/路径/SQL/异常前缀 → 截断成通用文案（技术细节留在 body 里供调试）
  if (/\bat\s+\S+\s*\(|:\d+:\d+|node_modules|[A-Za-z]:\\|SELECT\s|INSERT\s|Error:/i.test(text)) {
    return fallback;
  }

  // 其余英文短句（后端人话但非中文）原样透传，长度钳制
  return text.slice(0, 160);
}
