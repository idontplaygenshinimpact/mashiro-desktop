// 判题执行器（worker 线程承载）：不可信用户代码在独立线程 + vm 双隔离中执行
// 为什么不用"宿主进程内 vm 直接跑"：
//   vm 不是安全边界——把宿主 realm 的函数对象（setTimeout/Promise/Date 等）注入 context 后，
//   原型链可达宿主 Function 构造器，任意用户代码可获宿主进程权限
//   （实测：Promise.constructor("return process.version")() 在注入式沙箱内返回宿主版本号）。
// 安全模型：
//   1. worker 是独立 JS 环境——无用户数据、无宿主句柄，逃逸最坏只能危害 worker 自身
//      （2026-08 实测补强：worker 与主进程同进程（worker_threads），逃逸可触达 worker 的 process——
//      process.exit 可杀主进程、process.env 可读 LLM key。已在 sandbox-worker.ts 入口遮蔽+清理）
//   2. 超时由主线程 worker.terminate() 真正终止（vm 的 async 挂起/定时器无法被 Promise.race 取消）
//   3. resourceLimits 限制栈/内存（防无限递归/大对象撑爆）——**已知边界（实测）**：
//      stackSizeMb 有效（无限递归 → RangeError 被捕获）；maxOldGenerationSizeMb **非硬上限**，
//      极端大分配（数百 MB）触发 V8 OOM → FATAL 杀整个进程（worker 线程 OOM 是进程级 fatal，
//      Node 平台行为，沙箱隔离不了）。判题场景实际防护 = timeout 掐断 + widget 守护自动重启兜底。
//   4. 主线程只传可序列化代码串，不传任何函数/句柄
import { Worker } from "node:worker_threads";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "sandbox-worker.ts");

/**
 * 在隔离 worker 中执行判题脚本
 * @param {{userCode: string, testCode: string, skeleton: string, timeoutMs?: number}} opts
 * @returns {Promise<{ok: boolean, success: boolean, tests: Array<{passed: boolean, label: string}>, logs: string[], error: string|null, durationMs: number}>}
 */
export interface SandboxTask {
  userCode: string;
  testCode?: string;
  skeleton?: string;
  /** 判题模式：core=LeetCode 核心代码模式（默认）；acm=标准输入输出（readline/print + 用例比对） */
  mode?: "core" | "acm";
  /** ACM 模式用例（多组输入输出） */
  cases?: Array<{ input?: string; expected?: string }>;
  timeoutMs?: number;
}
/** 判题结果（与上方 JSDoc 契约一致：调用方 lib/ai-career.mjs 直接读这些字段） */
export interface SandboxResult {
  ok: boolean; success: boolean;
  /** 用户代码超时被掐断：这是"没通过"，不是"服务不可用"（调用方据此决定 200/503） */
  timedOut?: boolean;
  tests: Array<{ passed: boolean; label: string; input?: string; expected?: string; actual?: string }>;
  logs: string[]; error: string | null; durationMs: number;
}
export function runInSandbox({ userCode, testCode, skeleton, mode = "core", cases = [], timeoutMs = 15000 }: SandboxTask): Promise<SandboxResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (payload: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 收尾回收 worker（幂等；超时分支已 terminate）；worker 尚未创建时（构造抛错）跳过
      worker?.terminate().catch(() => {});
      resolve(payload as unknown as SandboxResult);
    };
    let worker: Worker | undefined;
    try {
      worker = new Worker(WORKER_FILE, {
        workerData: {
          userCode: String(userCode || ""),
          testCode: String(testCode || ""),
          skeleton: String(skeleton || ""),
          mode: mode === "acm" ? "acm" : "core",
          cases: Array.isArray(cases) ? cases : [],
        },
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
      });
    } catch (e) {
      resolve({ ok: false, success: false, tests: [], logs: [], error: `执行器启动失败: ${(e instanceof Error ? e.message : String(e)).slice(0, 150)}`, durationMs: 0 });
      return;
    }
    const timer = setTimeout(() => {
      // 真正终止：async 挂起/沙箱定时器随 worker 一起回收（vm 方案做不到）
      worker.terminate().catch(() => {});
      // timedOut=true：用户代码死循环属于"没通过"，调用方要按 200 + success:false 返回，
      // 不能报 503（那会让界面以为服务挂了、去重试网络）。
      done({ ok: false, success: false, timedOut: true, tests: [], logs: [], error: `执行超时（${timeoutMs / 1000} 秒），已强制终止——检查是否有死循环/无限递归`, durationMs: timeoutMs });
    }, timeoutMs);
    worker.on("message", (msg) => done({ ok: true, ...msg, durationMs: Number(msg?.durationMs) || 0 }));
    worker.on("error", (err) => done({ ok: false, success: false, tests: [], logs: [], error: `执行器异常: ${String(err?.message || err).slice(0, 200)}`, durationMs: 0 }));
    worker.on("exit", (code) => {
      if (!settled) done({ ok: false, success: false, tests: [], logs: [], error: `执行器意外退出(${code})`, durationMs: 0 });
    });
  });
}
