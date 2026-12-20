// plugins/job-hunter/server.ts —— 面试陪练插件入口
// 协议：导出 register(api)，api = { router, db, getCorsOrigin, laneSubmit, ... }
// 聚合 12 个业务路由域（面试/清单/复习/题库/真题/校招/邮件/知识库/专注/爬取产出/通知），
// 业务域共享 lib/ 底层模块（单一数据源，闭环依赖不拆散）
// 全量 TS 升级工单阶段 4（插件）：plugins/job-hunter/server.mjs → .ts
//   插件入口是**按路径约定**加载的（manifest/加载器指向 server.mjs），测试也直接 import 该路径 →
//   保留同名 .mjs 一行桶：协议入口不变、加载器与 tests/routes-registry.test.mjs 零改动
import { registerReviewRoutes } from "./routes/review.mjs";
import { registerKbRoutes } from "./routes/kb.mjs";
import { registerPracticeRoutes } from "./routes/practice.mjs";
import { registerMiscRoutes } from "./routes/misc.mjs";
import { registerStudyRoutes } from "./routes/study.mjs";
import { registerInterviewRoutes } from "./routes/interview.mjs";
import { registerJobsRoutes } from "./routes/jobs.mjs";
import { registerZhentiRoutes } from "./routes/zhenti.mjs";
import { registerOjRoutes } from "./routes/oj.mjs";
import { registerFocusRoutes } from "./routes/focus.mjs";
import { registerMailRoutes } from "./routes/mail.mjs";
import { registerRssRoutes } from "./routes/rss.mjs";
import { registerReadinessRoutes } from "./routes/readiness.mjs";
import { registerRetestRoutes } from "./routes/retest.mjs";
import { registerDeepDiveRoutes } from "./routes/deepdive.mjs";
import { registerCandidateRoutes } from "./routes/candidates.mjs";
import { registerWeeklyRoutes } from "./routes/weekly.mjs";
import { registerSecurityRoutes } from "./routes/security.mjs";
import { registerPrivacyRoutes } from "./routes/privacy.mjs";
import type { Router } from "#lib/routes/router.mjs";

/** 插件元信息（manifest 同源：id/name/version） */
export interface PluginMeta {
  id: string;
  name: string;
  version: string;
}

/**
 * 宿主注入的 API 面（协议约定）。
 * router 用宿主真实类型（Router）：各路由域迁 .ts 后按 Router 收口，协议入口传参自然对齐；
 * 其余宿主回调（getCorsOrigin/laneSubmit）仍保持松散签名，避免在协议入口重复声明宿主内部形状。
 */
export interface PluginApi {
  router: Router;
  db?: unknown;
  /** 宿主注入的回调：插件入口不需要知道宿主内部精确签名（各路由域各自收口），
   *  用 rest-args 松散签名表达"任意宿主回调" */
  getCorsOrigin?: (...args: any[]) => any;
  laneSubmit?: (...args: any[]) => any;
}

export const meta: PluginMeta = { id: "job-hunter", name: "面试陪练", version: "0.1.0" };

export function register(api: PluginApi): { ok: boolean } {
  const { router, getCorsOrigin, laneSubmit } = api;
  // 宿主未注入取源回调时给安全默认（与各路由域自己的缺省一致：* 通配）——
  // 避免 SSE 路由在"只有 router"的宿主/测试里取不到 CORS 头
  const cors = getCorsOrigin ?? ((_req: unknown) => "*");
  registerReviewRoutes(router, { getCorsOrigin: cors });
  registerKbRoutes(router);
  registerPracticeRoutes(router);
  registerMiscRoutes(router);
  registerStudyRoutes(router, { getCorsOrigin: cors, laneSubmit });
  registerInterviewRoutes(router, { laneSubmit });
  registerJobsRoutes(router);
  registerZhentiRoutes(router);
  registerOjRoutes(router, { getCorsOrigin: cors });
  registerFocusRoutes(router);
  registerMailRoutes(router);
  registerRssRoutes(router);
  // 目标岗位就绪度闭环（2026-10-17：目标岗位 → 考点缺口 → 今日行动 + 就绪度）
  registerReadinessRoutes(router);
  // Spring 迭代：定点复测（复盘错因 → 隔天换问法闭卷复测 → 通过才清薄弱点）
  registerRetestRoutes(router);
  registerDeepDiveRoutes(router);
  // P1：岗位缺口 → 候选题（来源/判据）→ 纳入练习 → 结果写回原考点
  registerCandidateRoutes(router);
  // P2：周回顾三项闭环指标（规则统计，不调模型）
  registerWeeklyRoutes(router);
  // 安全运营底座：安全事件报告（哈希链）+ 隐私导出/清除
  registerSecurityRoutes(router);
  registerPrivacyRoutes(router);
  return { ok: true };
}
