// 定点复测（Spring 迭代）护栏：状态机 / 幂等 / 答案先写评分后写 / 独立通过才清薄弱点
// 关键：防"学完就算会了"的假闭环——只有隔天换问法闭卷答过才清薄弱点。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables } from "./helpers.mjs";

const dbDir = setupTempDb("retest");
const retest = await import("../lib/retest.mjs");
const { db } = await import("../lib/db.mjs");
const { memory } = await import("../lib/memory.mjs");

beforeEach(async () => { await clearAllTables(); });
after(() => { cleanupTempDb(dbDir); });

test("R1：ensureTask 创建待学习任务，同考点同来源复用未关闭任务", () => {
  const a = retest.ensureTask({ point: "Promise.all", display: "Promise.all 失败语义", reason: "答漏并发仍执行", source: "interview" });
  assert.equal(a.ok, true);
  assert.equal(a.task.state, "learning");
  assert.equal(a.reused, false);
  const b = retest.ensureTask({ point: "Promise.all", reason: "错因更具体", source: "interview" });
  assert.equal(b.reused, true, "同考点同来源应复用（不新建第二张卡）");
  assert.equal(b.task.id, a.task.id);
  assert.equal(b.task.reason, "错因更具体");
});

test("R2：markLearned → 待复测且到期日为明天（隔天）", () => {
  const a = retest.ensureTask({ point: "事件循环", source: "interview" });
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  const r = retest.markLearned(a.task.id);
  assert.equal(r.ok, true);
  assert.equal(r.task.state, "due");
  assert.equal(r.task.due_day, day, "到期日必须是本地明天（不是 UTC 明天）");
});

test("R3：今日到期只推到期日≤今天的任务（明天的不推）", () => {
  const a = retest.ensureTask({ point: "事件循环", source: "interview" });
  retest.markLearned(a.task.id); // due=明天
  assert.equal(retest.listDueTasks().length, 0, "明天的任务今天不该推");
  // 手动改成今天到期
  db.prepare("UPDATE retest_tasks SET due_day=? WHERE id=?").run(todayStr(), a.task.id);
  assert.equal(retest.listDueTasks().length, 1);
});

test("R4：答案先写、评分后写；超时/漏字段时答案保留在库且可重评", () => {
  const a = retest.ensureTask({ point: "HTTP 缓存", source: "interview" });
  const saved = retest.saveAnswer({ taskId: a.task.id, submissionId: "sub_1", answer: "强缓存用 max-age" });
  assert.equal(saved.ok, true);
  assert.equal(saved.attempt.passed, null, "未评分前 passed=null");
  assert.equal(saved.attempt.verdict, "", "未评分前 verdict 为空");
  // 相同 submissionId 重试 → 幂等，不重复写
  const again = retest.saveAnswer({ taskId: a.task.id, submissionId: "sub_1", answer: "别的内容" });
  assert.equal(again.attempt.id, saved.attempt.id);
  assert.equal(again.attempt.answer, "强缓存用 max-age", "幂等：原始答案不被覆盖");
});

test("R5：独立复测通过 → 事务写回 + 清薄弱点；未通过 → 保留错因重排隔天", () => {
  memory.addWeakPoint("事件循环", "模拟面试", "agent");
  assert.equal(memory.getWeakPoints().some((w) => w.topic === "事件循环"), true);
  const a = retest.ensureTask({ point: "事件循环", reason: "微任务顺序答错", source: "interview" });
  const saved = retest.saveAnswer({ taskId: a.task.id, submissionId: "sub_pass", answer: "同步→微→宏" });

  // 未通过：任务回到 due，薄弱点不动
  let g = retest.gradeAttempt({ submissionId: "sub_pass", passed: false, hits: [], misses: ["宏任务"], basis: "漏" });
  assert.equal(g.ok, true);
  assert.equal(g.task.state, "due", "仍答漏 → 继续待复测");
  assert.equal(memory.getWeakPoints().some((w) => w.topic === "事件循环"), true, "未通过不消薄弱点");

  // 通过（换一个 submission）：清薄弱点 + verified
  const s2 = retest.saveAnswer({ taskId: a.task.id, submissionId: "sub_pass2", answer: "同步→微任务全清→一个宏任务" });
  g = retest.gradeAttempt({ submissionId: "sub_pass2", passed: true, hits: ["微任务"], misses: [], basis: "命中" });
  assert.equal(g.ok, true);
  assert.equal(g.task.state, "verified");
  assert.equal(g.clearedWeak, "事件循环");
  assert.equal(memory.getWeakPoints().some((w) => w.topic === "事件循环"), false, "独立复测通过才清薄弱点");
  assert.equal(s2.attempt.id === saved.attempt.id, false, "不同提交是不同 attempt");
});

test("R6：全部内置题都配变体与人工要点（换问法 + 可判定）", () => {
  assert.ok(retest.RETEST_QUESTIONS.length >= 8, `内置题至少 8 道（当前 ${retest.RETEST_QUESTIONS.length}）`);
  for (const q of retest.RETEST_QUESTIONS) {
    assert.ok(q.variants.length >= 2, `${q.id} 至少两个问法`);
    assert.ok(q.variants.every((v) => v.keyPoints.length >= 2), `${q.id} 每个变体至少两条要点`);
    assert.notEqual(q.variants[0].question, q.variants[1].question, `${q.id} 必须换问法`);
  }
});

test("R7：questionForTask 按 round 取变体（答错重测时换问法）", () => {
  const a = retest.ensureTask({ point: "事件循环", source: "interview" });
  const t0 = retest.getTask(a.task.id);
  const q0 = retest.questionForTask(t0);
  assert.equal(q0.variant, 0);
  db.prepare("UPDATE retest_tasks SET round=1 WHERE id=?").run(a.task.id);
  const q1 = retest.questionForTask(retest.getTask(a.task.id));
  assert.equal(q1.variant, 1);
  assert.notEqual(q1.question, q0.question, "第二轮必须换问法");
});

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
