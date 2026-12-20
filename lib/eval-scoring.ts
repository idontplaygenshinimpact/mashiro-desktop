// 评测共享评分栈（Phase 评测 W3 抽取：benchmark.mjs / bench-ablation.mjs 共用，防双实现漂移）
// LLM-as-Judge 双评 + CRAG 事实判官 + must_cover 覆盖度——消融 A/B 与主评测同口径
import { llmChat, extractJson } from "./llm.mjs";

/** 评测题目最小形状（benchmark 数据集的 question 对象字段） */
export interface QuestionLike {
  title?: string;
  must_cover?: string[];
  context?: string;
}

/** LLM-as-Judge 四维评分（各 0-25，total=四维之和） */
export interface JudgeResult {
  conclusion: number;
  principle: number;
  implementation: number;
  boundary: number;
  total: number;
}

/** CRAG 真实性标签结果 */
export interface TruthResult {
  label: string;
}

export const TRUTH_LABEL_SCORE: Record<string, number> = { correct: 100, acceptable: 75, missing: 50, incorrect: 0 };
export const TRUTH_LABEL_RANK: Record<string, number> = { correct: 0, acceptable: 1, missing: 2, incorrect: 3 };
export function truthScore(label: string): number | null { return TRUTH_LABEL_SCORE[label] ?? null; }
export function truthAdjacent(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || TRUTH_LABEL_RANK[a] === undefined || TRUTH_LABEL_RANK[b] === undefined) return false;
  return Math.abs(TRUTH_LABEL_RANK[a] - TRUTH_LABEL_RANK[b]) <= 1;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** must_cover 覆盖度（讲解文本命中必考要点） */
export function coverageRate(text: string | null | undefined, mustCover: string[] | null | undefined): { hit: string[]; rate: number } {
  const t = String(text || "").toLowerCase();
  const covers = mustCover || [];
  const hit = covers.filter((k) => t.includes(String(k).toLowerCase()));
  return { hit, rate: covers.length ? Math.round((hit.length / covers.length) * 100) : 0 };
}

/** 参考要点文本（CRAG 判官用） */
export function refText(q: QuestionLike): string {
  const parts: string[] = [];
  const mc = q.must_cover;
  if (mc?.length) parts.push("必考要点：" + mc.join("、"));
  if (q.context) parts.push("给定材料：" + String(q.context).slice(0, 3000));
  return parts.join("\n") || "（无参考要点，仅依据题目常识判断事实正误）";
}

/**
 * LLM-as-Judge 四维双评（conclusion/principle/implementation/boundary，各 0-25）
 * 带重试+降级（3 次失败返回 null，评分按无 judge 处理）
 * @returns 四维分数或 null（连试 3 次均无合法 JSON）
 */
// 判官 prompt 输出 JSON（四维各 0-25）——评测模型为推理型（deepseek-v4-flash）时
// 200-500 tokens 会被思考消耗殆尽 → 空响应重试/降级（judge 全失败）。预算抬到 2000。
export async function judgeAnswer(q: QuestionLike, answer: string): Promise<JudgeResult | null> {
  const prompt = `你是严格的前端面试官评委。下面是一道面试题和 AI 的讲解，请按四维打分（各 0-25）：
- conclusion 结论：是否先给出清晰正确的结论
- principle 原理：是否准确有深度
- implementation 实现JS：代码是否正确可运行
- boundary 边界：是否覆盖边界情况
给分要严格：结论错误 conclusion≤8；代码有明显错误 implementation≤8。
题目：${q.title}
必考要点：${(q.must_cover || []).join("、")}
讲解：${answer.slice(0, 4000)}
只输出 JSON：{"conclusion":0,"principle":0,"implementation":0,"boundary":0,"total":0}，total=四维之和。`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await llmChat([
        { role: "system", content: "你是严格的前端面试官评委，只输出合法 JSON。" },
        { role: "user", content: prompt },
      ], { maxTokens: 8000, temperature: 0.2, tag: "judge" });
      const content = data?.choices?.[0]?.message?.content ?? "";
      const parsed = extractJson(content) as Partial<JudgeResult> | null;
      if (parsed && typeof parsed.total === "number") return parsed as JudgeResult;
      if (attempt < 2) await sleep(1000 * (attempt + 1));
    } catch {
      if (attempt < 2) await sleep(1000 * (attempt + 1));
    }
  }
  return null;
}

