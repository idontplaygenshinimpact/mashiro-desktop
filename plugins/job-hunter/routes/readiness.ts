// 就绪度域路由（纵向拆分：/api/readiness/* 归本域）
// 设计：docs/迭代设计-目标岗位就绪度闭环.md 第 3 节；口径按架构评审 A1–A14 / V1–V8 写死。
//
// 本域 7 条路由全部走 withContract（zod）：入参/出参都在契约里，错过一次就是 500 SCHEMA_MISMATCH。
// 三条铁律（评审 V1–V8 + contract.ts 的实现细节）：
//   ① 任何失败都返回可读 `{ok:false,error}`，**不 throw**（throw 会落进 contract.ts 的 500 分支）；
//   ② handler 内**不自己 writeHead/end**（返回数据由 withContract 统一序列化）；
//   ③ 出参 schema 里可空字段一律 required + `.nullable()`（`.optional()` 不接受 null），
//      `parts.*` 三块必须显式给 null 而不是省略键。
import { z } from "zod";
import { withContract } from "#lib/routes/contract.mjs";
import * as readinessApi from "#lib/readiness.mjs";
import * as recommendationLog from "#lib/recommendation-log.mjs";

// 全量 TS 升级工单阶段 4（插件）：实现迁 .ts，routes/readiness.mjs 保留同名薄桶（server.ts 按 .mjs 路径 import）
import type { Router } from "#lib/routes/router.mjs";

/** 错误信息提取（catch 变量在 strict 下是 unknown） */
const eMsg = (e: unknown): string => {
  const m = (e as { message?: unknown } | null | undefined)?.message;
  return m ? String(m) : String(e);
};
/** 统一失败体（handler 内部消化异常，绝不冒泡成 500） */
const fail = (e: unknown): { ok: false; error: string } => ({ ok: false, error: eMsg(e).slice(0, 300) });
/**
 * 判别联合收窄（非 strict 模式下 TS 不对 `!r.ok` 做收窄——与 contract.ts:32 的 isBodyFail 同因）
 */
function isFail<T extends { ok: boolean }>(r: T): r is Extract<T, { ok: false }> {
  return r.ok === false;
}

// ---------- 契约：公共件 ----------
/** 失败体（本域所有出参的并集分支——`ok` 用 boolean 而非 literal(true)，错误路径也要能通过校验） */
const FailBody = z.object({ ok: z.literal(false), error: z.string() });
/** 状态枚举（本轮不做人工覆盖——评审 A7） */
const StateEnum = z.enum(["unknown", "weak", "learning", "mastered"]);
/** 可跳转资源：一个对象或 null（评审 V7：不要空壳 `{}`） */
const ResourceSchema = z.object({
  type: z.enum(["challenge", "card", "paragraph", "plan"]),
  id: z.string(),
  label: z.string(),
}).nullable();

// ---------- 契约：GET /api/readiness/roles ----------
const RoleSummarySchema = z.object({
  id: z.string(), company: z.string(), title: z.string(),
  pointCount: z.number(),
  readiness: z.number().nullable(), // null = 该岗位还没有可算的缺口（区分"没数据"与"0 分"）
  coverage: z.number(),
  mastered: z.number(), weak: z.number(), updatedAt: z.number(),
});
const CandidateSchema = z.object({
  id: z.string(), company: z.string(), title: z.string(), direction: z.string(),
  score: z.number(), deadline: z.string(), applyUrl: z.string(),
});
const RolesOutput = z.union([
  z.object({
    ok: z.literal(true),
    roles: z.array(RoleSummarySchema),
    // 推荐候选：直接来自 lib/job-match 的 getRecommendedJobs/scoreJob（回答"该投哪几个岗位"）
    candidates: z.array(CandidateSchema),
    gapsTable: z.boolean(), // 过渡期可见性：readiness_gaps 是否已可写
    warnings: z.array(z.string()),
  }),
  FailBody,
]);

