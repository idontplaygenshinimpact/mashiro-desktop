// 安全事件台账 + 追加式哈希链（安全智能运营的最小底座）。
// 设计：append-only；每条记录 hash = sha256(prev_hash + 规范化字段)；verifySecurityChain 可定位被改动行。
// 隐私：detail 统一过 PII 脱敏并截断；不存工具参数原文/密钥。
import { createHash } from "node:crypto";
import { db } from "./db.mjs";
import { maskPii } from "./pii-mask.ts";

export type SecuritySeverity = "info" | "warn" | "critical";
export type SecurityCategory = "tool" | "mcp" | "egress" | "privacy" | "policy" | "system";

export interface SecurityEventInput {
  category: SecurityCategory;
  severity?: SecuritySeverity;
  event: string;
  actor?: string;
  sessionId?: string;
  toolName?: string;
  detail?: string;
}

export interface SecurityEventRow {
  id: number;
  ts: number;
  category: string;
  severity: string;
  event: string;
  actor: string;
  sessionId: string;
  toolName: string;
  detail: string;
  prevHash: string;
  hash: string;
}

const GENESIS = "GENESIS";
let schemaReady = false;

export function ensureSecuritySchema(): void {
  if (schemaReady) return;
  db.exec(`
  CREATE TABLE IF NOT EXISTS security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    category TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    event TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    tool_name TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(ts);
  CREATE INDEX IF NOT EXISTS idx_security_events_sev ON security_events(severity);
  `);
  schemaReady = true;
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function eventHash(prevHash: string, ts: number, category: string, severity: string, event: string, actor: string, sessionId: string, toolName: string, detail: string): string {
  return sha256([prevHash, ts, category, severity, event, actor, sessionId, toolName, detail].join("\x1f"));
}

/** 追加一条安全事件；永不阻断主流程（失败静默返回 false） */
export function recordSecurityEvent(input: SecurityEventInput): boolean {
  try {
    ensureSecuritySchema();
    const ts = Date.now();
    const category = String(input.category || "system");
    const severity = String(input.severity || "info");
    const event = String(input.event || "unknown").slice(0, 80);
    const actor = String(input.actor || "system").slice(0, 60);
    const sessionId = String(input.sessionId || "").slice(0, 80);
    const toolName = String(input.toolName || "").slice(0, 80);
    const detail = maskPii(String(input.detail || "")).slice(0, 300);
    const prev = db.prepare("SELECT hash FROM security_events ORDER BY id DESC LIMIT 1").get() as { hash?: unknown } | undefined;
    const prevHash = String(prev?.hash || GENESIS);
    const hash = eventHash(prevHash, ts, category, severity, event, actor, sessionId, toolName, detail);
    db.prepare(
      `INSERT INTO security_events (ts, category, severity, event, actor, session_id, tool_name, detail, prev_hash, hash)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(ts, category, severity, event, actor, sessionId, toolName, detail, prevHash, hash);
    return true;
  } catch { return false; }
}

function rowToEvent(r: Record<string, unknown>): SecurityEventRow {
  return {
    id: Number(r.id) || 0,
    ts: Number(r.ts) || 0,
    category: String(r.category || ""),
    severity: String(r.severity || ""),
    event: String(r.event || ""),
    actor: String(r.actor || ""),
    sessionId: String(r.session_id || ""),
    toolName: String(r.tool_name || ""),
    detail: String(r.detail || ""),
    prevHash: String(r.prev_hash || ""),
    hash: String(r.hash || ""),
  };
}

/** 最近 N 条安全事件（按 id 倒序） */
export function listSecurityEvents(limit = 50): SecurityEventRow[] {
  try {
    ensureSecuritySchema();
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const rows = db.prepare("SELECT * FROM security_events ORDER BY id DESC LIMIT ?").all(n) as Array<Record<string, unknown>>;
    return rows.map(rowToEvent);
  } catch { return []; }
}

export interface ChainVerifyResult {
  ok: boolean;
  total: number;
  brokenAt?: number;
  reason?: string;
}

/** 校验哈希链完整性：逐条重算 hash 并检查 prev_hash 衔接；可定位第一处断点 */
export function verifySecurityChain(): ChainVerifyResult {
  try {
    ensureSecuritySchema();
    const rows = db.prepare("SELECT * FROM security_events ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    let prev = GENESIS;
    for (const raw of rows) {
      const r = rowToEvent(raw);
      const expected = eventHash(prev, r.ts, r.category, r.severity, r.event, r.actor, r.sessionId, r.toolName, r.detail);
      if (r.prevHash !== prev) {
        return { ok: false, total: rows.length, brokenAt: r.id, reason: "prev_hash 与上一条不衔接" };
      }
      if (r.hash !== expected) {
        return { ok: false, total: rows.length, brokenAt: r.id, reason: "记录内容与 hash 不一致（疑似被改动）" };
      }
      prev = r.hash;
    }
    return { ok: true, total: rows.length };
  } catch (e) {
    return { ok: false, total: 0, reason: String((e as { message?: unknown })?.message || e).slice(0, 120) };
  }
}

export interface SecuritySummary {
  ok: boolean;
  windowDays: number;
  since: number;
  total: number;
  bySeverity: { info: number; warn: number; critical: number };
  byCategory: Record<string, number>;
  chain: ChainVerifyResult;
  recent: SecurityEventRow[];
}

/** 近 N 天安全事件汇总 + 链完整性 + 最近事件（供 /api/security/report 与面板） */
export function securitySummary(now = Date.now(), days = 7): SecuritySummary {
  ensureSecuritySchema();
  const windowDays = Math.max(1, Math.min(90, Number(days) || 7));
  const since = now - windowDays * 24 * 3600 * 1000;
  const bySeverity = { info: 0, warn: 0, critical: 0 };
  const byCategory: Record<string, number> = {};
  let total = 0;
  try {
    const rows = db.prepare("SELECT severity, category, COUNT(*) n FROM security_events WHERE ts >= ? GROUP BY severity, category").all(since) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const n = Number(r.n) || 0;
      total += n;
      const sev = String(r.severity || "info") as keyof typeof bySeverity;
      if (sev in bySeverity) bySeverity[sev] += n;
      const cat = String(r.category || "system");
      byCategory[cat] = (byCategory[cat] || 0) + n;
    }
  } catch { /* ignore */ }
  return {
    ok: true,
    windowDays,
    since,
    total,
    bySeverity,
    byCategory,
    chain: verifySecurityChain(),
    recent: listSecurityEvents(10),
  };
}
