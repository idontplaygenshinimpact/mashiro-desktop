// 项目深挖训练路由（工单「仓库证据与项目拷打」交付三）
// 链路：简历描述 + 文档证据 → 三层追问（实现/异常/证明）→ 逐层作答 → 复盘（原话+判据+证据）→ 漏点接复测
// 闭卷口径：start/answer 出参**不含判据与证据**（防提示）；提交后才出依据；review 才带证据位置。
// 错误口径（Lead 裁决 A，与 readiness 同）：缺参/会话不存在由 handler 自写状态码 + 中文人话，
// 不交给 zod 拦——面板把 error 原样上屏，英文代号「VALIDATION_ERROR」对用户不可读。
import { z } from "zod";
import { withContract } from "#lib/routes/contract.mjs";
import * as dd from "#lib/project-deep-dive.mjs";

import type { Router } from "#lib/routes/router.mjs";

const FailBody = z.object({ ok: z.literal(false), error: z.string() });

/** 证据结论透传（来自学习文档证据层 / repo-analyze 结构化提取——桌面侧直接传） */
const EvidenceRefSchema = z.object({
  path: z.string().max(400),
  startLine: z.number().int().min(0),
  endLine: z.number().int().min(0),
});
const EvidenceSchema = z.object({
  claim: z.string().min(1).max(300),
  refs: z.array(EvidenceRefSchema).max(10).optional(),
  evidenceType: z.string().max(20).optional(),
  conditions: z.string().max(300).optional(),
  boundaries: z.string().max(300).optional(),
  source: z.string().max(120).optional(),
});

/** 错误终态（形态照抄 readiness.routes 的 failWith：只写一次响应，返回体与写出体一致） */
type Ctx = { res: { destroyed?: boolean; writableEnded?: boolean; writeHead: (s: number, h?: Record<string, string>) => void; end: (c?: string) => void } };
const failWith = (ctx: Ctx, status: number, error: string): { ok: false; error: string } => {
  const { res } = ctx;
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error }));
  }
  return { ok: false, error };
};

// ---------- 契约 ----------
const StartInput = z.object({
  resumeLine: z.string().max(300).optional(), // 必填由 handler 判（人话）
  repoDir: z.string().max(400).optional(),
  docPath: z.string().max(400).optional(),
  evidence: z.array(EvidenceSchema).max(60).optional(),
});
const SessionSchema = z.object({
  id: z.string(),
  resumeLine: z.string(),
  finished: z.boolean(),
  questions: z.array(z.object({
    layer: z.number(),
    question: z.string(),
    topic: z.string(),        // 稳定考点标识（回链用）
    verifiable: z.boolean(),  // false = 判据待源码佐证（回答会标待核对）
    basis: z.string(),        // 判据来源说明（不含判据本体——闭卷）
  })),
  createdAt: z.number(),
});
const StartOutput = z.union([
  z.object({ ok: z.literal(true), session: SessionSchema }),
  FailBody,
]);

const AnswerInput = z.object({
  sessionId: z.string().max(80).optional(),
  layer: z.number().int().min(1).max(3).optional(),
  answer: z.string().max(8000).optional(),
  submissionId: z.string().max(120).optional(),
});
const AnswerOutput = z.union([
  z.object({
    ok: z.literal(true),
    replayed: z.boolean().optional(),
    answer: z.object({
      layer: z.number(), state: z.enum(["hit", "partial", "miss", "review"]),
      hits: z.array(z.string()), misses: z.array(z.string()), basis: z.string(),
    }),
  }),
  FailBody,
]);

const ReviewInput = z.object({ sessionId: z.string().max(80).optional() });
const ReviewOutput = z.union([
  z.object({
    ok: z.literal(true),
    review: z.array(z.object({
      layer: z.number(), question: z.string(), topic: z.string(),
      answer: z.string().nullable(), state: z.string(),
      hits: z.array(z.string()), misses: z.array(z.string()), basis: z.string(),
      evidenceRefs: z.array(EvidenceRefSchema),
      nextStep: z.string(),
    })),
  }),
  FailBody,
]);

const RetestInput = z.object({ sessionId: z.string().max(80).optional(), layer: z.number().int().min(1).max(3).optional() });
const RetestOutput = z.union([
  z.object({
    ok: z.literal(true),
    task: z.object({ id: z.string(), point: z.string(), reused: z.boolean() }),
  }),
  FailBody,
]);

const BackQuery = z.object({ topic: z.string().max(200).optional() });
const BackOutput = z.union([
  z.object({
    ok: z.literal(true),
    items: z.array(z.object({
      sessionId: z.string(), layer: z.number(), question: z.string(),
      answer: z.string().nullable(), state: z.string(), resumeLine: z.string(),
      evidenceRefs: z.array(EvidenceRefSchema),
    })),
  }),
  FailBody,
]);

