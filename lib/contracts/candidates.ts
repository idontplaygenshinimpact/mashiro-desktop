// 契约层 · 岗位缺口候选题域（P1）
import { z } from "zod";

export const CandidateSource = z.enum(["interview", "bank", "project", "ai"]);
export const CandidateStatus = z.enum(["ready", "pending"]);

export const CandidateShape = z.object({
  id: z.string(),
  roleId: z.string(),
  point: z.string(),
  display: z.string(),
  question: z.string(),
  sourceType: CandidateSource,
  sourceUrl: z.string(),
  sourceQuote: z.string(),
  reason: z.string(),
  criteria: z.array(z.string()),
  status: CandidateStatus,
  aiWritten: z.boolean(),
  adoptedChallengeId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

/** 单条候选写入（重复采集幂等） */
export const CandidateUpsertInput = z.object({
  roleId: z.string().min(1),
  point: z.string().min(1),
  display: z.string().optional(),
  question: z.string().min(1),
  sourceType: CandidateSource.default("ai"),
  sourceUrl: z.string().optional(),
  sourceQuote: z.string().optional(),
  reason: z.string().optional(),
  criteria: z.array(z.string()).optional(),
});
export const CandidateUpsertOutput = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  candidate: CandidateShape.optional(),
  reused: z.boolean().optional(),
});

/** 批量从岗位缺口生成候选（三组输入） */
export const CandidateGenerateInput = z.object({
  roleId: z.string().min(1),
  items: z.array(CandidateUpsertInput).min(1).max(50),
});
export const CandidateGenerateOutput = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  created: z.number(),
  reused: z.number(),
  candidates: z.array(CandidateShape),
});

/** 从岗位缺口自动收集候选（题库匹配/自动拟写，不调模型）；输出同批量生成 */
export const CandidateGenerateFromGapsInput = z.object({
  roleId: z.string().min(1),
});

/** 列表 */
export const CandidateListInput = z.object({
  roleId: z.string().min(1),
  point: z.string().optional(),
});
export const CandidateListOutput = z.object({
  ok: z.boolean(),
  candidates: z.array(CandidateShape),
});

/** 采纳为练习 */
export const CandidateAdoptInput = z.object({ candidateId: z.string().min(1) });
export const CandidateAdoptOutput = z.object({
  ok: z.boolean(),
  challengeId: z.string().optional(),
  error: z.string().optional(),
});

/** 练习结果写回岗位考点 */
export const CandidateWriteBackInput = z.object({
  roleId: z.string().min(1),
  point: z.string().min(1),
  passed: z.boolean(),
});
export const CandidateWriteBackOutput = z.object({
  ok: z.boolean(),
  gapId: z.string().optional(),
  error: z.string().optional(),
});
