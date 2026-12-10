// 契约层 · 周回顾（P2）
import { z } from "zod";

export const WeeklyMetricSchema = z.object({
  numerator: z.number(),
  denominator: z.number(),
  percent: z.number().nullable(),
  basis: z.string(),
});
export const WeeklyRecordSchema = z.object({
  point: z.string(),
  display: z.string(),
  kind: z.enum(["practiced", "stillMissing", "verified"]),
  entry: z.string(),
});
export const WeeklyReviewInput = z.object({ roleId: z.string().optional() });
export const WeeklyReviewOutput = z.object({
  ok: z.boolean(),
  range: z.object({ fromDay: z.string(), toDay: z.string(), fromTs: z.number(), toTs: z.number() }),
  metrics: z.object({
    startedAfterRecommendation: WeeklyMetricSchema,
    dueRetestCompleted: WeeklyMetricSchema,
    passedAmongCompleted: WeeklyMetricSchema,
  }),
  records: z.array(WeeklyRecordSchema),
  note: z.string(),
});
