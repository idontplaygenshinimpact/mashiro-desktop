// 首页、对话工具和判题共用专项练习的客观证据。
import { createHash, randomUUID } from "node:crypto";
import { db, withTx } from "./db.ts";
import { applyChallengeFeedback, getChallenges, runChallengeCode } from "./ai-career.ts";
import type { ChallengeDetail, ChallengeRunResult } from "./ai-career.ts";
import { buildFeedbackTip, recordLearningEvent } from "./learning-plan.ts";
import { challengeIdFromSource } from "./card-source.ts";

const DEFAULT_MINUTES = 15;
const taskIdFor = (challengeId: string) => `practice:${challengeId}`;

export interface PracticeSuggestion {
  taskId: string;
  challengeId: string;
  title: string;
  mode: "core" | "acm";
  minutes: number;
  reason: string;
}

export function nextPractice(minutes = DEFAULT_MINUTES): PracticeSuggestion | null {
  const latest = db.prepare(
    "SELECT challenge_id, passed, seq FROM practice_attempts WHERE seq IN (SELECT MAX(seq) FROM practice_attempts GROUP BY challenge_id)",
  ).all() as Array<{ challenge_id: string; passed: number; seq: number }>;
  const evidence = new Map(latest.map((row) => [row.challenge_id, row]));
  // 手机回流评分（practice:<challengeId>）也是客观证据：评分为 Again/Hard 的题优先重练。
  const synced = db.prepare(
    "SELECT source_id, rating, version FROM sync_consumed_reviews WHERE linked=1 AND source_id LIKE 'practice:%'",
  ).all() as Array<{ source_id: string; rating: number; version: number }>;
  const phone = new Map<string, { rating: number; version: number }>();
  for (const row of synced) {
    // 按稳定题目 ID 关联：sourceId 可能带 " · 牛客 TOP101" 来源后缀，
    // 后缀不是题目 ID（直接切片会让手机评分匹配不到任何题，推荐看起来"没变化"）。
    const id = challengeIdFromSource(row.source_id);
    if (!id) continue;
    const prev = phone.get(id);
    if (!prev || row.version >= prev.version) phone.set(id, { rating: Number(row.rating), version: Number(row.version) });
  }
  const candidates = getChallenges().flatMap((challenge) => {
    const attempt = evidence.get(challenge.id);
    if (!challenge.judgeable || (attempt ? attempt.passed === 1 : challenge.done)) return [];
    const phoneReview = phone.get(challenge.id);
    return [{ challenge, attempt, wrong: attempt ? attempt.passed === 0 : challenge.wrongCount > 0, phoneWrong: phoneReview ? phoneReview.rating <= 1 : false }];
  });

  const selected = candidates.sort((a, b) => {
    const fitsA = a.challenge.timeLimit <= minutes;
    const fitsB = b.challenge.timeLimit <= minutes;
    return Number(fitsB) - Number(fitsA)
      || Number(b.phoneWrong) - Number(a.phoneWrong)
      || Number(b.wrong) - Number(a.wrong)
      || (b.attempt?.seq ?? 0) - (a.attempt?.seq ?? 0)
      || b.challenge.wrongCount - a.challenge.wrongCount
      || a.challenge.difficulty - b.challenge.difficulty
      || b.challenge.frequency - a.challenge.frequency
      || a.challenge.timeLimit - b.challenge.timeLimit
      || a.challenge.id.localeCompare(b.challenge.id);
  })[0];
  if (!selected) return null;
  const { challenge, attempt, wrong } = selected;
  return {
    taskId: taskIdFor(challenge.id),
    challengeId: challenge.id,
    title: challenge.title,
    mode: challenge.mode === "acm" ? "acm" : "core",
    minutes: challenge.timeLimit,
    reason: selected.phoneWrong
      ? "手机复习标记为未掌握，建议先重练这题"
      : wrong
        ? (attempt ? "上次自动判题未通过，建议重做" : "这题曾被标记为错题，建议重做")
        : "从一道可自动判题的题开始，建立练习记录",
  };
}