/**
 * 真实性判官（CRAG，只判事实正确性）：correct/acceptable/missing/incorrect
 * 校准（Phase 评测 W5）：消融 sample=20 抽检发现判官对 5000+ 字长讲解系统性误判
 * （内容完全正确的 HTTP 缓存讲解被判 incorrect）。校准规则：
 *   1) 篇幅/详尽程度/代码示例一律不影响标签（长文是详尽不是错误）
 *   2) incorrect 只用于**可明确指出错误所在**的事实错误；措辞不严谨/细节未覆盖 → acceptable
 *   3) 未知表述不等于错误——与标准语义一致即可
 * @returns 标签结果或 null（连试 3 次均无合法 JSON）
 */
export async function judgeTruthfulness(q: QuestionLike, answer: string): Promise<TruthResult | null> {
  const prompt = `你是事实核查员。下面是一道面试题、参考要点/材料，以及 AI 的讲解。请只判断讲解的**事实正确性**（不评判文笔/结构/详略），输出一个标签：
- correct：讲解的事实全部正确，无错误陈述，**且已回答题目所问的全部要点**
- acceptable：基本正确，但有个别不严谨或不完整的轻微瑕疵（不影响结论）；或**答对了但明显不完整**（例如问"区别"只讲了一半、缺题目明确要求的机制）
- missing：讲解没有回答题目的核心问题，或避而不答、只重复题干、只罗列术语不作解释
- incorrect：讲解存在**明确、可指认**的事实错误，或结论与参考要点相悖
判定规则（严格按序）：
1. 回答的**篇幅长短、详尽程度、代码示例多寡，一律不影响标签**——讲解详细充分是优点，不是错误
2. 只有能**明确指出错误所在**（如概念定义错误、机制描述与标准语义相悖）才判 incorrect；
   个别措辞不严谨、某些细节未展开、举例不够全 → acceptable，不是 incorrect
3. 讲解里出现你没见过的表述不构成错误——与标准语义一致即可；不要因内容长而提高误判概率
4. 核心问题已作答、只是在深度/细节上有取舍 → 在 correct 与 acceptable 之间选择，不要判 missing
5. **答非所问 → missing，即使陈述本身为真**：讲解讲的是题目相关但不是题目所问的东西（如问 A 的失败语义却只泛泛介绍 A 是什么），或只把参考要点/术语罗列出来而没有解释，不能因为"看起来相关"就判 correct
6. **correct 的门槛是"答全"**：题目明确要求的多个要点/机制都已正确覆盖才给 correct；只覆盖一部分且无错误 → acceptable，不要因为内容为真就抬到 correct
题目：${q.title}
${refText(q)}
讲解：${answer.slice(0, 4000)}
只输出 JSON：{"label":"correct|acceptable|missing|incorrect"}`;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await llmChat([
        { role: "system", content: "你是事实核查员，只输出合法 JSON。" },
        { role: "user", content: prompt },
      ], { maxTokens: 8000, temperature: 0.2, tag: "judge" });
      const content = data?.choices?.[0]?.message?.content ?? "";
      const parsed = extractJson(content) as { label?: unknown } | null;
      const label = parsed?.label;
      if (typeof label === "string" && TRUTH_LABEL_SCORE[label] !== undefined) return parsed as TruthResult;
      if (attempt < 2) await sleep(1000 * (attempt + 1));
    } catch {
      if (attempt < 2) await sleep(1000 * (attempt + 1));
    }
  }
  return null;
}
