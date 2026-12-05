// 项目深挖训练（工单「仓库证据与项目拷打」交付三）：从学习文档/仓库证据进入三层追问 → 复盘 → 漏点接复测。
//
// 与「真实模拟面试」的边界（工单原文）：真实模拟面试只看简历；本项目深挖训练**用仓库材料辅助复盘**
// （每个问题带可点开的 file:line 证据），但不出现在真实面试里。
//
// 三个验收口径：
//   ① 三层追问：实现（评分先写哪）→ 异常（断网重试为什么不重复计分）→ 取舍/证明（如何证明评分
//     影响了桌面推荐）。下一问按证据结论选择（从文档证据来——不是 LLM 现编，可复核）。
//   ② 复盘：用户原话 + 逐条判据命中/遗漏 + 对应证据 + 下一步练习建议；题目缺可信判据时
//     保留回答并标**待核对**（不猜 pass/fail）。
//   ③ 漏点加入现有复测任务：稳定考点标识（topic）关联文档/回答/任务；重复点击与重试只生成
//     一条任务（ensureTask 按 pointKey 复用同考点未关闭任务）；能从复测回到对应问题与证据。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { db } from "./db.mjs";
import { judgeAnswer, normalizeText } from "./scoring-rubric.ts";
import type { StageJudgement } from "./scoring-rubric.ts";
import { ensureTask, getTask } from "./retest.mjs";
import { studyNotesDir } from "./study-files.ts";
import { parseEvidenceAppendix } from "./project-evidence.mjs";
import type { EvidenceConclusion, EvidenceRef } from "./project-evidence.mjs";

// ============================================================
// 存储（自建表，幂等——与 personal-projects 同模式，不动全局迁移版本）
// ============================================================

