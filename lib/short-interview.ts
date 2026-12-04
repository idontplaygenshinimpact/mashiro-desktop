// 短面试（移动端三题文字轮）：会话续接 / 同答案重评 / 漏答转复习
//
// 设计要点：
//  - 会话落库（不与进程内存绑定）：中途退出、强制停止后重开都能续上；
//  - 提交幂等：submission_id 唯一，评分超时后用同一 ID 重发只写一次，且能重新给结果；
//  - 评分依据来自卡上的 keyPoints（发布时由桌面带入），缺省时从参考答案的"答对标准"解析；
//  - 不依赖外部模型：按要点逐条判定，给出"命中/遗漏 + 依据"，离线/无 key 也能跑。
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { CardSyncStore, SyncedCard } from "./card-sync.ts";
import { judgeAnswer, coversPoint, type PointJudgement, type StageState } from "./scoring-rubric.ts";

/** 一轮题数 */
export const QUESTIONS_PER_SESSION = 3;

export interface SiQuestion {
  cardId: string;
  question: string;
  sourceId: string;
  index: number;
}

export interface SiAnswer {
  cardId: string;
  submissionId: string;
  answer: string;
  /** null = 待复核（既不算通过也不算失败） */
  passed: boolean | null;
  state: StageState;
  hits: string[];
  misses: string[];
  /** 逐条判据的判定与依据（能对照用户原话） */
  points: PointJudgement[];
  basis: string;
  answeredAt: number | null;
}

export interface SiSession {
  id: string;
  createdAt: number;
  status: "active" | "finished";
  questions: SiQuestion[];
  answers: SiAnswer[];
}

export interface GradeResult {
  /** null = 待复核 */
  passed: boolean | null;
  state: StageState;
  hits: string[];
  misses: string[];
  basis: string;
  /** 逐条判定（判据 + 结论 + 依据），结果页用它对照用户原话 */
  points: PointJudgement[];
  /** 漏答时的下一步：建议回到哪张卡/哪个要点复习 */
  reviewHint: { cardId: string; question: string; points: string[] } | null;
}

interface SessionRow {
  id: string;
  created_at: number;
  status: string;
  question_ids: string;
}

interface AnswerRow {
  card_id: string;
  submission_id: string;
  answer: string;
  passed: number | null;
  verdict: string;
  answered_at: number;
}

/** 从参考答案里解析"答对标准：① … ② …"这类要点（旧卡没带 keyPoints 时兜底） */
export function parseKeyPoints(answer: string): string[] {
  const text = String(answer || "");
  const m = text.match(/答对标准[:：]\s*([\s\S]+)$/);
  const source = m ? m[1] : text;
  return source
    .split(/[①②③④⑤⑥⑦⑧⑨⑩]|[；;]\s*|\n+/)
    .map((s) => s.replace(/^[\s、，,。.]+|[\s。.]+$/g, "").trim())
    .filter((s) => s.length >= 2 && s.length <= 60)
    .slice(0, 8);
}

/** 判定单条要点是否被回答覆盖：整条包含，或命中去掉虚词后的核心片段 */
export { coversPoint };

/** 逐条判定（判据 + 等价说法 + 明确答反）：见 lib/scoring-rubric.ts */
export function gradeAnswer(card: SyncedCard, answer: string): GradeResult {
  const points = (card.keyPoints?.length ? card.keyPoints : parseKeyPoints(card.answer)).slice(0, 8);
  const text = String(answer || "");
  if (!points.length) {
    // 没有要点可判定：如实说明，不假装通过
    return {
      passed: null, state: "review", hits: [], misses: [], points: [],
      basis: "这张卡还没有可判定的评分要点，已标记待复核——请回桌面补充参考答案或要点后重评。",
      reviewHint: null,
    };
  }
  const judged = judgeAnswer(text, points);
  return {
    passed: judged.passed,
    state: judged.state,
    hits: judged.hits,
    misses: judged.misses,
    basis: judged.basis,
    points: judged.points,
    // 只有真正判出遗漏/答反才给复习入口；待复核不冒充"你答错了"
    reviewHint: judged.state === "review" || judged.state === "pass"
      ? null
      : { cardId: card.id, question: card.question, points: judged.misses.length ? judged.misses : judged.contradicted },
  };
}