interface ResultPayload extends ChallengeRunResult {
  ok: true;
  attempt: { submissionId: string; taskId: string; recorded: true };
  reflow: { done?: boolean; wrong?: boolean; title: string };
  tip: unknown;
}

type Reply =
  | { status: 200; body: ResultPayload }
  | { status: 409 | 503; body: { ok: false; error: string } };

interface SavedAttempt { code_hash: string; result_json: string }
const inFlight = new Map<string, { codeHash: string; reply: Promise<Reply> }>();

function fromSaved(saved: SavedAttempt, codeHash: string): Reply {
  if (saved.code_hash !== codeHash) {
    return { status: 409, body: { ok: false, error: "同一提交 ID 已用于另一份作答，请重新提交" } };
  }
  return { status: 200, body: JSON.parse(saved.result_json) as ResultPayload };
}

function findAttempt(submissionId: string): SavedAttempt | undefined {
  return db.prepare("SELECT code_hash, result_json FROM practice_attempts WHERE submission_id=?")
    .get(submissionId) as unknown as SavedAttempt | undefined;
}

async function judgeAndRecord(
  detail: ChallengeDetail,
  userCode: string,
  submissionId: string,
  codeHash: string,
): Promise<Reply> {
  const r = await runChallengeCode({
    userCode,
    testCode: detail.testCode,
    skeleton: detail.skeleton,
    mode: detail.mode,
    cases: detail.ioCases,
  });
  if (r.unavailable) return { status: 503, body: { ok: false, error: r.error || "判题未完成，请重试" } };

  const taskId = taskIdFor(detail.id);
  const { reply, applied } = withTx(() => {
    const previous = findAttempt(submissionId);
    if (previous) return { reply: fromSaved(previous, codeHash), applied: false };
    const updated = r.success
      ? db.prepare("UPDATE challenges SET done=1, done_at=? WHERE id=?").run(Date.now(), detail.id)
      : db.prepare("UPDATE challenges SET wrong_count=wrong_count+1 WHERE id=?").run(detail.id);
    if (!updated.changes) throw new Error("判题结果未保存，题目已被移除");
    const progress = {
      topic: detail.title,
      kind: "challenge_done",
      result: r.success ? "pass" : "fail",
      quality: r.success ? 1 : 0,
      durationMs: r.durationMs,
    };
    const { ok, error, planId } = recordLearningEvent(progress);
    if (!ok) throw new Error(error || "判题记录未保存");
    let tip: unknown = null;
    try { tip = buildFeedbackTip({ ...progress, planId }); } catch { /* 可选反馈 */ }
    const body: ResultPayload = {
      ...r, ok: true, tip,
      attempt: { taskId, submissionId, recorded: true },
      reflow: { title: detail.title, ...(r.success ? { done: true } : { wrong: true }) },
    };
    db.prepare(
      "INSERT INTO practice_attempts (submission_id, challenge_id, code_hash, passed, result_json) VALUES (?, ?, ?, ?, ?)",
    ).run(submissionId, detail.id, codeHash, r.success ? 1 : 0, JSON.stringify(body));
    return { reply: { status: 200 as const, body }, applied: true };
  });

  if (applied) applyChallengeFeedback(detail, r.success);
  return reply;
}

export async function runPracticeAttempt(detail: ChallengeDetail, userCode: string, submissionId: string = randomUUID()): Promise<Reply> {
  const codeHash = createHash("sha256").update(detail.id).update("\0").update(userCode).digest("hex");
  const saved = findAttempt(submissionId);
  if (saved) return fromSaved(saved, codeHash);
  const pending = inFlight.get(submissionId);
  if (pending) {
    return pending.codeHash === codeHash
      ? pending.reply
      : { status: 409, body: { ok: false, error: "同一提交 ID 正在处理另一份作答" } };
  }
  const reply = judgeAndRecord(detail, userCode, submissionId, codeHash);
  inFlight.set(submissionId, { codeHash, reply });
  try {
    return await reply;
  } finally {
    inFlight.delete(submissionId);
  }
}
