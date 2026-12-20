// 岗位缺口候选题（P1）：从 readiness_gaps 生成可练题，带来源/原句/考点/理由/判据。
// 三组输入：① 相关面经（外部注入 interviews）② 题库（已有 challenges）③ 项目证据（已验证结论）。
// 面经不足时用题库/项目证据补题，问法由 AI 拟写的标 source_type='ai'；判据不足标 status='pending'（待核对）。
// 幂等：dedupe_key（roleId + 归一化 point + 归一化 question）唯一——重复采集/重试保留同一条记录，只追加出处。
// 同一考点（归一化 point）下可保留多条不同问法，各自出处独立保留——不是「相似问法合并成一条」。
import { db } from "./db.mjs";
import { judgeAnswer, type StageJudgement } from "./scoring-rubric.ts";

export type SourceType = "interview" | "bank" | "project" | "ai";
export type CandidateStatus = "ready" | "pending";

export interface CandidateInput {
  roleId: string;
  /** 归一化考点（来自 readiness_gaps.point） */
  point: string;
  /** 人类可读考点 */
  display?: string;
  question: string;
  sourceType: SourceType;
  /** 面经链接 / 题库 ID / 项目文档路径 */
  sourceUrl?: string;
  /** JD/面经里的相关原句（真实摘录，不编造） */
  sourceQuote?: string;
  /** 纳入理由 */
  reason?: string;
  /** 逐项评分判据（keyPoints）——为空则 pending */
  criteria?: string[];
  /** 问法是否由 AI 拟写（sourceType=ai 时自动为真） */
  aiWritten?: boolean;
}

export interface Candidate {
  id: string;
  roleId: string;
  point: string;
  display: string;
  question: string;
  sourceType: SourceType;
  sourceUrl: string;
  sourceQuote: string;
  reason: string;
  criteria: string[];
  status: CandidateStatus;
  aiWritten: boolean;
  adoptedChallengeId: string;
  createdAt: number;
  updatedAt: number;
}

function hasTable(name: string): boolean {
  try { return (db.prepare("PRAGMA table_info(" + name + ")").all() as unknown[]).length > 0; } catch { return false; }
}