// ---------- 契约：POST /api/readiness/roles ----------
const CreateRoleInput = z.object({
  company: z.string().max(60, "公司名过长").optional(),
  title: z.string().max(80, "岗位名过长").optional(),
  jdText: z.string().max(20000, "JD 过长").optional(),
  sourceJobId: z.string().max(64).optional(),
});
const CreateRoleOutput = z.union([
  z.object({
    ok: z.literal(true),
    role: z.object({ id: z.string(), company: z.string(), title: z.string(), pointCount: z.number(), createdAt: z.number() }),
  }),
  FailBody,
]);

// ---------- 契约：POST /api/readiness/roles/delete ----------
/** id 契约层不拦：缺参由 handler 写 400 人话（验收 D2——不让 zod 的英文代号上屏） */
const DeleteRoleInput = z.object({ id: z.string().max(80).optional() });
const DeleteRoleOutput = z.union([z.object({ ok: z.literal(true), id: z.string() }), FailBody]);

// ---------- 契约：POST /api/readiness/extract ----------
const ExtractInput = z.object({
  roleId: z.string().max(80).optional(), // 缺参由 handler 写 400 人话（验收 D2）
  jdText: z.string().max(20000).optional(), // 可选：粘贴 JD 直接抽（不填则用岗位已存的 jd_text）
});
const ExtractedPointSchema = z.object({
  point: z.string(), weight: z.number(), evidence: z.string().optional(),
  truncated: z.boolean().optional(), // 超长被截断（验收 D4：截断可见，绝不静默丢考点）
});
const ExtractOutput = z.union([
  z.object({
    ok: z.literal(true),
    points: z.array(ExtractedPointSchema),
    degraded: z.boolean(),
    source: z.enum(["llm", "rule"]),
    reason: z.string().optional(),
    cached: z.boolean().optional(),
    saved: z.boolean().optional(),
    gapsRebuilt: z.boolean().optional(),
    warnings: z.array(z.string()), // 口径变化可见（截断/忽略/合并）
  }),
  FailBody,
]);

// ---------- 契约：GET /api/readiness/gaps ----------
/** 三条 GET 的 roleId 必填（评审 A4：缺失 → 400 VALIDATION_ERROR，不猜"全部角色聚合"） */
/**
 * 三条 GET 的 roleId 必填，但**契约层不拦**（用 `.optional()`）：zod 失败体是英文代号 `VALIDATION_ERROR`
 * 而面板把 `error` 原样上屏（Lead 裁决 A）——缺参由 handler 用 `requireRoleId` 判空后写 400 + 人话。
 */
const RoleQuery = z.object({ roleId: z.string().max(80).optional() });
const GapSchema = z.object({
  point: z.string(),        // 归一化原子词（readiness_gaps.point，UNIQUE 键）
  display: z.string(),     // 人类可读原词（来自 required_points 展示映射；缺失回退为 point 本身）
  quote: z.string(),       // JD 原句（工单「按岗位备考」：留档缺失 → 空串，前端不渲染该行）
  need: z.number(),         // 1=岗位要求 / 0=非必须
  state: StateEnum,
  evidence: z.string(),     // `type:id:说明` 文本（前端不得 parse 后依赖）
  priority: z.number(),
  dictMiss: z.boolean(),    // 词典未覆盖标记（与"无证据"区分）
});
const GapsOutput = z.union([
  z.object({
    ok: z.literal(true),
    gaps: z.array(GapSchema),
    summary: z.object({ total: z.number(), mastered: z.number(), weak: z.number(), learning: z.number(), unknown: z.number(), dictMiss: z.number() }),
    cached: z.boolean(),
    /** 该岗位当前 status（GET 对归档岗位放行——前端据此显示"该岗位已归档"而不是突然报错；验收 D1） */
    roleStatus: z.string(),
    /** 留档口径告警：超长截断 / 条目忽略 / 归一化重名合并（验收 D4/D5） */
    warnings: z.array(z.string()),
  }),
  FailBody,
]);

