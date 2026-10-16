// MCP 服务启动护栏（回归：2026-10-17 实测「服务根本起不来」却无人发现）
//
// 背景：lib/mcp-gate.ts 的 SENSITIVE_CONFIRM_FIELD 曾是**裸 JSON Schema**，
// 被 mcp-server.mjs 展开后传给 server.tool() → SDK 1.30 抛
//   "expected a Zod schema or ToolAnnotations, but received an unrecognized object"
// 异常发生在 stdio connect() **之前** → 进程 exit 1 → 13 个工具全部不可用，
// 且桌宠自身 data/mcp-servers.json 的自环也一起失效。
//
// 为什么当时全套门禁全绿却漏掉：
//   1) tsc 查不出——三处 server.tool(...) 调用点被 JSDoc 的 any 断言抹平；
//   2) tests/mcp-gate.test.mjs 只测 checkMcpReadGate 纯函数，从不构造真 schema；
//   3) 没有任何测试真的**把服务拉起来**。
// 本测试补的正是第 3 条：真启动、真握手、真列工具。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 子进程隔离用临时库：mcp-server 启动时 getSettingsApiKey() 会打开 DB 并跑迁移，
// 不能让它动真实 data/mianshi.db（setupTempDb 的 env 只作用于本进程）
const childDbDir = mkdtempSync(path.join(tmpdir(), "mianshi-mcp-start-"));
process.on("exit", () => {
  try { rmSync(childDbDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** README 承诺暴露的 13 个 MCP 工具（契约：少了/多了都要显式改这里） */
const EXPECTED_TOOLS = [
  "search_posts",
  "solve_question",
  "get_study_plan",
  "start_interview",
  "get_personal_profile",
  "get_jobs_status",
  "get_schedule_events",
  "get_study_progress",
  "get_project_archives",
  "generate_project_guide",
  "read_project_file",
  "read_dev_history",
  "generate_dev_history_guide",
];

/**
 * 以「按 data/mcp-servers.json 原样」的方式启动 mcp-server.mjs（**不加任何 flag**）并跑 MCP 握手。
 * 用临时 DB 隔离：只 spawn 不 import，避免污染真实库。
 */
function startServerAndListTools(timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["mcp-server.mjs"], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      // 与 data/mcp-servers.json 的自环配置一致：普通 node，无 --experimental-strip-types
      env: {
        ...process.env,
        MIANSHI_TEST: "1",
        // 隔离 DB：不碰真实 data/mianshi.db（服务启动会打开库跑迁移）
        MIANSHI_DB_PATH: path.join(childDbDir, "test.db"),
        // 隔离数据/产出目录（含 widget-error.log / nowcoder-cookie.json / backups 等落点）
        MIANSHI_DATA_DIR: childDbDir,
        MIANSHI_OUTPUT_DIR: path.join(childDbDir, "output"),
      },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      resolve(result);
    };

    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => done({ alive: false, error: String(e && e.message), stderr }));
    child.on("exit", (code) => {
      // 提前退出 = 启动即崩（正是本次要防的回归）
      done({ alive: false, exitCode: code, stdout, stderr });
    });

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");

    const timer = setTimeout(() => {
      const tools = [];
      let serverInfo = null;
      for (const line of stdout.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("{")) continue;
        try {
          const j = JSON.parse(t);
          if (j.id === 1 && j.result) serverInfo = j.result.serverInfo || null;
          if (j.id === 2 && j.result && Array.isArray(j.result.tools)) {
            for (const tool of j.result.tools) tools.push(tool.name);
          }
        } catch { /* 非 JSON 行忽略 */ }
      }
      done({ alive: true, serverInfo, tools, stderr });
    }, 6000);

    // 留足启动时间再握手（进程启动 + 模块加载）
    setTimeout(() => {
      if (settled) return;
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "startup-guard", version: "1" } },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    }, 2500);

    // 总超时兜底：卡死也算失败（不留悬挂子进程）
    setTimeout(() => done({ alive: true, tools: [], serverInfo: null, stderr, timedOut: true }), timeoutMs);
  });
}

// 启动一次、多条断言共享（每次 spawn 要 ~6s；重复 4 次纯属浪费 CI 时间）。
// 一致性不受影响：若启动失败，startResult.alive=false 会让每条断言都显式失败。
let startResultPromise = null;
const getStartResult = () => (startResultPromise ??= startServerAndListTools());

test("MCP 服务能启动：按 mcp-servers.json 原样命令（无 flag）不崩、能握手", async () => {
  const r = await getStartResult();
  assert.equal(
    r.alive,
    true,
    `mcp-server.mjs 启动即崩（exit=${r.exitCode}）——这正是 2026-10-17 的回归：\n${String(r.stderr).slice(0, 600)}`,
  );
  assert.ok(r.serverInfo, `initialize 无响应（服务未完成 MCP 握手）。stderr: ${String(r.stderr).slice(0, 400)}`);
  assert.equal(r.serverInfo.name, "mashiro-desktop");
});

test("MCP 服务暴露 13 个工具，名字与 README 契约一致（防 schema 崩回 0 工具）", async () => {
  const r = await getStartResult();
  assert.ok(Array.isArray(r.tools), "tools 列表缺失");
  assert.equal(
    r.tools.length,
    EXPECTED_TOOLS.length,
    `工具数应为 ${EXPECTED_TOOLS.length}，实得 ${r.tools.length}` +
      (r.tools.length === 0 ? `——服务起来了但一个工具都没注册（schema 被 SDK 拒绝）。stderr: ${String(r.stderr).slice(0, 400)}` : ""),
  );
  assert.deepEqual([...r.tools].sort(), [...EXPECTED_TOOLS].sort(), "工具名与 README 契约不一致");
});

test("敏感工具的 confirm 参数是合法 Zod 字段（防退回裸 JSON Schema → SDK 抛异常）", async () => {
  const r = await getStartResult();
  // 三个敏感工具必须出现在列表里——它们正是曾导致启动崩溃的那三个
  for (const name of ["get_personal_profile", "get_schedule_events", "get_project_archives"]) {
    assert.ok(r.tools?.includes(name), `敏感工具 ${name} 未注册（schema 不合法会导致整个服务起不来）`);
  }
});

test("门控 schema 导出的 SENSITIVE_CONFIRM_FIELD 是 Zod raw shape（单测口径）", async () => {
  const { SENSITIVE_CONFIRM_FIELD } = await import("../lib/mcp-gate.ts");
  const field = SENSITIVE_CONFIRM_FIELD?.confirm;
  assert.ok(field, "confirm 字段存在");
  // Zod schema 的特征：有 safeParse / optional 方法链，而不是裸对象 { type: "string", enum: [...] }
  assert.equal(typeof field.safeParse, "function", "confirm 必须是 Zod schema（不能是裸 JSON Schema）");
  assert.equal(field.safeParse("yes").success, true, "confirm='yes' 通过校验");
  assert.equal(field.safeParse("no").success, false, "confirm='no' 被拒（枚举限定 yes）");
  assert.equal(field.safeParse(undefined).success, true, "confirm 可省略（optional）");
});
