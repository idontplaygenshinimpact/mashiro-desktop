// 定点复测域路由（Spring 迭代）
// 链路：面试复盘 → ensure → 学 → learn（隔天）→ 首页 due → answer → 判分写回 → 详情
// 演示模式：MIANSHI_DEMO_MODE=1 → 预置评分（judgeAttemptDemo），返回值带 demo:true 上屏标注
import { withContract } from "#lib/routes/contract.mjs";
import {
  RetestEnsureInput, RetestEnsureOutput, RetestLearnInput, RetestLearnOutput,
  RetestDueInput, RetestDueOutput, RetestAnswerInput, RetestAnswerOutput,
  RetestDetailInput, RetestDetailOutput, RetestCloseInput, RetestCloseOutput, RetestDemoOutput,
} from "#lib/contracts/retest.mjs";
import * as retest from "#lib/retest.mjs";

import type { Router } from "#lib/routes/router.mjs";

/** 演示开关：环境变量 + settings（进程级，启动即定——避免演示中切模式造成数据混淆） */
export function isDemoMode(): boolean {
  try { return process.env.MIANSHI_DEMO_MODE === "1"; } catch { return false; }
}

export function registerRetestRoutes(router: Router): void {
  router.route("/api/retest/ensure", "POST", withContract(
    (input) => retest.ensureTask(input),
    { input: RetestEnsureInput, output: RetestEnsureOutput }
  ));

  router.route("/api/retest/learn", "POST", withContract(
    (input) => retest.markLearned(input.taskId),
    { input: RetestLearnInput, output: RetestLearnOutput }
  ));

  router.route("/api/retest/due", "GET", withContract(
    ((input: { limit?: number }) => {
      const limit = Math.min(20, Math.max(1, Number(input?.limit) || 3));
      const tasks = retest.listDueTasks(limit);
      const questions = tasks.map((t) => {
        const q = retest.questionForTask(t);
        return { taskId: t.id, question: q?.question || `请回答：${t.display}`, variant: q?.variant ?? 0, note: t.note_id };
      });
      return { ok: true as const, tasks, questions };
    }),
    { input: RetestDueInput, output: RetestDueOutput, src: "query" }
  ));

  router.route("/api/retest/answer", "POST", withContract(
    async (input) => {
      // 幂等：相同 submission_id 直接返回已有结果（含 verdict），不重复调模型
      const prior = retest.getAttemptBySubmission(input.submissionId);
      if (prior) {
        const result = prior.passed !== null && prior.verdict
          ? { ...JSON.parse(prior.verdict), passed: prior.passed === 1, demo: prior.verdict.includes("【演示数据】") }
          : undefined;
        return { ok: true, attempt: prior, result };
      }
      const saved = retest.saveAnswer({
        taskId: input.taskId, submissionId: input.submissionId, answer: input.answer,
      });
      if (!saved.ok || !saved.attempt) return { ok: false, error: saved.error || "保存答案失败" };

      // 判分：演示模式用预置（明确标注），正式接真实模型
      const judged = isDemoMode()
        ? retest.judgeAttemptDemo(saved.attempt, /* 预置通过 */ true)
        : await retest.judgeAttempt(saved.attempt);
      if (!judged.ok) {
        // 漏字段 / 超时 / 不可判定 → 答案已落库，状态停 due，允许重评（相同 submission_id 会走幂等分支）
        return { ok: false, error: judged.error || "判分失败，答案已保留，可重试" };
      }

      // 有效结果才用事务写回
      const graded = retest.gradeAttempt({
        submissionId: input.submissionId, passed: !!judged.passed,
        hits: judged.hits || [], misses: judged.misses || [], basis: judged.basis || "",
      });
      return {
        ok: graded.ok, error: graded.error,
        attempt: retest.getAttemptBySubmission(input.submissionId) || undefined,
        result: {
          passed: !!judged.passed, hits: judged.hits || [], misses: judged.misses || [],
          basis: judged.basis || "", ...(isDemoMode() ? { demo: true } : {}),
        },
      };
    },
    { input: RetestAnswerInput, output: RetestAnswerOutput }
  ));

  router.route("/api/retest/detail", "GET", withContract(
    ((input: { taskId: string }) => {
      const d = retest.getTaskDetail(input.taskId);
      return { ok: !!d.task, task: d.task, attempts: d.attempts, reason: d.task?.reason };
    }),
    { input: RetestDetailInput, output: RetestDetailOutput, src: "query" }
  ));

  router.route("/api/retest/close", "POST", withContract(
    (input) => retest.closeTask(input.taskId),
    { input: RetestCloseInput, output: RetestCloseOutput }
  ));

  router.route("/api/retest/demo", "GET", withContract(
    (() => ({ ok: true as const, demo: isDemoMode(), label: isDemoMode() ? "演示数据（预置评分，未调用模型）" : "真实模式" })),
    { output: RetestDemoOutput }
  ));
}