// ---------- 契约：GET /api/readiness/today ----------
/** query 全是 string（评审 V5）：limit/minutes 用 z.string() 收，handler 里 Number + clamp；roleId 缺参由 handler 判（见 RoleQuery 注释） */
const TodayQuery = z.object({
  roleId: z.string().max(80).optional(),
  limit: z.string().optional(),
  /** 「我只有 N 分钟」（工单「按岗位备考」）：可选，1~480，handler 里 clamp */
  minutes: z.string().optional(),
});
const TodayItemSchema = z.object({
  point: z.string(), display: z.string(), state: StateEnum, need: z.number(), priority: z.number(),
  reason: z.string(), action: z.string(), resource: ResourceSchema,
  /** JD 原句（工单「按岗位备考」：留档缺失 → 空串，前端不渲染） */
  quote: z.string().optional(),
  /** 最近练习证据（learning_events 最近一条的人话；从未练过 → null → 前端显示「未测」+ 摸底） */
  recentPractice: z.string().nullable().optional(),
  /** 估算用时（分钟，粗粒度） */
  minutes: z.number(),
  done: z.boolean(), // S2：当天行动勾选（刷新后回显）
});
const QuickPickSchema = z.object({
  item: TodayItemSchema.nullable(),
  fits: z.boolean(),
  note: z.string(),
});
const TodayOutput = z.union([
  z.object({
    ok: z.literal(true), items: z.array(TodayItemSchema), generatedAt: z.number(), cached: z.boolean(), roleStatus: z.string(),
    /** 传了 minutes 时回传（「我只有 N 分钟」的选择结果）；没传 → null */
    quickPick: QuickPickSchema.nullable(),
  }),
  FailBody,
]);

// ---------- 契约：GET /api/readiness/readiness ----------
const PartSchema = z.object({
  value: z.number().nullable(), numerator: z.number().nullable(), denominator: z.number().nullable(),
  weight: z.number(), available: z.boolean(), contribution: z.number(), label: z.string(),
});
const ReadinessOutput = z.union([
  z.object({
    ok: z.literal(true),
    readiness: z.object({
      score: z.number().nullable(), // 三块全无数据 → null（不回落成 0）
      coverage: z.number(),         // 分数有多少数据支撑（0~1）
      formula: z.string(),
      parts: z.object({ jdCoverage: PartSchema, interviewDim: PartSchema, weakCleared: PartSchema }),
      sample: z.object({
        required: z.number(), masteredRequired: z.number(), weakRequired: z.number(),
        interviewDate: z.string().nullable(), clearedWeak: z.number(), openWeak: z.number(),
      }),
    }),
    history: z.array(z.object({ date: z.string(), score: z.number().nullable() })),
    cached: z.boolean(),
    roleStatus: z.string(),
  }),
  FailBody,
]);

