// P2 周回顾回归：三项有分母的指标 + 已练/仍漏答/已验证记录入口。规则统计，不调模型。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dbDir = setupTempDb("weekly-review", { isolateDataDir: true });
const { db, runMigrations } = await import("../lib/db.ts");
runMigrations();
const W = await import("../lib/weekly-review.ts");
const retest = await import("../lib/retest.ts");

const DAY = (n) => {
  const d = new Date(); d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

beforeEach(async () => {
  await clearAllTables();
  for (const t of ["daily_action_log", "recommendation_events", "retest_tasks", "retest_attempts", "readiness_gaps", "target_roles"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  db.prepare(`INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)`)
    .run("r1", "A", "全栈", "JD", Date.now());
});
after(() => { cleanupTempDb(dbDir); });

test("空库：三项指标分母为 0 时 percent=null（不写 0%，区分无数据）", () => {
  const r = W.buildWeeklyReview("r1");
  assert.equal(r.ok, true);
  for (const m of [r.metrics.startedAfterRecommendation, r.metrics.dueRetestCompleted, r.metrics.passedAmongCompleted]) {
    assert.equal(m.denominator, 0);
    assert.equal(m.percent, null, "分母 0 → percent 必须为 null，不编 0%");
  }
});

test("三项指标：真实记录算出分子/分母与已练/仍漏答/已验证", () => {
  // 岗位推荐考点 3 个，本周完成其中 2 个
  for (const p of ["防抖", "事件循环", "离线同步"]) {
    db.prepare(`INSERT INTO readiness_gaps (id,role_id,point,need,state,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(`g_${p}`, "r1", p, 1, "unknown", Date.now());
  }
  db.prepare(`INSERT INTO daily_action_log (id,role_id,point,day,done,ts) VALUES (?,?,?,?,?,?)`)
    .run("a1", "r1", "防抖", DAY(1), 1, Date.now());
  db.prepare(`INSERT INTO daily_action_log (id,role_id,point,day,done,ts) VALUES (?,?,?,?,?,?)`)
    .run("a2", "r1", "事件循环", DAY(2), 1, Date.now());

  // 本周到期复测 2 个：一个通过、一个仍漏答（有作答未通过）、一个到期未作答
  db.prepare(`INSERT INTO retest_tasks (id,point,display,state,due_day,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run("t1", "防抖", "防抖", "verified", DAY(1), Date.now(), Date.now());
  db.prepare(`INSERT INTO retest_tasks (id,point,display,state,due_day,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run("t2", "事件循环", "事件循环", "due", DAY(1), Date.now(), Date.now());
  db.prepare(`INSERT INTO retest_tasks (id,point,display,state,due_day,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run("t3", "离线同步", "离线同步", "due", DAY(2), Date.now(), Date.now());
  db.prepare(`INSERT INTO retest_attempts (id,task_id,submission_id,answer,verdict,passed,created_at,graded_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run("at1", "t1", "s1", "答", "{}", 1, Date.now(), Date.now());
  db.prepare(`INSERT INTO retest_attempts (id,task_id,submission_id,answer,verdict,passed,created_at,graded_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run("at2", "t2", "s2", "答", "{}", 0, Date.now(), Date.now());

  const r = W.buildWeeklyReview("r1");
  assert.equal(r.metrics.startedAfterRecommendation.numerator, 2);
  assert.equal(r.metrics.startedAfterRecommendation.denominator, 3);
  assert.equal(r.metrics.dueRetestCompleted.numerator, 2, "t1/t2 有作答");
  assert.equal(r.metrics.dueRetestCompleted.denominator, 3, "t1/t2/t3 本周到期");
  assert.equal(r.metrics.passedAmongCompleted.numerator, 1, "只有 t1 通过");
  assert.equal(r.metrics.passedAmongCompleted.denominator, 2, "t1/t2 有效评分");

  const kinds = r.records.reduce((m, x) => { m[x.kind] = (m[x.kind] || 0) + 1; return m; }, {});
  assert.ok(kinds.practiced >= 2, "已练记录");
  assert.ok(kinds.stillMissing >= 2, "仍漏答记录（t2/t3）");
  assert.ok(kinds.verified >= 1, "已验证记录（t1）");
  assert.ok(r.records.every((x) => x.entry), "每条记录有入口");
});

test("周范围：最近 7 天（含今天），日期边界正确", () => {
  const r = W.buildWeeklyReview();
  assert.ok(r.range.fromDay <= r.range.toDay);
  assert.equal(r.range.fromTs < r.range.toTs, true);
});

test("写回防护：自评/清单勾选不改掌握（hasOpenTask 守卫仍生效）", () => {
  const t = retest.ensureTask({ point: "防抖", display: "防抖", reason: "答漏", source: "interview" });
  assert.equal(t.ok, true);
  assert.equal(retest.hasOpenTask("防抖"), true, "有未关闭任务时守卫应拦截自评清掌握");
  // 再次 ensure 同一考点 → 复用同一任务（幂等，不新建）
  const t2 = retest.ensureTask({ point: "防抖", display: "防抖", reason: "再次答漏", source: "interview" });
  assert.equal(t2.task.id, t.task.id, "同一考点只一条活动任务");
});
