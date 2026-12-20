// 架构 P1-3：MCP 敏感数据读取门控 + 审计
// 背景：MCP 13 工具全只读且无 confirm 门控（mcp-server.mjs 仅 key 校验）——外部 agent
// （Claude Code/Cline 等）可无感直读简历/日程/项目档案。本模块提供可配置门控：
//   - 默认不开启（保持"数据工具零配置可用"的承诺）——环境变量 MIANSHI_MCP_GATE=on 开启
//   - 开启后：敏感工具（简历/日程/项目档案）必须在参数里显式 confirm:"yes" 才放行，
//     否则返回需确认提示（MCP 客户端会展示给用户，由其决定是否配合重试）
//   - 审计：每次敏感工具读取（含放行与拒绝）写 trace_tools（脱敏：只记参数键名）
// 纯函数设计：不 import mcp-server（避免循环依赖），可独立单测。
import { z } from "zod";
import { traceTool } from "./trace.mjs";
import { recordSecurityEvent } from "./security-events.ts";

/** 敏感数据工具集（可读个人隐私/本地源码——外部 agent 无感读取需门控） */
export const SENSITIVE_MCP_TOOLS: ReadonlySet<string> = new Set([
  "get_personal_profile",   // 简历（教育/项目/技能/求职目标）
  "get_schedule_events",    // 面试/笔试日程
  "get_project_archives",   // 本地项目源码档案
]);

/** 是否敏感数据工具 */
export function isSensitiveMcpTool(name: unknown): boolean {
  return SENSITIVE_MCP_TOOLS.has(String(name || ""));
}

/** 门控是否开启（默认关——零配置可用承诺；env 开启） */
export function mcpReadGateEnabled(): boolean {
  return process.env.MIANSHI_MCP_GATE === "on";
}

/** 门控检查结果（allow 放行；拒绝带 error 提示） */
export interface McpGateResult {
  allow: boolean;
  error?: string;
}

/**
 * 门控检查：敏感工具 + 门控开启时，必须显式 confirm:"yes" 才放行
 */
export function checkMcpReadGate(name: string, args: Record<string, unknown> = {}): McpGateResult {
  if (!isSensitiveMcpTool(name)) return { allow: true };
  if (!mcpReadGateEnabled()) return { allow: true }; // 门控关闭：零配置可用
  const confirmed = args?.confirm === true || args?.confirm === "yes" || args?.confirm === "YES";
  if (!confirmed) {
    return {
      allow: false,
      error: `「${name}」读取个人敏感数据（简历/日程/项目档案）需要确认：请带参数 confirm:"yes" 重试（或由用户在 Mashiro 环境变量 MIANSHI_MCP_GATE 关闭门控）。`,
    };
  }
  return { allow: true };
}

/**
 * 审计一次 MCP 读取（放行与拒绝都记录——谁读了什么可追溯）
 * 脱敏：只记参数键名不记值（trace_tools 隐私标准，与 agent 工具一致）
 */
export function recordMcpRead(name: string, args: unknown = {}, ok = true): void {
  try {
    const keys = args && typeof args === "object" ? Object.keys(args) : [];
    traceTool({
      sessionId: "mcp",
      toolName: `mcp_read:${name}`,
      args: { _redacted: true, argKeys: keys },
      ok,
      error: ok ? null : "门控拒绝",
      durationMs: 0,
    });
    recordSecurityEvent({
      category: "mcp",
      severity: ok ? "info" : "warn",
      event: "mcp.sensitive_read",
      actor: "mcp",
      toolName: `mcp_read:${name}`,
      detail: ok ? "敏感数据读取放行" : "敏感数据读取被门控拒绝",
    });
  } catch { /* 审计失败不影响读取 */ }
}

/**
 * MCP 工具 schema 里给敏感工具注入的可选 confirm 参数（server.tool 声明用）。
 *
 * 必须是 **Zod raw shape**，不能是裸 JSON Schema 对象：
 * 此前这里是 `{ confirm: { type: "string", enum: ["yes"], description } }`，被
 * mcp-server.mjs 的 `{ ...SENSITIVE_CONFIRM_FIELD }` 展开后传给 server.tool()，
 * 而 @modelcontextprotocol/sdk 只接受 Zod schema 或 ToolAnnotations，于是**抛异常**：
 *   Error: Tool get_personal_profile expected a Zod schema or ToolAnnotations,
 *          but received an unrecognized object
 * 该异常发生在 stdio connect() 之前 → 进程 exit 1 → MCP 服务**根本起不来**，
 * 13 个工具一个都调不到（且桌宠自身 data/mcp-servers.json 的自环也一起失效）。
 *
 * 为什么测试没拦住：tsc 查不出（三处调用点被 JSDoc 的 any 类型断言抹平），
 * 单元测试只测 checkMcpReadGate（纯函数、不看 schema），没有「服务能启动」的护栏。
 * 现已补 tests/mcp-server-start.test.mjs。
 */
export const SENSITIVE_CONFIRM_FIELD = {
  confirm: z.enum(["yes"]).optional().describe("确认为本人读取敏感数据——传 'yes' 才放行（门控开启时必需）"),
};
