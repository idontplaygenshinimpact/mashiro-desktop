// 权限审批模块（human-in-the-loop，对标 Claude Code permission 简化版）
// 工具分级：auto（自动执行）/ confirm（每次调用需用户批准，带超时）
// 会话级 auto-approve：一次允许后，本次会话同类工具不再询问（对标 CC 的 auto-approve-until-session-end）
// 设计要点：
//   - 审批请求挂起对应工具调用（Promise），面板决定后 resolve
//   - 超时（APPROVAL_TIMEOUT_MS）默认拒绝（deny-first 原则）
//   - 同一工具并发的多个请求合并为一次询问（避免刷屏）
// 全量 TS 升级工单阶段 2 批次 S5：lib/permission.mjs 保留为桶（agent/routes/测试/脚本 13 处调用方零改动）
import { recordDecision } from "./trace.mjs";

const APPROVAL_TIMEOUT_MS = 60000; // 审批等待超时（默认拒绝）

/** 审批结果（allow 决定；timeout=超时默认拒绝；autoApproved=会话级延续） */
export interface ApprovalResult {
  allow: boolean;
  reason?: string;
  timeout?: boolean;
  autoApproved?: boolean;
  sessionApproved?: boolean;
}

/** 待审批条目（pending Map 值：决策后 resolve + 清理 timer） */
interface PendingEntry {
  args: unknown;
  reason: string;
  requestedAt: number;
  promise: Promise<ApprovalResult>;
  resolve: (result: ApprovalResult) => void;
  timer?: NodeJS.Timeout;
  sessionId?: string; // S1：所属会话（决策时回写对应会话的 approve/deny 集合）
}

// S1 会话隔离：原实现用进程级 Set——A 会话的批准/拒绝会串到 B 会话（且 A 重置会清空 B）。
// 现全部按 `${sessionId}|${toolName}` 复合键隔离；未传 sessionId 的调用方走 "default"（向后兼容）。
const pending = new Map<string, PendingEntry>(); // `${sid}|${toolName}` -> 待审批条目
const sessionApproved = new Set<string>();  // `${sid}|${toolName}` 已批准
const sessionDenied = new Set<string>();    // `${sid}|${toolName}` 已拒绝

// 禁止会话级 auto-approve 的工具（外部副作用/不可逆操作——每次都必须用户确认）
const SESSION_APPROVE_DENIED = new Set(["job_apply"]);

/** 会话隔离键（sessionId 截断防超长；空 → default） */
function akey(sessionId: string | undefined, toolName: string): string {
  return `${String(sessionId || "default").slice(0, 64)}|${toolName}`;
}

/** 会话级已拒绝清单查询（checkToolPermission 命中即拒绝） */
export function isSessionDenied(toolName: string, sessionId = "default"): boolean {
  return sessionDenied.has(akey(sessionId, toolName));
}

/** 记录会话级拒绝（用户显式拒绝或审批超时） */
export function markSessionDenied(toolName: string, sessionId = "default"): void {
  sessionDenied.add(akey(sessionId, toolName));
}

/** 会话边界重置（新对话开始时调用）：只清指定会话的批准/拒绝，不误伤其他会话（S1） */
export function resetSessionApprovals(sessionId = "default"): void {
  const prefix = `${String(sessionId || "default").slice(0, 64)}|`;
  for (const k of [...sessionApproved]) if (k.startsWith(prefix)) sessionApproved.delete(k);
  for (const k of [...sessionDenied]) if (k.startsWith(prefix)) sessionDenied.delete(k);
}