export function registerDeepDiveRoutes(router: Router): void {
  // 可用学习文档清单（项目·X-学习文档.md——深挖入口下拉用）
  router.route("/api/deepdive/docs", "GET", withContract(
    () => {
      const items = dd.listDeepDiveDocs();
      return { ok: true as const, items };
    },
    { output: z.union([
      z.object({ ok: z.literal(true), items: z.array(z.object({ path: z.string(), name: z.string(), hasEvidence: z.boolean() })) }),
      FailBody,
    ]) }
  ));

  // 开始深挖（docPath 给了就先从学习文档证据附录还原结论；evidence 直传优先——闭卷出参不含判据/证据）
  router.route("/api/deepdive/start", "POST", withContract(
    (input, ctx) => {
      const resumeLine = String(input.resumeLine ?? "").trim();
      if (!resumeLine) return failWith(ctx, 400, "resumeLine 必填——请先选一条简历描述（或输入要准备的模块）");
      const docPath = String(input.docPath ?? "").trim();
      const evidence = Array.isArray(input.evidence) && input.evidence.length
        ? input.evidence
        : (docPath ? dd.evidenceFromDoc(docPath) : []);
      const r = dd.startDeepDive({ ...input, resumeLine, evidence });
      if (!r.ok || !r.session) return failWith(ctx, 422, r.error || "追问会话创建失败");
      const s = r.session;
      return {
        ok: true as const,
        session: {
          id: s.id, resumeLine: s.resumeLine, finished: s.finished, createdAt: s.createdAt,
          questions: s.questions.map((q) => ({ layer: q.layer, question: q.question, topic: q.topic, verifiable: q.verifiable, basis: q.basis })),
        },
      };
    },
    { input: StartInput, output: StartOutput }
  ));

  // 提交一层回答（提交后才出依据——与复测同口径）
  router.route("/api/deepdive/answer", "POST", withContract(
    (input, ctx) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (!sessionId) return failWith(ctx, 400, "sessionId 必填——请先开始一次项目深挖训练");
      const layer = Math.floor(Number(input.layer ?? 0));
      if (!Number.isInteger(layer) || layer < 1 || layer > 3) return failWith(ctx, 400, "layer 必填（1=实现 / 2=异常 / 3=取舍证明）");
      const answer = String(input.answer ?? "");
      if (!answer.trim()) return failWith(ctx, 400, "回答为空——写点什么再提交");
      const submissionId = String(input.submissionId ?? "").trim();
      if (!submissionId) return failWith(ctx, 400, "submissionId 必填（幂等键——重复提交靠它去重）");
      const r = dd.answerDeepDive(sessionId, { layer, answer, submissionId });
      if (!r.ok || !r.answer) return failWith(ctx, r.error?.includes("不存在") ? 404 : 422, r.error || "回答提交失败");
      const a = r.answer;
      return { ok: true as const, replayed: r.replayed, answer: { layer: a.layer, state: a.state, hits: a.hits, misses: a.misses, basis: a.basis } };
    },
    { input: AnswerInput, output: AnswerOutput }
  ));

  // 复盘（含用户原话/证据/下一步——复盘阶段才带证据位置）
  router.route("/api/deepdive/review", "POST", withContract(
    (input, ctx) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (!sessionId) return failWith(ctx, 400, "sessionId 必填");
      const r = dd.reviewDeepDive(sessionId);
      if (!r.ok) return failWith(ctx, 404, r.error || "追问会话不存在");
      return { ok: true as const, review: r.review };
    },
    { input: ReviewInput, output: ReviewOutput }
  ));

  // 漏点加入定点复测（幂等：复用同考点未关闭任务）
  router.route("/api/deepdive/retest", "POST", withContract(
    (input, ctx) => {
      const sessionId = String(input.sessionId ?? "").trim();
      if (!sessionId) return failWith(ctx, 400, "sessionId 必填");
      const layer = Math.floor(Number(input.layer ?? 0));
      if (!Number.isInteger(layer) || layer < 1 || layer > 3) return failWith(ctx, 400, "layer 必填（1=实现 / 2=异常 / 3=取舍证明）");
      const r = dd.addGapToRetest(sessionId, layer);
      if (!r.ok || !r.task) return failWith(ctx, r.error?.includes("不存在") ? 404 : 422, r.error || "复测任务创建失败");
      return { ok: true as const, task: r.task };
    },
    { input: RetestInput, output: RetestOutput }
  ));

  // 从复测回到问题与证据（query 参数——GET）
  router.route("/api/deepdive/back", "GET", withContract(
    (input, ctx) => {
      const topic = String(input.topic ?? "").trim();
      if (!topic) return failWith(ctx, 400, "topic 必填——请传复测任务的考点标识");
      return { ok: true as const, items: dd.findDeepDiveByTopic(topic) };
    },
    { input: BackQuery, output: BackOutput, src: "query" }
  ));
}
