// 复习卡来源（sourceId）的稳定题目 ID 解析。
//
// 发布链路会写成 `practice:<challengeId> · <来源>`（例如
// "practice:phone_target · 牛客 TOP101"）——后缀只是给人看的来源名。
// 早先消费端直接切 `practice:` 前缀，把 "phone_target · 牛客 TOP101" 整串当成题目 ID，
// 于是手机评分回来后推荐匹配不上（评分收到了、推荐却没变）。
//
// 这里只做一件事：取出 `practice:` 后面的**稳定题目 ID**，后缀忽略。
// 兼容：
//   · 老卡/新卡的两种格式（有无 ` · 来源` 后缀）；
//   · 已有库里的历史行（无需回填，读的时候解析）；
//   · 手写数据可能用的 ` | ` 分隔与全角空格。

const PRACTICE_PREFIX = "practice:";

/** 从 sourceId 取稳定题目 ID；非 practice: 来源（如 review:<cardId>）返回 null */
export function challengeIdFromSource(sourceId: unknown): string | null {
  const raw = String(sourceId ?? "").trim();
  if (!raw.startsWith(PRACTICE_PREFIX)) return null;
  const rest = raw.slice(PRACTICE_PREFIX.length).trim();
  if (!rest) return null;
  // 分隔符只认来源后缀用的 ` · ` / ` | ` / 全角空格：题目 ID 本身不含这些字符，
  // 用它们切分不会误伤 ID（不要用普通空格，题目 ID 可能带连字符但不带空格）。
  const cut = rest.search(/\s*[·|]\s*|\u3000/);
  const id = (cut >= 0 ? rest.slice(0, cut) : rest).trim();
  return id || null;
}

/** 反向拼装：发布链路与测试共用，保证两端口径一致 */
export function sourceIdForChallenge(challengeId: unknown, source?: unknown): string {
  const id = String(challengeId ?? "").trim();
  if (!id) return "";
  const src = String(source ?? "").trim();
  return src ? `${PRACTICE_PREFIX}${id} · ${src.slice(0, 80)}` : `${PRACTICE_PREFIX}${id}`;
}
