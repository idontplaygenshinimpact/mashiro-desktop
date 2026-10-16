// 全量 TS 升级工单阶段 4：lib/readiness.mjs → .ts 后保留的一行桶
// 调用方（plugins/job-hunter/routes/readiness.mjs、测试tests/readiness-*.test.mjs）按 .mjs 路径加载 → 零改动
export * from "./readiness.ts";
