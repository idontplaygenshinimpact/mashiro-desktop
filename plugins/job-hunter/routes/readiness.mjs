// 全量 TS 升级工单阶段 4（插件）：routes/readiness.mjs → .ts 后保留的一行桶
// 为什么必须有：plugins/job-hunter/server.ts 按 .mjs 路径 import 各路由域
// （server.ts:8-19 十二个域全是 .mjs）——缺这个桶会 ERR_MODULE_NOT_FOUND，
// 导致整个 job-hunter 插件注册失败（连现有 12 个业务域一起挂，不只是新功能不可用）
export * from "./readiness.ts";
