// 数据主体权利（本地版）：个人数据导出 + 指定范围清除（带确认短语 + 安全事件审计）。
// 安全边界：导出不含 settings（含模型 API Key / 令牌等凭据）；清除仅支持明确范围与显式 confirm="DELETE"。
import { db } from "./db.mjs";
import { recordSecurityEvent } from "./security-events.ts";

/** 允许导出的业务表（用户可读数据；不含 settings/密钥） */
const EXPORT_TABLES: readonly string[] = [
  "target_roles",
  "readiness_gaps",
  "question_candidates",
  "chat_history",
  "review_cards",
  "study_plan_items",
  "retest_tasks",
  "retest_attempts",
  "daily_action_log",
  "recommendation_events",
  "practice_attempts",
];

function hasTable(name: string): boolean {
  try { return (db.prepare("PRAGMA table_info(" + name + ")").all() as unknown[]).length > 0; } catch { return false; }
}

export interface PrivacyExport {
  ok: boolean;
  app: string;
  exportVersion: number;
  exportedAt: string;
  tables: Record<string, unknown[]>;
  excluded: { tables: string[]; reason: string };
  note: string;
}

/** 导出当前用户业务数据快照（JSON）；不包含 settings/凭据与 output 文件 */
export function exportUserData(): PrivacyExport {
  const tables: Record<string, unknown[]> = {};
  for (const t of EXPORT_TABLES) {
    if (!hasTable(t)) continue;
    try { tables[t] = db.prepare(`SELECT * FROM [${t}]`).all() as unknown[]; } catch { tables[t] = []; }
  }
  try {
    recordSecurityEvent({ category: "privacy", severity: "info", event: "privacy.export", actor: "user", detail: `tables=${Object.keys(tables).length}` });
  } catch { /* 导出不因审计失败而失败 */ }
  return {
    ok: true,
    app: "Mashiro",
    exportVersion: 1,
    exportedAt: new Date().toISOString(),
    tables,
    excluded: { tables: ["settings"], reason: "settings 可能包含模型 API Key / 令牌等凭据，不随个人数据导出" },
    note: "仅包含本机数据库业务表快照；output 学习文档与 backups 备份文件不在此 JSON 内。",
  };
}

export type ClearScope = "chat" | "trace";

export interface ClearResult {
  ok: boolean;
  scope?: ClearScope;
  deleted?: Record<string, number>;
  error?: string;
}

/** 清除指定范围数据：chat=聊天记录；trace=可观测/决策台账；必须 confirm="DELETE" */
export function clearLocalData(input: { scope?: unknown; confirm?: unknown }): ClearResult {
  const scope = String(input?.scope || "") as ClearScope;
  if (scope !== "chat" && scope !== "trace") return { ok: false, error: "scope 仅支持 chat | trace" };
  if (String(input?.confirm || "") !== "DELETE") return { ok: false, error: '需要 confirm="DELETE" 确认删除（不可恢复）' };
  const deleted: Record<string, number> = {};
  const del = (table: string): number => {
    if (!hasTable(table)) return 0;
    try { return Number(db.prepare(`DELETE FROM [${table}]`).run().changes || 0); } catch { return 0; }
  };
  if (scope === "chat") {
    deleted.chat_history = del("chat_history");
  } else {
    for (const t of ["trace_llm", "trace_tools", "decision_ledger"]) deleted[t] = del(t);
  }
  const rows = Object.values(deleted).reduce((a, b) => a + b, 0);
  recordSecurityEvent({ category: "privacy", severity: "warn", event: "privacy.clear", actor: "user", detail: `scope=${scope} rows=${rows}` });
  return { ok: true, scope, deleted };
}