/** 常见中英别名（对齐 readiness 的 L2 归一化：debounce↔防抖 等） */
const POINT_ALIASES: Record<string, string> = {
  debounce: "防抖", throttle: "节流", promiseall: "promiseall",
  react: "react", hooks: "hooks", "状态管理": "状态管理",
  eventloop: "事件循环", "事件循环": "事件循环",
};
/** 轻量归一化（对齐 readiness 原子词口径：小写、去空白/标点、常见别名） */
export function normalizePoint(raw: unknown): string {
  let s = String(raw ?? "").toLowerCase()
    .replace(/[\s·|｜,，。.、_\-()（）【】"'`\\/]/g, "")
    .replace(/手写|算法|笔试题|面试题/g, "");
  // 英文别名 → 中文规范词（debounce→防抖）；只替换完整出现的英文别名
  for (const [alias, canon] of Object.entries(POINT_ALIASES)) {
    if (alias !== canon && /[a-z]/.test(alias) && s.includes(alias)) s = s.split(alias).join(canon);
  }
  // 折叠重复的连续规范词（"防抖防抖" → "防抖"）——中英别名同时出现时会出现
  s = s.replace(/(防抖)\1+/g, "$1").replace(/(节流)\1+/g, "$1");
  return s.slice(0, 80);
}

/** 稳定去重键：同考点 + 同问法（归一化）→ 同一条候选；重复采集/重试天然幂等 */
export function dedupeKeyFor(roleId: string, point: string, question: string): string {
  const q = normalizePoint(question).slice(0, 60);
  return `${roleId}::${normalizePoint(point)}::${q}`;
}

function idForKey(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (Math.imul(h, 31) + key.charCodeAt(i)) >>> 0;
  return `qc_${h.toString(36)}_${Date.now().toString(36)}`;
}

function rowToCandidate(r: Record<string, unknown>): Candidate {
  let criteria: string[] = [];
  try { criteria = JSON.parse(String(r.criteria_json || "[]")); } catch { /* ignore */ }
  return {
    id: String(r.id), roleId: String(r.role_id), point: String(r.point), display: String(r.display || ""),
    question: String(r.question), sourceType: String(r.source_type || "ai") as SourceType,
    sourceUrl: String(r.source_url || ""), sourceQuote: String(r.source_quote || ""), reason: String(r.reason || ""),
    criteria: Array.isArray(criteria) ? criteria.map(String) : [],
    status: String(r.status || "pending") as CandidateStatus,
    aiWritten: String(r.source_type) === "ai",
    adoptedChallengeId: String(r.adopted_challenge_id || ""),
    createdAt: Number(r.created_at) || 0, updatedAt: Number(r.updated_at) || 0,
  };
}

/**
 * upsert 候选题：dedupe_key 命中则保留原记录（同一 ID），追加出处/理由（不丢来源），
 * 并刷新判据/状态（更完整者胜）；新题才插入。重复采集返回 reused=true。
 */
export function upsertCandidate(input: CandidateInput): { ok: boolean; candidate?: Candidate; reused?: boolean; error?: string } {
  if (!hasTable("question_candidates")) return { ok: false, error: "候选题表未迁移（需要 v14）" };
  if (!input.roleId || !input.question) return { ok: false, error: "roleId 与 question 必填" };
  const key = dedupeKeyFor(input.roleId, input.point, input.question);
  const criteria = (input.criteria || []).map((c) => String(c).trim()).filter(Boolean);
  const status: CandidateStatus = criteria.length ? "ready" : "pending";
  const now = Date.now();
  const existing = db.prepare("SELECT * FROM question_candidates WHERE dedupe_key=?").get(key) as Record<string, unknown> | undefined;
  if (existing) {
    // 出处合并：同一考点不同来源都保留（URL 去重后拼接）
    const urls = new Set(String(existing.source_url || "").split(";").filter(Boolean));
    if (input.sourceUrl) urls.add(input.sourceUrl);
    const quotes = String(existing.source_quote || "");
    const mergedQuote = quotes || input.sourceQuote || "";
    // 判据更完整者覆盖；已有 ready 不被后来的 pending 降级
    let nextCriteria = criteria;
    let nextStatus = status;
    try {
      const old = JSON.parse(String(existing.criteria_json || "[]")) as string[];
      if (old.length > criteria.length) { nextCriteria = old; nextStatus = String(existing.status) as CandidateStatus; }
    } catch { /* ignore */ }
    db.prepare(`UPDATE question_candidates SET source_url=?, source_quote=?, reason=?, criteria_json=?, status=?, updated_at=? WHERE id=?`)
      .run(String([...urls].join(";")), String(mergedQuote), String(input.reason || existing.reason || ""), JSON.stringify(nextCriteria), String(nextStatus), now, String(existing.id));
    return { ok: true, reused: true, candidate: getCandidate(String(existing.id)) || undefined };
  }
  const id = idForKey(key);
  db.prepare(`INSERT INTO question_candidates
    (id,role_id,point,display,question,source_type,source_url,source_quote,reason,criteria_json,status,dedupe_key,adopted_challenge_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, input.roleId, normalizePoint(input.point), input.display || String(input.point), input.question,
      input.sourceType, input.sourceUrl || "", input.sourceQuote || "", input.reason || "", JSON.stringify(criteria),
      status, key, "", now, now);
  return { ok: true, reused: false, candidate: getCandidate(id) || undefined };
}

export function getCandidate(id: string): Candidate | null {
  if (!hasTable("question_candidates")) return null;
  const r = db.prepare("SELECT * FROM question_candidates WHERE id=?").get(id) as Record<string, unknown> | undefined;
  return r ? rowToCandidate(r) : null;
}

/** 列出候选题；point 可选（按考点筛选，归一化后比较） */
export function listCandidates(roleId: string, point?: string): Candidate[] {
  if (!hasTable("question_candidates")) return [];
  const rows = point
    ? db.prepare("SELECT * FROM question_candidates WHERE role_id=? AND point=? ORDER BY updated_at DESC").all(roleId, normalizePoint(point))
    : db.prepare("SELECT * FROM question_candidates WHERE role_id=? ORDER BY updated_at DESC").all(roleId);
  return (rows as Record<string, unknown>[]).map(rowToCandidate);
}

/**
 * 采纳候选题 → 题库 challenges（复用题库判题/复习卡链路），并把采纳结果写回原岗位考点。
 * 只有 status=ready（有判据）才能采纳；pending 题保留待核对，不进可评分题库。
 */
export function adoptToPractice(candidateId: string): { ok: boolean; challengeId?: string; error?: string } {
  if (!hasTable("question_candidates")) return { ok: false, error: "候选题表未迁移" };
  const c = getCandidate(candidateId);
  if (!c) return { ok: false, error: "候选题不存在" };
  if (c.status !== "ready") return { ok: false, error: "该题判据不足（待核对），不能采纳为可评分练习" };
  if (c.adoptedChallengeId) return { ok: true, challengeId: c.adoptedChallengeId }; // 幂等
  const challengeId = `cand_${c.id}`;
  db.prepare(`INSERT OR IGNORE INTO challenges
    (id,title,category,difficulty,frequency,time_limit,description,source,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(challengeId, `${c.display || c.point}·候选题`, "handwrite", 2, 3, 15,
      `${c.question}\n\n判据：${c.criteria.join("；")}\n来源：${c.sourceUrl || c.sourceType}`, "question-candidate", Date.now());
  db.prepare("UPDATE question_candidates SET adopted_challenge_id=?, updated_at=? WHERE id=?")
    .run(challengeId, Date.now(), c.id);
  return { ok: true, challengeId };
}

/** 练习结果写回原岗位考点：采纳题完成后，提升对应 gap 的证据（供推荐识别） */
export function writeBackToGap(roleId: string, point: string, passed: boolean): { ok: boolean; gapId?: string; error?: string } {
  if (!hasTable("readiness_gaps")) return { ok: false, error: "缺口表不可用" };
  const np = normalizePoint(point);
  const row = db.prepare("SELECT id, state, evidence FROM readiness_gaps WHERE role_id=? AND point=?").get(roleId, np) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, error: "该岗位无此考点缺口" };
  const state = passed ? "mastered" : "weak";
  const evidence = `候选题练习${passed ? "通过" : "未通过"}（writeBack ${new Date().toISOString().slice(0, 10)}）`;
  db.prepare("UPDATE readiness_gaps SET state=?, evidence=?, updated_at=? WHERE id=?")
    .run(state, evidence, Date.now(), String(row.id));
  return { ok: true, gapId: String(row.id) };
}

/**
 * 练习回流：按采纳后的 challengeId 反查候选题 → 写回原岗位考点。
 * 做题链路（自动判题 / 标记完成 / 标记不会）统一走这里，UI 不需要知道 roleId/point。
 */
export function writeBackByChallenge(challengeId: string, passed: boolean): { ok: boolean; gapId?: string; error?: string } {
  if (!hasTable("question_candidates")) return { ok: false, error: "候选题表未迁移" };
  const row = db.prepare("SELECT role_id, point FROM question_candidates WHERE adopted_challenge_id=?")
    .get(String(challengeId)) as { role_id?: unknown; point?: unknown } | undefined;
  if (!row) return { ok: false, error: "该题不是候选题采纳的练习" };
  return writeBackToGap(String(row.role_id), String(row.point), passed);
}

/** 从题库测试代码的 __assert__ 文案提取逐项判据（最多 5 条）；无断言文案 → 空（题保留待核对） */
export function criteriaFromTestCode(testCode: unknown): string[] {
  const tc = String(testCode || "");
  const out: string[] = [];
  const re = /__assert__\([^,]+,\s*["']([^"']{2,60})["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tc))) {
    const s = m[1].trim();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

const STOP_POINT_WORDS = /^(手写|算法|实现|原理|面试题|笔试题)/;

/**
 * 从岗位缺口收集候选题输入（不调模型，规则/实录）：
 * ① 缺口 evidence 直指 challenge:<id> 或题库题标题/描述匹配考点 → sourceType=bank，判据取该题测试断言文案；
 * ② 无题库匹配 → sourceType=ai 自动拟写问法，无判据 → upsert 后 status=pending（待核对，不进可评分练习）。
 * 已掌握的缺口 / 已采纳产生的 cand_* 题不重复生成。
 */
export function collectGapCandidateItems(roleId: string): CandidateInput[] {
  if (!hasTable("readiness_gaps")) return [];
  const gaps = db.prepare(
    "SELECT point, evidence, state FROM readiness_gaps WHERE role_id=? ORDER BY priority DESC"
  ).all(roleId) as Array<{ point?: unknown; evidence?: unknown; state?: unknown }>;
  if (!gaps.length) return [];
  let challenges: Array<{ id: string; title: string; description: string; test_code: string }> = [];
  if (hasTable("challenges")) {
    challenges = (db.prepare("SELECT id, title, description, test_code FROM challenges").all() as Array<Record<string, unknown>>)
      .filter((r) => !String(r.id || "").startsWith("cand_"))
      .map((r) => ({ id: String(r.id), title: String(r.title || ""), description: String(r.description || ""), test_code: String(r.test_code || "") }));
  }
  const items: CandidateInput[] = [];
  const seenPoints = new Set<string>();
  for (const g of gaps.slice(0, 20)) {
    const point = String(g.point || "").trim();
    if (!point) continue;
    const np = normalizePoint(point);
    if (!np || seenPoints.has(np)) continue;
    seenPoints.add(np);
    if (String(g.state || "") === "mastered") continue; // 已掌握不再生成候选题
    const display = point;

    let ch: typeof challenges[number] | undefined;
    const direct = /^challenge:([^:]+):/.exec(String(g.evidence || ""));
    if (direct) ch = challenges.find((c) => c.id === direct[1]);
    if (!ch) {
      const core = np.replace(STOP_POINT_WORDS, "");
      ch = challenges.find((c) => {
        const tn = normalizePoint(c.title).replace(STOP_POINT_WORDS, "");
        if (!tn || !core) return false;
        return tn.includes(core) || core.includes(tn);
      });
    }

    if (ch) {
      const criteria = criteriaFromTestCode(ch.test_code);
      const desc = ch.description.replace(/\s+/g, " ").trim();
      items.push({
        roleId, point, display,
        question: `请完成并讲解：${ch.title}`,
        sourceType: "bank",
        sourceUrl: `challenge:${ch.id}`,
        sourceQuote: `题库原题：${ch.title}${desc ? "——" + desc.slice(0, 100) : ""}`,
        reason: criteria.length
          ? `岗位缺口「${display}」匹配题库题「${ch.title}」，判据取自该题测试断言`
          : `岗位缺口「${display}」匹配题库题「${ch.title}」，未提取到测试判据（保留待核对）`,
        criteria,
      });
      continue;
    }

    items.push({
      roleId, point, display,
      question: `请结合项目或学习资料，说明「${display}」的核心原理、实现要点与常见追问。`,
      sourceType: "ai",
      reason: "无相关面经/题库匹配，按岗位缺口自动拟写问法（判据待人工核对）",
      criteria: [],
    });
  }
  return items;
}

/** 从岗位缺口批量生成候选题：幂等（重复点击走 reused），返回与 /api/candidates/generate 同形 */
export function generateCandidatesFromGaps(roleId: string): {
  ok: boolean; created: number; reused: number; candidates: Candidate[]; error?: string;
} {
  if (!roleId) return { ok: false, created: 0, reused: 0, candidates: [], error: "roleId 必填" };
  const items = collectGapCandidateItems(roleId);
  if (!items.length) return { ok: false, created: 0, reused: 0, candidates: [], error: "该岗位暂无可生成候选题的缺口（先解析 JD 生成缺口，或缺口均已掌握）" };
  let created = 0, reused = 0;
  const out: Candidate[] = [];
  for (const item of items) {
    const r = upsertCandidate(item);
    if (!r.ok) continue;
    if (r.reused) reused += 1; else created += 1;
    if (r.candidate) out.push(r.candidate);
  }
  return { ok: true, created, reused, candidates: out };
}

/**
 * 人工标注样本判分校验：完整答案 / 漏答 / 关键词堆砌 / 等价正确答法 / 证据不足。
 * 用共享 judgeAnswer（人工审过的 accept/contradict）逐条判，返回实际判定供误判记录。
 */
export function checkJudging(samples: Array<{ label: string; answer: string; criteria: string[]; expected: string }>): Array<{
  label: string; expected: string; actual: string; state: string; matches: boolean; basis: string;
}> {
  return samples.map((s) => {
    const j: StageJudgement = judgeAnswer(s.answer, s.criteria);
    const actual = j.state === "review" ? "review" : j.passed ? "pass" : "fail";
    return { label: s.label, expected: s.expected, actual, state: j.state, matches: actual === s.expected, basis: j.basis.slice(0, 160) };
  });
}
