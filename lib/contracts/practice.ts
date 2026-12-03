import { z } from "zod";

export const PracticeSuggestion = z.object({
  taskId: z.string(),
  challengeId: z.string(),
  title: z.string(),
  mode: z.enum(["core", "acm"]),
  minutes: z.number(),
  reason: z.string(),
});
