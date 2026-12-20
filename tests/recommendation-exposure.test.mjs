// 推荐曝光埋点回归：recommendation_events（v15）+ 周回顾指标①真实曝光分母。
// 不调模型：全部本地 SQLite 规则统计。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dbDir = setupTempDb("rec-exposure", { isolateDataDir: true });
const { db } = await import("../lib/db.ts");
const { runMigrations } = await import("../lib/db.ts");
runMigrations();
const REC = await import("../lib/recommendation-log.ts");
const W = await import("../lib/weekly-review.ts");

function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

beforeEach(async () => {
  await clearAllTables();
  for (const t of ["recommendation_events", "daily_action_log", "readiness_gaps", "target_roles"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  db.prepare("INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)")
    .run("r1", "A", "全栈", "JD", Date.now());
});
after(() => { cleanupTempDb(dbDir); });

test("v15：recommendation_events 表存在，同 role+point+day 幂等（重复展示只记一次）", () => {
  const items = [{ point: "防抖", state: "unknown", minutes: 20 }, { point: "事件循环", state: "weak", minutes: 8 }];
  const first = REC.recordRecommendations("r1", items);
  assert.equal(first.ok, true);
  assert.equal(first.recorded, 2, "首次写入两条曝光");
  const again = REC.recordRecommendations("r1", items);
  assert.equal(again.recorded, 0, "同天重复展示不重复记");
  assert.equal(REC.listRecommendations("r1").length, 2);
  const rows = db.prepare("SELECT point, rank, state, minutes FROM recommendation_events WHERE role_id=? ORDER BY rank").all("r1");
  assert.deepEqual(rows.map((r) => r.point), ["防抖", "事件循环"], "按展示顺序记录 rank");
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[1].rank, 2);
});

test("跨天曝光：不同 day 各自记一次（分母按天累计）", () => {
  const now = Date.now();
  const yesterday = now - 86400000;
  REC.recordRecommendations("r1", [{ point: "防抖", state: "unknown", minutes: 20 }], yesterday);
  REC.recordRecommendations("r1", [{ point: "防抖", state: "unknown", minutes: 20 }], now);
  const rows = db.prepare("SELECT day FROM recommendation_events WHERE role_id=?").all("r1");
  assert.equal(rows.length, 2, "昨天与今天各一条");
  assert.notEqual(rows[0].day, rows[1].day);
});

test("周回顾指标①：有曝光事件时用真实曝光分母（被推荐且当天完成 / 推荐曝光）", () => {
  const today = localDay(Date.now());
  // 当天推荐 3 项，用户勾选完成 1 项
  db.prepare("INSERT INTO recommendation_events (id,role_id,point,day,rank,state,minutes,recommended_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("e1", "r1", "防抖", today, 1, "unknown", 20, Date.now());
  db.prepare("INSERT INTO recommendation_events (id,role_id,point,day,rank,state,minutes,recommended_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("e2", "r1", "事件循环", today, 2, "weak", 8, Date.now());
  db.prepare("INSERT INTO recommendation_events (id,role_id,point,day,rank,state,minutes,recommended_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("e3", "r1", "缓存", today, 3, "learning", 10, Date.now());
  db.prepare("INSERT INTO daily_action_log (id,role_id,point,day,done,ts) VALUES (?,?,?,?,?,?)")
    .run("a1", "r1", "防抖", today, 1, Date.now());

  const r = W.buildWeeklyReview("r1");
  const m = r.metrics.startedAfterRecommendation;
  assert.equal(m.numerator, 1, "当天被推荐且当天完成 = 1");
  assert.equal(m.denominator, 3, "分母 = 本周曝光项（3 条）");
  assert.match(m.basis, /曝光/, "口径说明必须标明来自曝光埋点");
  assert.doesNotMatch(m.basis, /近似/, "有曝光数据时不再走近似口径");
});

test("周回顾指标①：无曝光数据时退回近似口径并明确标注", () => {
  db.prepare("INSERT INTO readiness_gaps (id,role_id,point,need,state,updated_at) VALUES (?,?,?,?,?,?)")
    .run("g1", "r1", "防抖", 1, "unknown", Date.now());
  db.prepare("INSERT INTO readiness_gaps (id,role_id,point,need,state,updated_at) VALUES (?,?,?,?,?,?)")
    .run("g2", "r1", "缓存", 1, "unknown", Date.now());
  db.prepare("INSERT INTO daily_action_log (id,role_id,point,day,done,ts) VALUES (?,?,?,?,?,?)")
    .run("a1", "r1", "防抖", localDay(Date.now()), 1, Date.now());

  const m = W.buildWeeklyReview("r1").metrics.startedAfterRecommendation;
  assert.equal(m.numerator, 1);
  assert.equal(m.denominator, 2, "退回岗位推荐考点集合近似分母");
  assert.match(m.basis, /近似/, "必须如实标注口径");
});

test("记录函数容错：空参数跳过、无表时返回 ok=false 不抛", () => {
  assert.equal(REC.recordRecommendations("", [{ point: "x" }]).skipped, true);
  assert.equal(REC.recordRecommendations("r1", []).skipped, true);
  db.exec("DROP TABLE recommendation_events");
  const r = REC.recordRecommendations("r1", [{ point: "防抖" }]);
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.equal(REC.listRecommendations("r1").length, 0);
  // 临时库：表已 drop；本用例为文件内最后一个，不再恢复
});
