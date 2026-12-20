// 推荐曝光埋点：/api/readiness/today 每次把推荐给用户的条目记入 recommendation_events（role+point+day 幂等，只保留当天首次曝光）。
// 为什么需要：周回顾指标①「推荐后开始练习」此前没有真实分母——只能用岗位缺口集合近似。
// 有了曝光事件后，分母=当天真正展示过的推荐项，分子=其中当天被勾选完成的项（daily_action_log.done=1）。
// 不调模型；写入失败/表未迁移时静默降级（埋点不能阻断推荐展示）。
import { db } from "./db.mjs";

export interface ExposureItem {
  point?: unknown;
  state?: unknown;
  minutes?: unknown;
}

function hasTable(name: string): boolean {
  try { return (db.prepare("PRAGMA table_info(" + name + ")").all() as unknown[]).length > 0; } catch { return false; }
}

function localDay(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export interface RecordResult {
  ok: boolean;
  /** 本次新写入的曝光条数（已存在的不计） */
  recorded: number;
  /** 表未迁移或参数为空时跳过 */
  skipped: boolean;
}

/** 记录当天推荐曝光：同 role+point+day 只记首次（INSERT OR IGNORE），rank 表示在当日清单中的位置 */
export function recordRecommendations(roleId: string, items: readonly ExposureItem[], now = Date.now()): RecordResult {
  if (!roleId || !Array.isArray(items) || !items.length) return { ok: true, recorded: 0, skipped: true };
  if (!hasTable("recommendation_events")) return { ok: false, recorded: 0, skipped: true };
  const day = localDay(now);
  let recorded = 0;
  try {
    const stmt = db.prepare(
      "INSERT OR IGNORE INTO recommendation_events (id, role_id, point, day, rank, state, minutes, recommended_at) VALUES (?,?,?,?,?,?,?,?)"
    );
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const point = String(it?.point ?? "").trim();
      if (!point) continue;
      const id = `re_${roleId}_${point}_${day}`;
      const r = stmt.run(id, roleId, point, day, i + 1, String(it?.state ?? ""), Math.max(0, Math.floor(Number(it?.minutes) || 0)), now);
      recorded += Number((r as { changes?: unknown })?.changes || 0);
    }
    return { ok: true, recorded, skipped: false };
  } catch {
    return { ok: false, recorded: 0, skipped: false };
  }
}

/** 读取某天（默认今天）的曝光记录（供测试/审计/排查用） */
export function listRecommendations(roleId: string, day?: string): Array<{ point: string; rank: number; state: string; day: string }> {
  if (!hasTable("recommendation_events")) return [];
  const d = day || localDay(Date.now());
  try {
    const rows = db.prepare(
      "SELECT point, rank, state, day FROM recommendation_events WHERE role_id=? AND day=? ORDER BY rank ASC"
    ).all(roleId, d) as Array<{ point?: unknown; rank?: unknown; state?: unknown; day?: unknown }>;
    return rows.map((r) => ({ point: String(r.point ?? ""), rank: Number(r.rank) || 0, state: String(r.state ?? ""), day: String(r.day ?? d) }));
  } catch {
    return [];
  }
}