/** 请求一次审批：挂起直到用户决定或超时。返回 { allow: true } 或 { allow: false, reason } */
export function requestApproval({ toolName, args, reason, sessionId = "default" }: { toolName: string; args: unknown; reason?: string; sessionId?: string }): Promise<ApprovalResult> {
  const key = akey(sessionId, toolName);
  if (sessionApproved.has(key)) return Promise.resolve({ allow: true, autoApproved: true });
  const existing = pending.get(key);
  if (existing) return existing.promise; // 同会话同工具并发请求：共享同一个决策
  let resolveFn: (result: ApprovalResult) => void = () => {};
  const promise = new Promise<ApprovalResult>((resolve) => { resolveFn = resolve; });
  const entry: PendingEntry = {
    args,
    reason: reason || toolName,
    requestedAt: Date.now(),
    promise,
    sessionId,
    resolve: (result) => {
      clearTimeout(entry.timer);
      if (pending.get(key) === entry) pending.delete(key);
      resolveFn(result);
    },
  };
  entry.timer = setTimeout(() => {
    if (pending.get(key) === entry) pending.delete(key);
    resolveFn({ allow: false, reason: "审批超时（默认拒绝）", timeout: true });
  }, APPROVAL_TIMEOUT_MS);
  pending.set(key, entry);
  return promise;
}

/** 面板查询：当前待审批的请求列表（可按会话过滤） */
export function getPendingApprovals(sessionId?: string): Array<{ toolName: string; reason: string; args: unknown; requestedAt: number; sessionId?: string }> {
  const out: Array<{ toolName: string; reason: string; args: unknown; requestedAt: number; sessionId?: string }> = [];
  for (const [key, e] of pending.entries()) {
    const [sid, tool] = key.split("|");
    if (sessionId !== undefined && sid !== String(sessionId || "default").slice(0, 64)) continue;
    out.push({ toolName: tool, reason: e.reason, args: e.args, requestedAt: e.requestedAt, sessionId: sid });
  }
  return out;
}

/** 用户决策：allow=true 允许（session=true 且工具不在禁用名单则本会话不再询问）；false 拒绝（记入会话级 deny）
 *  sessionId 可选：不传则在所有待审批中按工具名查找（兼容旧调用）；传则精确定位该会话。 */
export function resolveApproval(toolName: string, { allow, session = false, sessionId }: { allow: boolean; session?: boolean; sessionId?: string }): { ok: boolean; error?: string } {
  let entry = sessionId !== undefined ? pending.get(akey(sessionId, toolName)) : undefined;
  if (!entry) {
    // 未指定会话或未命中：按工具名兜底查找（旧行为兼容；多会话并发的同工具需显式传 sessionId）
    const found = [...pending.entries()].find(([k]) => k.split("|")[1] === toolName);
    if (found) entry = found[1];
  }
  if (!entry) return { ok: false, error: `没有待审批的 ${toolName} 请求` };
  const sid = entry.sessionId || "default";
  if (!allow) {
    markSessionDenied(toolName, sid);
  } else if (session && !SESSION_APPROVE_DENIED.has(toolName)) {
    sessionApproved.add(akey(sid, toolName));
  }
  entry.resolve({ allow: !!allow, sessionApproved: session });
  return { ok: true };
}

/** 会话级已批准清单（调试/展示用；可按会话过滤） */
export function getSessionApproved(sessionId?: string): string[] {
  if (sessionId === undefined) return [...sessionApproved].map((k) => k.split("|")[1]);
  const prefix = `${String(sessionId || "default").slice(0, 64)}|`;
  return [...sessionApproved].filter((k) => k.startsWith(prefix)).map((k) => k.split("|")[1]);
}

/** 将一次审批决策规范化为 'allow'/'deny' 并写入决策账本（metadata only，不存工具参数/内容）。
 *  deny-first：任何非 'allow'/true 的输入（含 'deny'/'timeout'/'tool_error'/false/未知）一律记为 'deny'。 */
export function resolveApprovalDecision(proposal: Record<string, unknown> | null | undefined, decision: unknown, reason?: string | null): "allow" | "deny" {
  const p = proposal || {};
  const allow = decision === "allow" || decision === true;
  const canonical = allow ? "allow" : "deny";
  try {
    recordDecision({
      sessionId: (p.sessionId ?? p.session_id ?? null) as string | null,
      decision: canonical,
      toolName: (p.toolName ?? p.tool ?? p.name ?? null) as string | null,
      reason: (reason ?? p.reason ?? null) as string | null,
      policyRef: (p.policyRef ?? p.policy_ref ?? p.policy ?? null) as string | null,
      approvedBy: canonical === "allow" ? (p.approvedBy as string | undefined ?? "user") : null,
    });
  } catch { /* ledger 永不阻断主流程 */ }
  return canonical;
}
