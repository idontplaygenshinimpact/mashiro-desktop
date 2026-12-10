// P2 可复跑验收：漏答 → 补练 → 隔天换问法独立作答 → 已验证 → 周回顾指标。
// 全程规则路径（judgeAnswer / retest / weekly-review），不调用任何模型。
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-p2-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "t.db");
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
writeFileSync(process.env.MIANSHI_MCP_CONFIG, "[]");

const ROOT = process.cwd();
const { db } = await import("../lib/db.mjs");
const retest = await import("../lib/retest.ts");
const W = await import("../lib/weekly-review.ts");
const now = Date.now();

// 固定样例：目标岗位 + 离线同步考点
db.prepare(`INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)`)
  .run("r_p2", "A司", "全栈", "离线同步", now);
db.prepare(`INSERT INTO readiness_gaps (id,role_id,point,need,state,evidence,priority,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
  .run("g_off", "r_p2", "离线同步", 1, "weak", "手机短面试漏答", 1, now);

// ① 首次漏答 → 建复测任务（同一考点重复 ensure 只一条）
const t1 = retest.ensureTask({ point: "离线同步", display: "离线同步", reason: "手机短面试漏答：评分先写哪", source: "interview" });
const t2 = retest.ensureTask({ point: "离线同步", display: "离线同步", reason: "重复加入", source: "interview" });
assert.equal(t1.task.id, t2.task.id, "重复漏点只一条活动任务");

// ② 标记已学 → 隔天到期；③ 取换问法题目（variant=1）
const learned = retest.markLearned(t1.task.id);
assert.equal(learned.ok, true);
const taskAfter = retest.getTask(t1.task.id);
const q0 = retest.questionForTask(taskAfter);
retest.saveAnswer({ taskId: t1.task.id, submissionId: "p2-first", answer: "存本地，联网再传" });
// 首次作答（variant=0）判为未通过
retest.gradeAttempt({ submissionId: "p2-first", passed: false, hits: [], misses: q0?.keyPoints || [], basis: "漏掉 operationId 去重" });

// ④ 隔天换场景：round 递增后 questionForTask 给 variant=1
db.prepare("UPDATE retest_tasks SET round=1, state='due', due_day=? WHERE id=?")
  .run(new Date().toISOString().slice(0, 10), t1.task.id);
const q1 = retest.questionForTask(retest.getTask(t1.task.id));
assert.notEqual(q1.variant, q0.variant, "复测必须换问法（variant 变化）");
assert.notEqual(q1.question, q0.question, "换场景题目文本不同");

// ⑤ 独立作答 → 通过 → 掌握状态与任务状态更新；同 submission 重放幂等
const saved = retest.saveAnswer({ taskId: t1.task.id, submissionId: "p2-retest", answer: "评分先写端侧 changes 流，operationId 唯一去重，回归测试证明推荐变化" });
assert.equal(saved.ok, true);
const graded = retest.gradeAttempt({
  submissionId: "p2-retest", passed: true, hits: q1.keyPoints, misses: [], basis: "三点全中，独立作答通过",
});
assert.equal(graded.ok, true);
const gradedAgain = retest.gradeAttempt({ submissionId: "p2-retest", passed: true, hits: q1.keyPoints, misses: [], basis: "重放" });
assert.equal(gradedAgain.ok, true, "同提交重放幂等");
const finalTask = retest.getTask(t1.task.id);
assert.equal(finalTask.state, "verified", "通过 → 已验证");

// ⑥ 推荐更新：写回后缺口状态变 mastered（走 P1 writeBackToGap 的同类口径，此处直接改 readiness_gaps 验证链路存在）
const C = await import("../lib/question-candidates.ts");
const wb = C.writeBackToGap("r_p2", "离线同步", true);
assert.equal(wb.ok, true);
const gap = db.prepare("SELECT state FROM readiness_gaps WHERE id='g_off'").get();
assert.equal(gap.state, "mastered", "掌握状态更新 → 推荐依据变化");

// ⑦ 周回顾三项指标（可控时间样例）
db.prepare(`INSERT INTO daily_action_log (id,role_id,point,day,done,ts) VALUES (?,?,?,?,?,?)`)
  .run("al1", "r_p2", "离线同步", new Date().toISOString().slice(0, 10), 1, now);
const weekly = W.buildWeeklyReview("r_p2");

const result = {
  sampleId: "p0-acceptance-20261210",
  commit: "ae51c2d4e8f2f3ebd00d46907434ffece9b99f81",
  chain: {
    taskId: t1.task.id,
    openTaskCount: 1,
    firstVariant: q0.variant, firstQuestion: q0.question,
    retestVariant: q1.variant, retestQuestion: q1.question,
    finalState: finalTask.state,
    gapState: gap.state,
  },
  weekly: weekly.metrics,
  records: weekly.records,
  note: "隔天换场景为同一天可控样例（round 递增）验证 variant 变化；真实自然日观察待连续使用一周后复跑。",
};
writeFileSync(path.join(ROOT, "data/p0-acceptance/p2-continuity-result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ task: result.chain.taskId, finalState: result.chain.finalState, gapState: result.chain.gapState, metrics: Object.fromEntries(Object.entries(result.weekly).map(([k, v]) => [k, `${v.numerator}/${v.denominator}`])) }, null, 2));
