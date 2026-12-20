// 路由注册表回归测试：把 widget.mjs 的全部域路由注册到 fake router，
// 断言关键路径齐全（防纵向拆分再次丢路由——曾丢过 focus/start·stop·distract、
// jobs/profile GET、rss/check、mail/test·check 共 7 条方法门控路由）
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const tmpDir = setupTempDb("routes-registry");

// 原版 widget.mjs（git HEAD 之前）的全部内联路由路径——拆分后必须一个不少
const ORIGINAL_PATHS = [
  "/api/health", "/api/widget-data", "/api/chat", "/api/study-plan",
  "/api/study-detail-stream", "/api/study-append-stream", "/api/study-consolidate-stream",
  "/api/study-cluster-stream", "/api/study-detail", "/api/study-generate",
  "/api/study-check", "/api/study-review", "/api/study-answer",
  "/api/interview/start", "/api/interview/answer", "/api/interview/end", "/api/interview/history",
  "/api/stats", "/api/observability", "/api/refresh", "/api/notify-test",
  "/api/jobs/profile", "/api/jobs/direction", "/api/jobs", "/api/jobs/recommended",
  "/api/jobs/status", "/api/jobs/favorite", "/api/jobs/daily-collect", "/api/jobs/collect",
  "/api/jobs/fetch-details", "/api/companies", "/api/zhenti", "/api/oj/problems",
  "/api/oj/detail", "/api/oj/collect-all-stream", "/api/oj/collect",
  "/api/zhenti/collect", "/api/zhenti/cookie", "/api/zhenti/questions", "/api/zhenti/wrong",
  "/api/zhenti/plan", "/api/resume-plan", "/api/approval-pending", "/api/approval",
  "/api/interview-notes", "/api/run-discover", "/api/patrol-config", "/api/progress",
  "/api/rss/digest", "/api/rss/config", "/api/focus/status", "/api/focus/stats",
  "/api/focus/blacklist", "/api/mail/config", "/api/schedule", "/",
];

// 曾经被拆分器丢掉的方法门控路由（regression：必须存在且方法正确）
const METHOD_GATED = [
  ["/api/jobs/profile", "GET"],
  ["/api/jobs/profile", "POST"],
  ["/api/rss/check", "POST"],
  ["/api/focus/start", "POST"],
  ["/api/focus/stop", "POST"],
  ["/api/focus/distract", "POST"],
  ["/api/mail/test", "POST"],
  ["/api/mail/check", "POST"],
  ["/api/patrol-run", "POST"],
];