export function registerReadinessRoutes(router: Router): void {
  /**
   * 错误终态：handler 自写状态码 + **人话** error（Lead 裁决 A，2026-10-17）。
   * 为什么不用 zod input 拦：zod 失败体是 `{error:"VALIDATION_ERROR",issues:[...]}`，而面板
   * （panel-readiness.js:115）把 `j?.error` 原样上屏 → 用户会看到英文代号「VALIDATION_ERROR」。
   * 形态照抄既有先例 plugins/job-hunter/routes/interview.ts:46-57（handler 自写终态 + writableEnded 守卫）：
   * res 已收尾后 withContract 的 200 不会再写入（contract.ts:147 的守卫），不会二次写响应。
   * 返回值仍要过 output 契约（FailBody 分支），所以 return 的对象与写出去的体保持一致。
   */
  const failWith = (ctx: { res: { destroyed?: boolean; writableEnded?: boolean; writeHead: (s: number, h?: Record<string, string>) => void; end: (c?: string) => void } }, status: number, error: string): { ok: false; error: string } => {
    const { res } = ctx;
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error }));
    }
    return { ok: false, error };
  };
  /** 目标岗位不可用时的状态码 + 人话（表缺失 = 迁移未完成 → 503；岗位不存在 → 404） */
  const roleUnavailable = (ctx: Parameters<typeof failWith>[0], fallback = "缺口不可用"): { ok: false; error: string } => {
    if (!readinessApi.hasTable("target_roles")) {
      return failWith(ctx, 503, "目标岗位功能尚未就绪（数据库迁移未完成）——请重启应用后再试");
    }
    return failWith(ctx, 404, fallback);
  };
  /**
   * roleId 必填（缺失 → 400 人话，而不是让 zod 抛英文代号）。
   * 注意不能用 `z.string().min(1, "…")` 代替：`.min()` 的 message 只在"字段存在但不满足"时生效，
   * 字段**整个缺失**（undefined）走的是"必填缺失"分支，自定义 message 永远看不到（验收 D2 的坑）。
   */
  const requireRoleId = (raw: unknown, ctx: Parameters<typeof failWith>[0]): { ok: true; roleId: string } | { ok: false; error: string } => {
    const roleId = String(raw ?? "").trim();
    if (!roleId) return failWith(ctx, 400, "roleId 必填——请先选择一个目标岗位") as { ok: false; error: string };
    return { ok: true, roleId };
  };

  // 目标岗位列表 + 各自就绪度 + 推荐候选（"我该投哪几个岗位"）
  router.route("/api/readiness/roles", "GET", withContract(
    (_input, ctx) => {
      try {
        if (!readinessApi.hasTable("target_roles")) {
          return failWith(ctx, 503, "目标岗位功能尚未就绪（数据库迁移未完成）——请重启应用后再试");
        }
        const idx = readinessApi.loadEvidenceIndex();
        return {
          ok: true as const,
          roles: readinessApi.listRoleSummaries({ index: idx }),
          candidates: readinessApi.recommendedCandidates(5),
          gapsTable: idx.tables.readinessGaps,
          warnings: idx.warnings,
        };
      } catch (e) { return fail(e); }
    },
    { output: RolesOutput }
  ));

  // 新增目标岗位（body: {company,title,jdText?,sourceJobId?}）
  router.route("/api/readiness/roles", "POST", withContract(
    (input, ctx) => {
      try {
        const r = readinessApi.createTargetRole(input);
        if (isFail(r)) {
          // 迁移未完成属于"暂不可用"（503）；其余是用户输入问题（400），错误文案本身就是人话
          return readinessApi.hasTable("target_roles")
            ? failWith(ctx, 400, r.error)
            : failWith(ctx, 503, "目标岗位功能尚未就绪（数据库迁移未完成）——请重启应用后再试");
        }
        return { ok: true as const, role: { id: r.role.id, company: r.role.company, title: r.role.title, pointCount: r.role.requiredPoints.length, createdAt: r.role.createdAt } };
      } catch (e) { return fail(e); }
    },
    { input: CreateRoleInput, output: CreateRoleOutput }
  ));

  // 归档目标岗位（软删 status=archived；重复归档幂等回 ok）
  router.route("/api/readiness/roles/delete", "POST", withContract(
    (input, ctx) => {
      try {
        const id = String(input.id ?? "").trim();
        // 缺 id 走 400 人话（同 requireRoleId 的理由——验收 D2）
        if (!id) return failWith(ctx, 400, "id 必填——请指定要归档的目标岗位");
        const r = readinessApi.archiveTargetRole(id);
        if (!r.ok) {
          return readinessApi.hasTable("target_roles")
            ? failWith(ctx, 404, "目标岗位不存在或已被删除——请刷新列表后重试")
            : failWith(ctx, 503, "目标岗位功能尚未就绪（数据库迁移未完成）——请重启应用后再试");
        }
        return { ok: true as const, id };
      } catch (e) { return fail(e); }
    },
    { input: DeleteRoleInput, output: DeleteRoleOutput }
  ));

  // JD 考点抽取（本迭代唯一 LLM 依赖点；失败/非法 JSON → 规则兜底 + degraded:true，绝不 500）
  router.route("/api/readiness/extract", "POST", withContract(
    async (input, ctx) => {
      try {
        const need = requireRoleId(input.roleId, ctx);
        if (!need.ok) return need;
        const roleId = need.roleId;
        const role = readinessApi.getTargetRole(roleId);
        // JD 为空的岗位不在这里拦——按裁决 A4 返回 {ok:true,points:[],degraded:true,reason:"JD 为空"}
        if (!role) return roleUnavailable(ctx, "目标岗位不存在——请先在「就绪度」页选择或新建目标岗位");
        // 归档岗位拒绝写（验收 D1）：extract 会写 required_points、重建缺口，还可能**真花钱调 LLM**，
        // 对已归档岗位做这些是明确的错。检查放在调用 LLM 之前（不能等抽完再判）。
        if (role.status === "archived") return failWith(ctx, 404, "目标岗位已归档——请先恢复或重新选择目标岗位");
        // 直接粘贴的 JD 优先（并回写岗位，供下次复用）；没传则用岗位已存的 jd_text
        const pasted = String(input.jdText || "").trim();
        if (pasted && pasted !== role.jdText) readinessApi.saveRoleJd(roleId, pasted);
        const jd = pasted || role.jdText;
        const idx = readinessApi.loadEvidenceIndex();
        const r = await readinessApi.extractPointsFromJd(jd, { roleId, index: idx });
        if (!r.ok) return failWith(ctx, 422, r.error || "考点抽取失败——可手动补充考点");
        return {
          ok: true as const,
          points: r.points.map((p) => ({ point: p.point, weight: p.weight, evidence: p.evidence, truncated: p.truncated })),
          degraded: r.degraded,
          source: r.source,
          reason: r.reason,
          cached: r.cached,
          saved: r.saved,
          gapsRebuilt: r.gapsRebuilt,
          // 留档告警：超长截断等（验收 D4——口径变化必须可见）
          warnings: [...r.warnings, ...readinessApi.rolePointWarnings(roleId)],
        };
      } catch (e) { return fail(e); }
    },
    { input: ExtractInput, output: ExtractOutput }
  ));

  // 缺口列表（**读物化缓存表**；过期/为空时由 ensureGaps 触发唯一重建入口）
  router.route("/api/readiness/gaps", "GET", withContract(
    (input, ctx) => {
      try {
        const need = requireRoleId(input.roleId, ctx);
        if (!need.ok) return need;
        const idx = readinessApi.loadEvidenceIndex();
        const g = readinessApi.ensureGaps(need.roleId, { index: idx });
        // GET 对归档岗位**放行**（验收 D1 裁决）：面板缓存里可能还留着刚归档的 roleId，
        // 突然报红字会让人不知道发生了什么；改用 roleStatus 让前端温和提示。
        if (!g.ok) return roleUnavailable(ctx, "目标岗位不存在——请重新选择目标岗位");
        const summary = {
          total: g.gaps.length,
          mastered: g.gaps.filter((x) => x.state === "mastered").length,
          weak: g.gaps.filter((x) => x.state === "weak").length,
          learning: g.gaps.filter((x) => x.state === "learning").length,
          unknown: g.gaps.filter((x) => x.state === "unknown").length,
          dictMiss: g.gaps.filter((x) => x.dictMiss).length,
        };
        return {
          ok: true as const,
          // 分工写死（Lead 裁决 2026-10-17）：point 是 readiness_gaps 的匹配键（原子词，表里只有它）；
          // display 是用户可见原词，来自 target_roles.required_points 的留档映射（缺失回退为 point）。
          // 表里**没有** point_raw 列（user_version 冻结在 8，不加 v9）——不要在这里找列，也不要另加。
          gaps: g.gaps.map((x) => ({ point: x.point, display: x.display, quote: x.quote || "", need: x.need, state: x.state, evidence: x.evidence, priority: x.priority, dictMiss: x.dictMiss })),
          summary,
          cached: !g.rebuilt,
          roleStatus: readinessApi.getTargetRole(need.roleId)?.status || "active",
          warnings: readinessApi.rolePointWarnings(need.roleId),
        };
      } catch (e) { return fail(e); }
    },
    { input: RoleQuery, output: GapsOutput, src: "query" }
  ));

  // 今日行动清单（核心交付物：≤limit 条、priority 降序、reason 非空、resource 真实存在）
  router.route("/api/readiness/today", "GET", withContract(
    (input, ctx) => {
      try {
        const need = requireRoleId(input.roleId, ctx);
        if (!need.ok) return need;
        const idx = readinessApi.loadEvidenceIndex();
        const g = readinessApi.ensureGaps(need.roleId, { index: idx });
        if (!g.ok) return roleUnavailable(ctx, "目标岗位不存在——请重新选择目标岗位");
        const limit = readinessApi.clampLimit(input.limit); // query 里是 string（评审 V5）
        // 只对入选的 ≤limit 条解析资源（重跑证据匹配的成本被条数上限钳住）
        const base = readinessApi.resolveDailyResources(readinessApi.buildDailyPlan(g.gaps, limit), idx);
        // S2：合并当天行动日志 → done 回显（勾选落库后刷新/重启不丢）
        const actions = readinessApi.getDailyActions(need.roleId);
        const items = base.map((it) => ({ ...it, done: !!actions[it.point] }));
        // 推荐曝光埋点：当天真正展示给用户的推荐项（role+point+day 幂等），周回顾指标①的真实分母。
        // 失败不阻断推荐展示（表未迁移/写入异常时静默跳过）。
        try {
          recommendationLog.recordRecommendations(need.roleId, items.map((it) => ({ point: it.point, state: it.state, minutes: it.minutes })));
        } catch { /* 埋点失败不影响推荐 */ }
        // 「我只有 N 分钟」（工单「按岗位备考」）：传了 minutes 才算 quickPick；没传 → null（契约不造假字段）
        const rawMinutes = Number(String((input as { minutes?: unknown }).minutes ?? "").trim());
        const minutes = Number.isFinite(rawMinutes) && rawMinutes > 0
          ? Math.max(1, Math.min(480, Math.floor(rawMinutes)))
          : 0;
        const quickPick = minutes > 0 ? readinessApi.quickPickWithin(items, minutes) : null;
        return { ok: true as const, items, generatedAt: Date.now(), cached: !g.rebuilt, roleStatus: readinessApi.getTargetRole(need.roleId)?.status || "active", quickPick };
      } catch (e) { return fail(e); }
    },
    { input: TodayQuery, output: TodayOutput, src: "query" }
  ));

  // 就绪度 + 进度条数据（parts 分子分母齐全；缺项 null 且不占分母；coverage 表示数据支撑度）
  router.route("/api/readiness/readiness", "GET", withContract(
    (input, ctx) => {
      try {
        const need = requireRoleId(input.roleId, ctx);
        if (!need.ok) return need;
        const idx = readinessApi.loadEvidenceIndex();
        const g = readinessApi.ensureGaps(need.roleId, { index: idx });
        if (!g.ok) return roleUnavailable(ctx, "目标岗位不存在——请重新选择目标岗位");
        const readiness = readinessApi.computeReadiness(g.gaps, idx);
        // 快照：每日一条（同日覆盖），供趋势/历史；失败不影响主流程
        readinessApi.saveReadinessSnapshot(need.roleId, readiness);
        return { ok: true as const, readiness, history: readinessApi.getReadinessHistory(need.roleId, 14), cached: !g.rebuilt, roleStatus: readinessApi.getTargetRole(need.roleId)?.status || "active" };
      } catch (e) { return fail(e); }
    },
    { input: RoleQuery, output: ReadinessOutput, src: "query" }
  ));

  // 数据链路审计 S2：今日待办勾选落库（此前前端 POST 一条不存在的路由 → 永远回滚的假动作）
  // 口径同 readiness 其他路由（Lead 裁决 A）：缺参由 handler 自写 400 中文人话，
  // 不交给 input schema 拦——zod 失败体是 {error:"VALIDATION_ERROR"}，面板会原样上屏英文代号。
  const CompleteActionInput = z.object({
    roleId: z.string().optional(),
    point: z.string().optional(),
    done: z.boolean().optional(),
  });
  const CompleteActionOutput = z.union([
    z.object({ ok: z.literal(true), done: z.boolean(), point: z.string() }),
    FailBody,
  ]);
  router.route("/api/readiness/today/complete", "POST", withContract(
    (input, ctx) => {
      try {
        const roleId = String(input.roleId ?? "").trim();
        if (!roleId) return failWith(ctx, 400, "roleId 必填——请先选择一个目标岗位") as { ok: false; error: string };
        const rawPoint = String(input.point ?? "").trim();
        if (!rawPoint) return failWith(ctx, 400, "point 必填——请指定要勾选的行动项") as { ok: false; error: string };
        const point = readinessApi.truncatePoint(rawPoint).point;
        const done = !!input.done;
        const r = readinessApi.setDailyAction(roleId, point, done);
        if (!r.ok) return { ok: false as const, error: r.error || "写入失败" };
        return { ok: true as const, done, point };
      } catch (e) { return fail(e); }
    },
    { input: CompleteActionInput, output: CompleteActionOutput }
  ));
}