/** 短面试存储：挂在 card-sync 的同一个 SQLite 上（同一份数据、同一处备份） */
export class ShortInterviewStore {
  private readonly db: DatabaseSync;
  private readonly cards: CardSyncStore;

  constructor(db: DatabaseSync, cards: CardSyncStore) {
    this.db = db;
    this.cards = cards;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS si_sessions (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        question_ids TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS si_answers (
        session_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        submission_id TEXT NOT NULL UNIQUE,
        answer TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL DEFAULT '',
        passed INTEGER,
        answered_at INTEGER NOT NULL,
        graded_at INTEGER,
        PRIMARY KEY (session_id, card_id)
      );
      CREATE INDEX IF NOT EXISTS idx_si_answers_session ON si_answers(session_id);
      -- 手机「加入定点复测」请求：桌面下次回流时消费，按同考点复用未完成任务。
      -- request_id 幂等（重复点击/网络重试用同一个），(session_id, card_id) 唯一（不同次点击也只留一条）。
      CREATE TABLE IF NOT EXISTS si_retest_requests (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        question TEXT NOT NULL DEFAULT '',
        misses TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        UNIQUE (session_id, card_id)
      );
    `);
  }

  /** 选 3 题：优先薄弱（上次评分低）与已到期，其次最近复习，最后按 ID 稳定排序 */
  private pickCards(limit: number): SyncedCard[] {
    const all = this.cards.changes(0, 500).cards;
    // changes 返回的是变更流（同卡多版本），取每张卡的最新快照
    const latest = new Map<string, SyncedCard>();
    for (const c of all) {
      const seen = latest.get(c.id);
      if (!seen || c.version >= seen.version) latest.set(c.id, c);
    }
    const now = Date.now();
    return [...latest.values()]
      .sort((a, b) => {
        const weakA = a.lastRating == null ? 0 : (3 - a.lastRating);
        const weakB = b.lastRating == null ? 0 : (3 - b.lastRating);
        if (weakA !== weakB) return weakB - weakA;
        const dueA = a.nextDueAt <= now ? 0 : 1;
        const dueB = b.nextDueAt <= now ? 0 : 1;
        if (dueA !== dueB) return dueA - dueB;
        return (a.lastReviewedAt ?? 0) - (b.lastReviewedAt ?? 0);
      })
      .slice(0, limit);
  }

  /** 开一轮：题目快照落库，返回 sessionId 与三题 */
  start(now = Date.now()): { ok: true; session: SiSession } | { ok: false; error: string } {
    const cards = this.pickCards(QUESTIONS_PER_SESSION);
    if (!cards.length) return { ok: false, error: "NO_CARDS" };
    const questions: SiQuestion[] = cards.map((c, i) => ({
      cardId: c.id, question: c.question, sourceId: c.sourceId, index: i,
    }));
    const id = "si_" + randomUUID();
    this.db.prepare("INSERT INTO si_sessions (id, created_at, status, question_ids) VALUES (?,?,?,?)")
      .run(id, now, "active", JSON.stringify(questions.map((q) => q.cardId)));
    return { ok: true, session: { id, createdAt: now, status: "active", questions, answers: [] } };
  }

  /** 读会话（续接）：带每题已答结果 */
  get(sessionId: string): SiSession | null {
    const row = this.db.prepare("SELECT id, created_at, status, question_ids FROM si_sessions WHERE id=?")
      .get(sessionId) as unknown as SessionRow | undefined;
    if (!row) return null;
    const ids = JSON.parse(row.question_ids) as string[];
    const cards = new Map<string, SyncedCard>();
    for (const c of this.cards.changes(0, 500).cards) {
      const seen = cards.get(c.id);
      if (!seen || c.version >= seen.version) cards.set(c.id, c);
    }
    const questions: SiQuestion[] = ids.map((id, i) => {
      const card = cards.get(id);
      return { cardId: id, question: card?.question ?? "(卡片已不存在)", sourceId: card?.sourceId ?? "", index: i };
    });
    const rows = this.db.prepare(
      "SELECT card_id, submission_id, answer, passed, verdict, answered_at FROM si_answers WHERE session_id=? ORDER BY answered_at",
    ).all(sessionId) as unknown as AnswerRow[];
    const answers: SiAnswer[] = rows.map((r) => {
      const v = r.verdict ? JSON.parse(r.verdict) as {
        state?: StageState; hits?: string[]; misses?: string[]; basis?: string; points?: PointJudgement[];
      } : {};
      const passed = r.passed == null ? null : r.passed === 1;
      const state: StageState = v.state || (passed === true ? "pass" : passed === false ? "fail" : "review");
      return {
        cardId: r.card_id, submissionId: r.submission_id, answer: r.answer,
        passed, state,
        hits: v.hits ?? [], misses: v.misses ?? [], points: v.points ?? [], basis: v.basis ?? "",
        answeredAt: r.answered_at ?? null,
      };
    });
    return { id: row.id, createdAt: row.created_at, status: row.status === "finished" ? "finished" : "active", questions, answers };
  }

  /**
   * 提交/重评一题。
   * - 同 submissionId 重发：返回已存结果（不重复判分）；
   * - 同 session+card 已有不同 submissionId：视为重评，覆盖该题结果（保留旧 submission 的唯一性约束）。
   */
  answer(input: { sessionId: string; cardId: string; submissionId: string; answer: string }, now = Date.now()):
    { ok: true; session: SiSession; result: GradeResult; replayed: boolean } | { ok: false; error: string } {
    const session = this.get(input.sessionId);
    if (!session) return { ok: false, error: "SESSION_NOT_FOUND" };
    if (!session.questions.some((q) => q.cardId === input.cardId)) return { ok: false, error: "CARD_NOT_IN_SESSION" };

    const replay = this.db.prepare(
      "SELECT card_id, submission_id, answer, passed, verdict, answered_at FROM si_answers WHERE submission_id=?",
    ).get(input.submissionId) as unknown as AnswerRow | undefined;
    if (replay) {
      const v = JSON.parse(replay.verdict || "{}") as {
        state?: StageState; passed?: boolean | null; hits?: string[]; misses?: string[]; basis?: string; points?: PointJudgement[];
      };
      // 重放要给出与首次一致的完整结果：reviewHint 按未命中/答反的要点重建（verdict 只存判定本身）
      const replayCard = this.cards.changes(0, 500).cards.filter((c) => c.id === replay.card_id).at(-1);
      const state: StageState = v.state || (v.passed === true ? "pass" : v.passed === false ? "fail" : "review");
      const reviewPoints = (v.misses ?? []).length ? (v.misses ?? []) : [];
      const reviewHint = state === "pass" || state === "review" || !replayCard
        ? null
        : {
          cardId: replayCard.id, question: replayCard.question,
          points: reviewPoints.length ? reviewPoints : (v.points ?? []).filter((p) => p.verdict === "contradict").map((p) => p.point),
        };
      const fresh = this.get(input.sessionId)!;
      return {
        ok: true, session: fresh, replayed: true,
        result: {
          passed: v.passed ?? (state === "pass" ? true : state === "review" ? null : false),
          state, hits: v.hits ?? [], misses: v.misses ?? [], basis: v.basis ?? "",
          points: v.points ?? [], reviewHint,
        },
      };
    }

    const card = this.cards.changes(0, 500).cards.filter((c) => c.id === input.cardId).at(-1);
    if (!card) return { ok: false, error: "CARD_NOT_FOUND" };
    const result = gradeAnswer(card, input.answer);
    const verdict = JSON.stringify({
      state: result.state, passed: result.passed,
      hits: result.hits, misses: result.misses, basis: result.basis, points: result.points,
    });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // 同一题重评：先删旧行（旧 submission 退出唯一约束，但历史可通过 submissionId 追溯）
      this.db.prepare("DELETE FROM si_answers WHERE session_id=? AND card_id=?").run(input.sessionId, input.cardId);
      this.db.prepare(
        `INSERT INTO si_answers (session_id, card_id, submission_id, answer, verdict, passed, answered_at, graded_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(
        input.sessionId, input.cardId, input.submissionId, input.answer, verdict,
        // 待复核写 NULL：既不算通过也不算失败，后续可重评
        result.passed === null ? null : result.passed ? 1 : 0,
        now, now,
      );
      const answered = this.db.prepare("SELECT COUNT(*) c FROM si_answers WHERE session_id=?").get(input.sessionId) as unknown as { c: number };
      const status = answered.c >= session.questions.length ? "finished" : "active";
      this.db.prepare("UPDATE si_sessions SET status=? WHERE id=?").run(status, input.sessionId);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { ok: true, session: this.get(input.sessionId)!, result, replayed: false };
  }

  /**
   * 手机端「加入定点复测」。
   * 幂等双保险：同 requestId 直接返回（网络重试）；同 (session, card) 唯一（反复点击只留一条）。
   */
  requestRetest(input: { sessionId: string; cardId: string; requestId: string }, now = Date.now()):
    { ok: true; requestId: string; duplicated: boolean; cardId: string } | { ok: false; error: string } {
    const session = this.get(input.sessionId);
    if (!session) return { ok: false, error: "SESSION_NOT_FOUND" };
    const q = session.questions.find((x) => x.cardId === input.cardId);
    const answer = session.answers.find((a) => a.cardId === input.cardId);
    // 只接受"这一轮真的答过且没通过"的题：没答过就加复测等于凭空造漏点
    if (!q) return { ok: false, error: "CARD_NOT_IN_SESSION" };
    if (!answer) return { ok: false, error: "NOT_ANSWERED" };
    if (answer.passed === true) return { ok: false, error: "ALREADY_PASSED" };
    const misses = answer.misses.length
      ? answer.misses
      : answer.points.filter((p) => p.verdict === "contradict").map((p) => p.point);

    const existing = this.db.prepare(
      "SELECT request_id FROM si_retest_requests WHERE request_id=? OR (session_id=? AND card_id=?)",
    ).get(input.requestId, input.sessionId, input.cardId) as { request_id?: unknown } | undefined;
    if (existing) return { ok: true, requestId: String(existing.request_id), duplicated: true, cardId: input.cardId };

    this.db.prepare(
      `INSERT INTO si_retest_requests (request_id, session_id, card_id, question, misses, state, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(input.requestId, input.sessionId, input.cardId, q.question, JSON.stringify(misses), "pending", now);
    return { ok: true, requestId: input.requestId, duplicated: false, cardId: input.cardId };
  }

  /** 桌面增量消费用：按 rowid 游标取待处理请求 */
  listRetestRequests(after = 0, limit = 50): {
    cursor: number; hasMore: boolean;
    requests: Array<{ seq: number; requestId: string; sessionId: string; cardId: string; question: string; misses: string[]; createdAt: number }>;
  } {
    const rows = this.db.prepare(
      "SELECT rowid AS seq, request_id, session_id, card_id, question, misses, created_at FROM si_retest_requests WHERE rowid > ? ORDER BY rowid LIMIT ?",
    ).all(Math.max(0, Number(after) || 0), limit + 1) as Array<Record<string, unknown>>;
    const page = rows.slice(0, limit);
    return {
      cursor: Number(page.at(-1)?.seq) || Math.max(0, Number(after) || 0),
      hasMore: rows.length > limit,
      requests: page.map((r) => ({
        seq: Number(r.seq), requestId: String(r.request_id), sessionId: String(r.session_id),
        cardId: String(r.card_id), question: String(r.question || ""),
        misses: (() => { try { const v = JSON.parse(String(r.misses || "[]")); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })(),
        createdAt: Number(r.created_at) || 0,
      })),
    };
  }

  summary(sessionId: string): {
    session: SiSession;
    passedCount: number;
    reviewCount: number;
    reviewTasks: Array<{ cardId: string; question: string; points: string[]; state: StageState }>;
  } | null {
    const session = this.get(sessionId);
    if (!session) return null;
    const reviewTasks: Array<{ cardId: string; question: string; points: string[]; state: StageState }> = [];
    let passedCount = 0;
    let reviewCount = 0;
    for (const a of session.answers) {
      if (a.passed === true) { passedCount += 1; continue; }
      if (a.state === "review") { reviewCount += 1; continue; } // 待复核不算漏点，不给"去复习"
      const q = session.questions.find((x) => x.cardId === a.cardId);
      if (q) {
        reviewTasks.push({
          cardId: a.cardId, question: q.question, state: a.state,
          points: a.misses.length ? a.misses : a.points.filter((p) => p.verdict === "contradict").map((p) => p.point),
        });
      }
    }
    return { session, passedCount, reviewCount, reviewTasks };
  }
}