try {
  db.exec(`CREATE TABLE IF NOT EXISTS deep_dive_sessions (
    id TEXT PRIMARY KEY,
    resume_line TEXT NOT NULL,
    repo_dir TEXT,
    doc_path TEXT,
    plan_json TEXT NOT NULL,      -- DeepDiveQuestion[]
    answers_json TEXT NOT NULL,   -- DeepDiveAnswer[]（含复测任务回链）
    finished INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
} catch { /* 表已存在/库未就绪（调用方兜底） */ }

// ============================================================
// 类型
// ============================================================

/** 一层追问（实现 / 异常 / 取舍证明；证据来自文档证据层——可点开） */
export interface DeepDiveQuestion {
  /** 1=实现 2=异常 3=取舍/证明 */
  layer: 1 | 2 | 3;
  question: string;
  /** 稳定考点标识（关联文档/回答/复测任务——重试不漂移） */
  topic: string;
  /** 判据（来自证据结论；判据不可信时 verifiable=false） */
  keyPoints: string[];
  /** 对应证据（file:line——复盘/复测回链用） */
  evidenceRefs: EvidenceRef[];
  /** 判据是否可信（证据层有结论 → true；仓库无索引/无结论 → false，回答保留待核对） */
  verifiable: boolean;
  /** 判据来源说明（"来自学习文档证据组 N" / "仓库暂无可用索引——需要源码佐证"） */
  basis: string;
}

/** 一条回答（含判定与复测回链） */
export interface DeepDiveAnswer {
  layer: number;
  submissionId: string;
  answer: string;
  /** 判定：hit / partial / miss / review（review = 判据不可信或判不了——待核对） */
  state: "hit" | "partial" | "miss" | "review";
  hits: string[];
  misses: string[];
  basis: string;
  answeredAt: number;
  /** 加入复测后的任务 id（未加 = null） */
  retestTaskId: string | null;
}

export interface DeepDiveSession {
  id: string;
  resumeLine: string;
  repoDir: string;
  docPath: string;
  questions: DeepDiveQuestion[];
  answers: DeepDiveAnswer[];
  finished: boolean;
  createdAt: number;
  updatedAt: number;
}

// ============================================================
// 三层追问计划（从证据结论选题——确定性、可复核）
// ============================================================

const LAYER_LABEL: Record<number, string> = { 1: "实现", 2: "异常", 3: "取舍/证明" };

/** 异常层关键词（从结论里挑"讲失败/边界"的） */
const ABNORMAL_RE = /重试|去重|断网|失败|异常|边界|回滚|超时|幂等/;
/** 证明层关键词（讲测试/验收/证据链的） */
const PROOF_RE = /测试|验收|回归|证明|验证|证据|断言|复测/;

/** 从证据结论建三层问题（无结论 → 通用层 + verifiable=false——"仓库暂无可用索引"口径） */
export function buildQuestionPlan(resumeLine: string, evidence: readonly EvidenceConclusion[]): DeepDiveQuestion[] {
  const usable = evidence.filter((c) => c.claim && (c.refs.length > 0 || c.evidenceType === "user"));
  const pick = (pred: (c: EvidenceConclusion) => boolean, used: Set<string>): EvidenceConclusion | null => {
    const hit = usable.find((c) => !used.has(c.claim) && pred(c) && c.refs.length > 0);
    return hit || null;
  };
  const used = new Set<string>();
  const questions: DeepDiveQuestion[] = [];
  // L1 实现：第一条带源码引用的结论（评分先写哪）
  const q1 = pick((c) => c.evidenceType === "source" || c.evidenceType === "test", used);
  used.add(q1?.claim || "");
  // L2 异常：讲失败/重试/去重的结论
  const q2 = pick((c) => ABNORMAL_RE.test(c.claim) || ABNORMAL_RE.test(c.conditions || ""), used);
  used.add(q2?.claim || "");
  // L3 取舍/证明：讲测试/验收/证明的结论
  const q3 = pick((c) => PROOF_RE.test(c.claim) || PROOF_RE.test(c.boundaries || ""), used);
  used.add(q3?.claim || "");
  const seed = [q1, q2, q3];
  for (const layer of [1, 2, 3] as const) {
    const c = seed[layer - 1];
    const q = questionForLayer(layer, resumeLine, c);
    questions.push(q);
  }
  return questions;
}

/** 层 → 问题模板（证据结论给判据与措辞；无证据 → 通用问题 + 明示需要源码佐证） */
function questionForLayer(layer: 1 | 2 | 3, resumeLine: string, c: EvidenceConclusion | null): DeepDiveQuestion {
  const topicBase = c
    ? normalizeText(c.claim).slice(0, 24) || c.claim.slice(0, 24)
    : "";
  if (!c) {
    // 仓库暂无可用索引：仍能完成简历追问，但明确"哪些判断还需要源码佐证"
    const generic: Record<number, string> = {
      1: `围绕简历这句「${resumeLine.slice(0, 40)}」：它的核心实现在哪个模块？数据先写到哪里？`,
      2: `这条描述里，失败/边界场景（断网、重试、并发）是怎么处理的？为什么不会出错？`,
      3: `你拿什么证明这段描述是真的（测试/验收记录/数据）？做错了会先坏在哪里？`,
    };
    return {
      layer, question: generic[layer], topic: `深挖·${resumeLine.slice(0, 16)}·${LAYER_LABEL[layer]}`,
      keyPoints: [], evidenceRefs: [], verifiable: false,
      basis: "仓库暂无可用索引——本题判据待源码佐证（回答保留待核对）",
    };
  }
  const stems: Record<number, string> = {
    1: `结合「${c.claim.slice(0, 30)}」：具体实现是什么？（数据/状态先写到哪里、核心步骤）`,
    2: `「${c.claim.slice(0, 30)}」——失败/边界场景怎么处理？为什么不会出错？`,
    3: `你怎么证明「${c.claim.slice(0, 30)}」是对的？拿什么测试/记录说服面试官？`,
  };
  return {
    layer,
    question: stems[layer],
    topic: `深挖·${topicBase}`,
    // 判据只放结论本体：conditions 是"适用条件"（说明何时成立），不是要求用户复述的评分要点——
    // 把条件当判据会让正确改述被误判 partial（首轮实测踩过）。
    keyPoints: [c.claim.slice(0, 120)],
    evidenceRefs: c.refs,
    verifiable: true,
    basis: `来自学习文档证据（${c.source}）${c.conditions ? `；适用条件：${c.conditions.slice(0, 80)}` : ""}`,
  };
}

// ============================================================
// 会话存取
// ============================================================

function rowToSession(r: Record<string, unknown>): DeepDiveSession {
  return {
    id: String(r.id), resumeLine: String(r.resume_line), repoDir: String(r.repo_dir || ""),
    docPath: String(r.doc_path || ""),
    questions: JSON.parse(String(r.plan_json || "[]")) as DeepDiveQuestion[],
    answers: JSON.parse(String(r.answers_json || "[]")) as DeepDiveAnswer[],
    finished: Number(r.finished) === 1,
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}
export function getDeepDiveSession(id: string): DeepDiveSession | null {
  try {
    const r = db.prepare("SELECT * FROM deep_dive_sessions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return r ? rowToSession(r) : null;
  } catch { return null; }
}
function saveSession(s: DeepDiveSession): void {
  db.prepare(
    `INSERT OR REPLACE INTO deep_dive_sessions (id, resume_line, repo_dir, doc_path, plan_json, answers_json, finished, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(s.id, s.resumeLine, s.repoDir, s.docPath, JSON.stringify(s.questions), JSON.stringify(s.answers), s.finished ? 1 : 0, s.createdAt, Date.now());
}

/** 证据结论 → 会话（Mashiro 验收路径：文档证据层产出 conclusions → startDeepDive） */
export function startDeepDive(input: {
  resumeLine: string;
  repoDir?: string;
  docPath?: string;
  /** 已解析的证据结论（来自学习文档/仓库分析；缺省 = 仓库暂无可用索引） */
  evidence?: readonly EvidenceConclusion[];
}): { ok: boolean; session?: DeepDiveSession; error?: string } {
  const resumeLine = String(input.resumeLine || "").trim();
  if (!resumeLine) return { ok: false, error: "请先选一条简历描述（或输入要准备的模块）" };
  const evidence = input.evidence || [];
  const session: DeepDiveSession = {
    id: `dd_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    resumeLine, repoDir: input.repoDir || "", docPath: input.docPath || "",
    questions: buildQuestionPlan(resumeLine, evidence),
    answers: [], finished: false,
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  try { saveSession(session); } catch (e) {
    return { ok: false, error: `会话写入失败：${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
  }
  return { ok: true, session };
}

// ============================================================
// 作答与判定
// ============================================================

/**
 * 提交一层回答：
 * - 判据可信 → judgeAnswer 逐条判（hit/partial/miss + 依据）；
 * - 判据不可信（verifiable=false）→ 保留原话并标 review（待核对——不猜 pass/fail）。
 * 幂等：同 submissionId 重放返回已存结果，不重复判定。
 */
export function answerDeepDive(sessionId: string, input: { layer: number; answer: string; submissionId: string }): {
  ok: boolean; error?: string; replayed?: boolean; answer?: DeepDiveAnswer; session?: DeepDiveSession;
} {
  const s = getDeepDiveSession(sessionId);
  if (!s) return { ok: false, error: "追问会话不存在（检查 sessionId）" };
  const layer = Math.floor(Number(input.layer));
  const q = s.questions.find((x) => x.layer === layer);
  if (!q) return { ok: false, error: `第 ${input.layer} 层不在追问计划里` };
  const submissionId = String(input.submissionId || "").trim();
  if (!submissionId) return { ok: false, error: "submissionId 必填（幂等键）" };
  const answer = String(input.answer || "").trim();
  if (!answer) return { ok: false, error: "回答为空——写点什么再提交" };
  const existing = s.answers.find((a) => a.submissionId === submissionId);
  if (existing) return { ok: true, replayed: true, answer: existing, session: s };

  let verdict: Pick<DeepDiveAnswer, "state" | "hits" | "misses" | "basis">;
  if (!q.verifiable || !q.keyPoints.length) {
    verdict = {
      state: "review", hits: [], misses: [],
      basis: "本题缺少可信判据（仓库暂无可用索引）——回答已保留，标为待核对；补齐源码佐证后可重新判定。",
    };
  } else {
    const j = judgeAnswer(answer, q.keyPoints) as StageJudgement;
    verdict = {
      state: j.state === "pass" ? "hit" : j.state === "fail" ? "miss" : j.state === "review" ? "review" : "partial",
      hits: [...(j.hits || [])],
      misses: [...(j.misses || [])],
      basis: j.basis || "",
    };
  }
  const record: DeepDiveAnswer = {
    layer, submissionId, answer, ...verdict,
    answeredAt: Date.now(), retestTaskId: null,
  };
  s.answers = s.answers.filter((a) => a.layer !== layer); // 同层重评：替换旧答案（历史凭 submissionId 追溯）
  s.answers.push(record);
  s.updatedAt = Date.now();
  try { saveSession(s); } catch (e) {
    return { ok: false, error: `回答写入失败：${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
  }
  return { ok: true, answer: record, session: s };
}

// ============================================================
// 复盘（用户原话 + 判据 + 证据 + 下一步）
// ============================================================

export interface DeepDiveReviewItem {
  layer: number;
  question: string;
  topic: string;
  answer: string | null;      // 用户原话（未答 = null）
  state: DeepDiveAnswer["state"] | "unanswered";
  hits: string[];
  misses: string[];
  basis: string;
  evidenceRefs: EvidenceRef[];
  nextStep: string;           // 下一步练习建议
}

/** 复盘：每层一页——原话/判定/证据/下一步（漏答层的下一步=加入定点复测） */
export function reviewDeepDive(sessionId: string): { ok: boolean; session?: DeepDiveSession; review?: DeepDiveReviewItem[]; error?: string } {
  const s = getDeepDiveSession(sessionId);
  if (!s) return { ok: false, error: "追问会话不存在" };
  const review = s.questions.map((q) => {
    const a = s.answers.find((x) => x.layer === q.layer) || null;
    const missed = !!a && (a.state === "miss" || a.state === "partial");
    const nextStep = missed
      ? `加入定点复测：隔天换问法闭卷再答（漏点：${(a?.misses[0] || q.keyPoints[0] || "该考点").slice(0, 40)}）`
      : a?.state === "review"
        ? "补齐源码佐证后再判定（当前为待核对）"
        : a ? "通过——下一步看下一层追问" : "先答这一层";
    const state: DeepDiveReviewItem["state"] = a ? a.state : "unanswered";
    return {
      layer: q.layer, question: q.question, topic: q.topic,
      answer: a?.answer ?? null, state,
      hits: a?.hits || [], misses: a?.misses || [], basis: a?.basis || q.basis,
      evidenceRefs: q.evidenceRefs, nextStep,
    };
  });
  return { ok: true, session: s, review };
}

// ============================================================
// 漏点 → 现有复测任务（复用同考点未完成任务；重复点击/重试只一条）
// ============================================================

/** 把某层漏点加入定点复测（幂等：任务复用 + (session,layer) 记录回链，重试不新建） */
export function addGapToRetest(sessionId: string, layer: number): {
  ok: boolean; error?: string; task?: { id: string; point: string; reused: boolean }; answer?: DeepDiveAnswer;
} {
  const s = getDeepDiveSession(sessionId);
  if (!s) return { ok: false, error: "追问会话不存在" };
  const q = s.questions.find((x) => x.layer === Math.floor(Number(layer)));
  if (!q) return { ok: false, error: `第 ${layer} 层不在追问计划里` };
  const a = s.answers.find((x) => x.layer === q.layer);
  if (!a) return { ok: false, error: "这一层还没作答——先答再加复测" };
  if (a.state === "hit") return { ok: false, error: "这层已通过，不需要复测" };
  // 已回链的任务直接返回（重复点击不重复建）
  if (a.retestTaskId) {
    const t = getTask(a.retestTaskId);
    if (t) return { ok: true, task: { id: t.id, point: t.point, reused: true }, answer: a };
  }
  const ensured = ensureTask({
    point: q.topic,                       // 稳定考点标识 = topic（文档/回答/任务三方同一 ID）
    display: q.question.slice(0, 100),
    source: "interview",
    reason: `项目深挖漏答（第 ${q.layer} 层·${LAYER_LABEL[q.layer]}）：${(a.misses[0] || q.keyPoints[0] || q.question).slice(0, 80)}`,
    reuseAcrossSources: true,             // 复用同考点任意来源的未关闭任务（手机/桌面/深挖同一条）
  });
  if (!ensured.ok || !ensured.task) return { ok: false, error: ensured.error || "复测任务创建失败" };
  a.retestTaskId = ensured.task.id;
  s.updatedAt = Date.now();
  saveSession(s);
  return { ok: true, task: { id: ensured.task.id, point: ensured.task.point, reused: !!ensured.reused }, answer: a };
}

// ============================================================
// 从复测回到问题与证据（"能从复测回到对应问题与证据"）
// ============================================================

/** 按考点 topic 找深挖问题（复测任务 → 原问题 + 证据 + 该层回答） */
export function findDeepDiveByTopic(topic: string): Array<{ sessionId: string; layer: number; question: string; answer: string | null; state: string; evidenceRefs: EvidenceRef[]; resumeLine: string }> {
  const clean = normalizeText(topic);
  const out: Array<{ sessionId: string; layer: number; question: string; answer: string | null; state: string; evidenceRefs: EvidenceRef[]; resumeLine: string }> = [];
  try {
    const rows = db.prepare("SELECT * FROM deep_dive_sessions ORDER BY updated_at DESC LIMIT 100").all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const s = rowToSession(r);
      for (const q of s.questions) {
        if (normalizeText(q.topic) !== clean && !q.topic.includes(topic) && !topic.includes(q.topic)) continue;
        const a = s.answers.find((x) => x.layer === q.layer) || null;
        out.push({
          sessionId: s.id, layer: q.layer, question: q.question,
          answer: a?.answer ?? null, state: a?.state ?? "unanswered",
          evidenceRefs: q.evidenceRefs, resumeLine: s.resumeLine,
        });
      }
    }
  } catch { /* 表未建 → 空 */ }
  return out;
}

/** 学习文档路径是否可读（UI 入口校验——文档缺失时仍可无文档开深挖） */
export function docReadable(docPath: string): boolean {
  if (!docPath || !existsSync(docPath)) return false;
  try { return readFileSync(docPath, "utf8").length > 200; } catch { return false; }
}

// ============================================================
// 学习文档发现与证据还原（桌面入口：选文档 → 深挖）
// ============================================================

/** 列出可用的项目学习文档（output/study_notes/项目·X-学习文档.md——UI 下拉用） */
export function listDeepDiveDocs(): Array<{ path: string; name: string; hasEvidence: boolean }> {
  const out: Array<{ path: string; name: string; hasEvidence: boolean }> = [];
  try {
    const dir = studyNotesDir();
    if (!existsSync(dir)) return out;
    for (const f of readdirSync(dir).sort()) {
      if (!f.startsWith("项目·") || !f.endsWith("-学习文档.md")) continue;
      const p = path.join(dir, f);
      let hasEvidence = false;
      try { hasEvidence = readFileSync(p, "utf8").includes("## 证据附录"); } catch { /* 读不了当没有 */ }
      out.push({ path: p, name: f.replace(/^项目·/, "").replace(/-学习文档\.md$/, ""), hasEvidence });
    }
  } catch { /* 目录不存在 → 空 */ }
  return out;
}

/** 从学习文档还原证据结论（解析「## 证据附录」；没有 → 空数组，走"无索引"路径——不伪造） */
export function evidenceFromDoc(docPath: string): EvidenceConclusion[] {
  if (!docReadable(docPath)) return [];
  try {
    return parseEvidenceAppendix(readFileSync(docPath, "utf8"));
  } catch { return []; }
}
