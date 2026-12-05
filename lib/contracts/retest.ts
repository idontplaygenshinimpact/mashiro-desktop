// 契约层 · 定点复测域（Spring 迭代）
import { z } from "zod";

export const RetestState = z.enum(["learning", "due", "verified", "closed"]);
export const RetestSource = z.enum(["interview", "quiz", "manual"]);

export const RetestTaskShape = z.object({
  id: z.string(),
  point: z.string(),
  display: z.string(),
  source: RetestSource,
  reason: z.string(),
  note_id: z.string(),
  state: RetestState,
  due_day: z.string(),
  round: z.number().int(),
  created_at: z.number(),
  updated_at: z.number(),
});

export const RetestAttemptShape = z.object({
  id: z.string(),
  task_id: z.string(),
  submission_id: z.string(),
  variant: z.number().int(),
  question: z.string(),
  answer: z.string(),
  verdict: z.string(),
  passed: z.number().int().nullable(),
  created_at: z.number(),
  graded_at: z.number().nullable(),
});

/** 面试复盘 → 加入复测 */
export const RetestEnsureInput = z.object({
  point: z.string().min(1).max(200),
  display: z.string().max(100).optional(),
  reason: z.string().max(500).optional(),
  source: RetestSource.optional(),
  noteId: z.string().max(200).optional(),
});
export const RetestEnsureOutput = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  task: RetestTaskShape.optional(),
  reused: z.boolean().optional(),
});

/** 标记已学习 → 隔天复测 */
export const RetestLearnInput = z.object({ taskId: z.string().min(1) });
export const RetestLearnOutput = RetestEnsureOutput;

/** 今日到期（首页只推一题时用 limit=1） */
export const RetestDueInput = z.object({ limit: z.coerce.number().int().min(1).max(20).optional().default(3) });
export const RetestDueOutput = z.object({
  ok: z.literal(true),
  tasks: z.array(RetestTaskShape),
  questions: z.array(z.object({
    taskId: z.string(), question: z.string(), variant: z.number().int(), note: z.string(),
  })),
});

/** 提交答案（幂等：相同 submission_id 返回已有结果） */
export const RetestAnswerInput = z.object({
  taskId: z.string().min(1),
  submissionId: z.string().min(1).max(120),
  answer: z.string().max(8000),
});
export const RetestAnswerOutput = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  attempt: RetestAttemptShape.optional(),
  /** 判分结果（有 verdict 时呈现） */
  result: z.object({
    passed: z.boolean(),
    hits: z.array(z.string()),
    misses: z.array(z.string()),
    basis: z.string(),
    demo: z.boolean().optional(), // 演示数据标记（必须上屏）
  }).optional(),
});

/** 复测详情（同一张卡看原遗漏 / 本次命中 / 结果） */
export const RetestDetailInput = z.object({ taskId: z.string().min(1) });
export const RetestDetailOutput = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  task: RetestTaskShape.nullable().optional(),
  attempts: z.array(RetestAttemptShape).default([]),
  reason: z.string().optional(),
});

/** 关闭任务 */
export const RetestCloseInput = z.object({ taskId: z.string().min(1) });
export const RetestCloseOutput = z.object({ ok: z.boolean(), error: z.string().optional() });

/** 演示模式状态（前端标注"演示数据"用） */
export const RetestDemoOutput = z.object({ ok: z.literal(true), demo: z.boolean(), label: z.string() });