test("全部域路由注册齐全（原版 55 条内联路径一个不少；业务域经插件入口）", async () => {
  const { createRouter } = await import("../lib/routes/router.mjs");
  const router = createRouter();
  // 秋招助手插件入口：聚合 12 个业务域（与 widget.mjs 的插件加载同协议）
  const { register } = await import("../plugins/job-hunter/server.mjs");
  const { registerCoreRoutes } = await import("../lib/routes/core.mjs");
  register({ router, db: null, getCorsOrigin: () => "*", laneSubmit: (fn) => fn() });
  registerCoreRoutes(router); // runtime 全用默认空实现，注册本身不依赖 widget 运行时
  // 示例插件模板（阶段 2：新插件路由也应注册）
  const { loadPlugin, discoverPlugins } = await import("../lib/plugin-loader.ts");
  const tmpl = discoverPlugins().find((p) => p.manifest.id === "plugin-template");
  if (tmpl) await loadPlugin(tmpl, { router, db: null, getCorsOrigin: () => "*", laneSubmit: (fn) => fn(), log: () => {} });

  // 原版路径：任意方法命中即可（method 拆分后 GET/POST 分开注册也算命中）
  const missing = ORIGINAL_PATHS.filter((p) => {
    if (p === "/") return !router.resolve("/", "GET") && !router.resolve("/index.html", "GET");
    const hitAny = router.resolve(p, "GET") || router.resolve(p, "POST");
    return !hitAny;
  });
  assert.deepEqual(missing, [], `原版路由缺失：\n${missing.join("\n")}`);

  // 方法门控路由：精确方法必须命中
  const badMethod = METHOD_GATED.filter(([p, m]) => !router.resolve(p, m));
  assert.deepEqual(badMethod, [], `方法门控路由缺失：\n${badMethod.map((x) => x.join(" ")).join("\n")}`);

  // 注册总数 sanity（现 13 个域注册条数，防整个域文件被误删）
  assert.ok(router.size() >= 100, `注册路由总数异常少：${router.size()}`);

  // 新增路由回归（阶段 2/多源聚合后新增的路径）
  const NEW_PATHS = [
    "/api/iv-focus-sources", // 面试优先考察多源聚合（手动选配）
    "/api/plg/template/hello", // 示例插件模板路由
    "/api/plg/template/data",
    "/api/plugins", // 插件管理（阶段 3）
    "/api/plugins/toggle",
    "/api/plugins/settings",
    "/api/plugins/install",
    "/api/plugins/market",
    "/api/backup", // 数据备份与恢复
    "/api/backups",
    "/api/backups/restore",
    "/api/study/note", // 复习"显示答案"空答案回退（纯读讲解存档）
    "/api/interview/status", // 进行中会话查询（"继续上一场面试"入口；C8 恢复闭环）
    "/api/stop-discover", // 爬取停止入口（闭环清查第五批②：此前没有取消路径）
    "/api/schedule/delete", // 日程删除终态（闭环清查第五批③）
    "/api/scheduled-jobs", // 持久化定时任务列表/启停/立即运行（闭环清查第五批③：此前整层调度不可达）
    "/api/scheduled-jobs/toggle",
    "/api/scheduled-jobs/run",
    "/api/interview/history/delete", // 面试历史删除终态（闭环清查第五批③）
    // 目标岗位就绪度闭环（2026-10-17）：评审指出本列表是硬编码，
    // 新路由若不登记则"漏注册也测不出来"（router.size() >= 100 永远是绿的）→ 必须显式列出。
    "/api/readiness/roles", // 目标岗位列表/新增（GET+POST）
    "/api/readiness/roles/delete", // 归档目标岗位（软删）
    "/api/readiness/extract", // JD → 考点抽取（唯一 LLM 依赖点，失败降级 degraded:true）
    "/api/readiness/gaps", // 缺口比对结果（读物化缓存表）
    "/api/readiness/today", // 每日行动清单（本迭代核心交付物）
    "/api/readiness/readiness", // 就绪度分数 + parts + coverage
    // P1/P2 闭环（2026-12-20 全量修复）：候选题生成入口 + 周回顾
    "/api/candidates/generate-from-gaps",
    "/api/candidates/generate",
    "/api/candidates/write-back",
    "/api/weekly/review",
    // 安全运营与数据主体权利（2026-12-20 安全增强）
    "/api/security/report",
    "/api/privacy/export",
    "/api/privacy/clear",
  ];
  const missingNew = NEW_PATHS.filter((p) => !router.resolve(p, "GET") && !router.resolve(p, "POST"));
  assert.deepEqual(missingNew, [], `新增路由缺失：\n${missingNew.join("\n")}`);

  // Phase 2 契约覆盖率：高频路由应已挂 input/output 契约（withContract），防回归
  const contracted = router.schemaCount();
  assert.ok(contracted >= 15, `已挂契约的路由数应 >= 15（实际 ${contracted}）——高频路由迁移回归护栏`);
  const CONTRACT_GATED = [
    ["/api/chat", "POST"],
    ["/api/chat/session", "DELETE"],
    ["/api/interview/start", "POST"],
    ["/api/interview/answer", "POST"],
    ["/api/interview/end", "POST"],
    ["/api/review/add", "POST"],
    ["/api/review/submit", "POST"],
    ["/api/settings/rag", "POST"],
    ["/api/study-check", "POST"],
  ];
  for (const [p, m] of CONTRACT_GATED) {
    assert.ok(router.hasSchema(p, m), `高频路由应挂契约: ${p} ${m}`);
  }
});

test.after(() => cleanupTempDb(tmpDir));
