// P2 周回顾：三项有明确分母的闭环指标 + 已练/仍漏答/已验证记录入口。
// 不调模型：全部基于真实表（daily_action_log / recommendation_events / retest_tasks / retest_attempts / readiness_gaps）统计。
// 口径如实标注：指标①优先用推荐曝光事件（recommendation_events）做真实分母；无曝光数据时退回"岗位推荐考点集合"近似口径并注明。
import { db } from "./db.mjs";

export interface WeekRange { fromDay: string; toDay: string; fromTs: number; toTs: number; }

/** 最近 7 天（含今天）的本地日期范围 */
export function currentWeek(now = Date.now()): WeekRange {
  const d = new Date(now);
  const toDay = localDay(d);
  const from = new Date(d.getTime() - 6 * 86400000);
  return { fromDay: localDay(from), toDay, fromTs: from.getTime(), toTs: now };
}
function localDay(d: Date): string {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function hasTable(name: string): boolean {
  try { return (db.prepare("PRAGMA table_info(" + name + ")").all() as unknown[]).length > 0; } catch { return false; }
}
function ratio(num: number, den: number) {
  return { numerator: num, denominator: den, percent: den > 0 ? Math.round((num / den) * 1000) / 10 : null };
}

export interface WeeklyMetric { numerator: number; denominator: number; percent: number | null; basis: string; }
export interface WeeklyRecord { point: string; display: string; kind: "practiced" | "stillMissing" | "verified"; entry: string; }
export interface WeeklyReview {
  ok: boolean;
  range: WeekRange;
  metrics: {
    startedAfterRecommendation: WeeklyMetric;
    dueRetestCompleted: WeeklyMetric;
    passedAmongCompleted: WeeklyMetric;
  };
  records: WeeklyRecord[];
  note: string;
}

/**
 * 生成周回顾。所有分母来自真实记录，分母为 0 时 percent=null（不写 0%——0% 与"无数据"不同）。
 * @param roleId 目标岗位；缺省统计全部岗位
 */
export function buildWeeklyReview(roleId?: string): WeeklyReview {
  const range = currentWeek();
  const empty = (basis: string): WeeklyMetric => ({ ...ratio(0, 0), basis });
  if (!hasTable("daily_action_log") || !hasTable("retest_tasks")) {
    return {
      ok: false, range,
      metrics: { startedAfterRecommendation: empty("表未迁移"), dueRetestCompleted: empty("表未迁移"), passedAmongCompleted: empty("表未迁移") },
      records: [], note: "周回顾所需的行动/复测表未迁移，无法统计（不编数）。",
    };
  }

  // ① 推荐后开始练习：优先用推荐曝光（recommendation_events）做分母（当天被推荐且当天勾选完成）；
  //    无曝光数据时退回"岗位推荐考点（need=1）集合"近似口径，并在 basis 里注明，不冒充真实曝光转化。
  const roleFilter = roleId ? "AND role_id=?" : "";
  const roleArgs = roleId ? [roleId] : [];
  const doneRows = db.prepare(
    `SELECT DISTINCT point FROM daily_action_log WHERE day>=? AND day<=? AND done=1 ${roleFilter}`
  ).all(range.fromDay, range.toDay, ...roleArgs) as Array<{ point: string }>;
  let recommendedTotal = 0;
  if (hasTable("readiness_gaps")) {
    const q = roleId
      ? db.prepare("SELECT COUNT(*) n FROM readiness_gaps WHERE need=1 AND role_id=?").get(roleId)
      : db.prepare("SELECT COUNT(*) n FROM readiness_gaps WHERE need=1").get();
    recommendedTotal = Number((q as { n?: unknown })?.n) || 0;
  }
  const startedSet = new Set(doneRows.map((r) => String(r.point)));
  const startedCount = roleId
    ? [...startedSet].filter((p) => {
      const q = db.prepare("SELECT 1 FROM readiness_gaps WHERE need=1 AND role_id=? AND point=?").get(roleId, p);
      return !!q;
    }).length
    : startedSet.size;

  // 真实曝光口径：本周 recommendation_events（role+point+day 去重）为分母，其中当天被勾选完成的为分子
  let exposureNum = 0, exposureDen = 0, hasExposure = false;
  if (hasTable("recommendation_events")) {
    const expRows = db.prepare(
      `SELECT role_id, point, day FROM recommendation_events WHERE day>=? AND day<=? ${roleFilter}`
    ).all(range.fromDay, range.toDay, ...roleArgs) as Array<{ role_id: string; point: string; day: string }>;
    if (expRows.length) {
      hasExposure = true;
      exposureDen = expRows.length;
      for (const e of expRows) {
        const hit = db.prepare(
          "SELECT 1 FROM daily_action_log WHERE role_id=? AND point=? AND day=? AND done=1 LIMIT 1"
        ).get(e.role_id, e.point, e.day);
        if (hit) exposureNum += 1;
      }
    }
  }

  // ② 到期复测完成率：本周到期（due_day 在范围内）且有作答的任务 / 本周到期任务
  const dueTasks = db.prepare(
    `SELECT id, point, display, state FROM retest_tasks WHERE due_day>=? AND due_day<=?`
  ).all(range.fromDay, range.toDay) as Array<{ id: string; point: string; display: string; state: string }>;
  const attemptedIds = new Set<string>();
  if (hasTable("retest_attempts")) {
    for (const t of dueTasks) {
      const q = db.prepare("SELECT 1 FROM retest_attempts WHERE task_id=? LIMIT 1").get(t.id);
      if (q) attemptedIds.add(t.id);
    }
  }
  const dueCompleted = attemptedIds.size;

  // ③ 已完成复测的通过率：本周到期且已有有效评分(passed 非 NULL)里通过的数量 / 有效评分数量
  let graded = 0, passed = 0;
  if (hasTable("retest_attempts")) {
    for (const t of dueTasks) {
      const q = db.prepare(
        `SELECT passed FROM retest_attempts WHERE task_id=? AND passed IS NOT NULL ORDER BY graded_at DESC LIMIT 1`
      ).get(t.id) as { passed?: unknown } | undefined;
      if (!q) continue;
      graded += 1;
      if (Number(q.passed) === 1) passed += 1;
    }
  }

  // 记录：已练 / 仍漏答 / 已验证（带记录入口）
  const records: WeeklyRecord[] = [];
  for (const p of startedSet) records.push({ point: p, display: p, kind: "practiced", entry: `daily_action_log:${p}:${range.toDay}` });
  for (const t of dueTasks) {
    if (t.state === "due" || t.state === "learning") {
      records.push({ point: t.point, display: t.display || t.point, kind: "stillMissing", entry: `retest:${t.id}` });
    } else if (t.state === "verified") {
      records.push({ point: t.point, display: t.display || t.point, kind: "verified", entry: `retest:${t.id}` });
    }
  }

  return {
    ok: true, range,
    metrics: {
      startedAfterRecommendation: hasExposure
        ? {
          ...ratio(exposureNum, exposureDen),
          basis: "分子=当天被推荐且当天勾选完成的曝光项数；分母=本周推荐曝光项数（recommendation_events，role+point+day 去重）。",
        }
        : {
          ...ratio(startedCount, recommendedTotal),
          basis: "近似口径（本周无推荐曝光数据）：分子=本周已勾选/完成的推荐考点数；分母=岗位推荐考点数（need=1）。展示过今日清单后自动升级为真实曝光分母。",
        },
      dueRetestCompleted: {
        ...ratio(dueCompleted, dueTasks.length),
        basis: "分子=本周到期且有作答的复测任务数；分母=本周到期复测任务数。",
      },
      passedAmongCompleted: {
        ...ratio(passed, graded),
        basis: "分子=本周到期且有效评分通过的复测数；分母=本周有有效评分(passed 非 NULL)的到期复测数。",
      },
    },
    records,
    note: "自然时间跨周的真实观察需在连续使用一周后复跑本函数；本结果是当前库中的真实记录汇总，不预填未来数据。",
  };
}
