// 就绪度闭环 · 就绪度公式（四档值 + 可缺席权重 + coverage）单测
//
// 锁的回归（v0.2 定稿 §D + 评审第 4 条替代式）：
//   ① score = 100 × Σ(w_b·v_b·可用_b) / Σ(w_b·可用_b)，块权重 3:2:1（jd : 面试 : 薄弱点）；
//   ② **缺席块从分母剔除**：无面试不是"0 分"，而是不参与分母——这直接决定"没数据"与"做得差"能否区分；
//   ③ 四档分值 mastered1 / learning0.5 / weak0.25 / unknown0（不是 mastered 二分，否则 jdCoverage 恒 0）；
//   ④ 全块缺席 → score 为 **null 而不是 0**（AC6 核心）；
//   ⑤ coverage = Σ(w·可用)/Σw，让"40 分"能被读懂是差还是没数据；
//   ⑥ 面试"有效场次"口径：avg=0 且五维全 0 的中断记录必须被过滤（定稿要求，实测库里存在这类行）。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-score", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const R = await import("../lib/readiness.ts");

const W = R.BLOCK_WEIGHTS;
const TOTAL_W = W.jdCoverage + W.interviewDim + W.weakCleared;
const now = Date.now();

/** 造一条缺口行（computeReadiness 只读 need/state，其余给最小合法值） */
function gap(state, need = 1, point = `p_${state}_${need}`) {
  return { id: `rg_x_${point}`, roleId: "r1", point, pointRaw: point, source: "jd", need, state, evidence: "e", priority: 0, dictMiss: false, updatedAt: now };
}
/** 造一条面试证据（valid=false 模拟 avg=0 且五维全 0 的中断场次） */
function interview({ date = "2026-10-01", dims = {}, avg = null, valid = true, id = "iv1" } = {}) {
  return { id, date, avg, dims, valid };
}
/** 只给 computeReadiness 真正会读到的两个字段（纯函数测试，不依赖 DB） */
function idxOf({ interviews = [], weakPoints = [] } = {}) {
  return { interviews, weakPoints };
}
function setCleared(n) {
  db.prepare("INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('weak_cleared_count', ?, ?)").run(String(n), now);
}
/** 出参口径：value/coverage 一律四位舍入（safeNum(v,4)）——断言必须用同一口径 */
const r4 = (v) => Math.round(v * 10000) / 10000;

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM target_roles");
  db.exec("DELETE FROM readiness_gaps");
  resetMemoryState(memory);
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 一、全缺席：null 而不是 0（AC6）
// ============================================================

test("就绪度：三块全缺席 → score 为 null 而不是 0（AC6：区分『没数据』与『零分』）", () => {
  const r = R.computeReadiness([], idxOf());
  assert.equal(r.score, null, "没有任何可用块时必须是 null——返回 0 会让用户以为『我考了 0 分』");
  assert.notEqual(r.score, 0, "不得退化成 0");
  assert.equal(r.coverage, 0, "coverage=0 表示分数零数据支撑");
  assert.equal(r.parts.jdCoverage.value, null);
  assert.equal(r.parts.interviewDim.value, null);
  assert.equal(r.parts.weakCleared.value, null);
  for (const k of ["jdCoverage", "interviewDim", "weakCleared"]) {
    assert.equal(r.parts[k].available, false, `${k} 必须标 available:false`);
    assert.equal(r.parts[k].contribution, 0, `${k} 不得凭空贡献分数`);
  }
});

test("就绪度：无面试 → interviewDim.value 为 null（不是 0），且从分母剔除不拉低总分", () => {
  setCleared(1);
  // 同样的 jdCoverage/weakCleared，只切"有没有面试"
  const gaps = [gap("mastered"), gap("learning"), gap("weak"), gap("unknown")]; // (1+0.5+0.25+0)/4 = 0.4375
  const noIv = R.computeReadiness(gaps, idxOf({ weakPoints: [{ topic: "x" }] }));
  const withIv = R.computeReadiness(gaps, idxOf({ weakPoints: [{ topic: "x" }], interviews: [interview({ dims: { tech: 80, expr: 60, depth: 40, edge: 20, reflect: 100 } })] }));

  assert.equal(noIv.parts.interviewDim.value, null, "无面试必须是 null");
  assert.notEqual(noIv.parts.interviewDim.value, 0, "不得写成 0（那会把『没数据』算成『面试 0 分』）");
  assert.equal(noIv.parts.interviewDim.available, false);
  assert.equal(noIv.coverage, r4((W.jdCoverage + W.weakCleared) / TOTAL_W), "缺席块必须从 coverage 分母里剔除");
  assert.ok(withIv.score > noIv.score, "有面试数据（60 分）必须让总分上升，证明缺席不是按 0 加权");
  assert.equal(noIv.coverage < withIv.coverage, true, "有数据的块越多 coverage 越高");
});

test("就绪度：中断面试（avg=0 且五维全 0，valid=false）必须按『无数据』处理，不得计入分母", () => {
  setCleared(1);
  const gaps = [gap("mastered"), gap("learning")]; // (1+0.5)/2 = 0.75
  const broken = R.computeReadiness(gaps, idxOf({
    weakPoints: [{ topic: "x" }],
    interviews: [interview({ avg: 0, dims: {}, valid: false })], // 实测 iv_msycf4wo 这类中断场次
  }));
  assert.equal(broken.parts.interviewDim.value, null, "中断场次不是『面试 0 分』，必须判为无数据");
  assert.equal(broken.parts.interviewDim.available, false);
  assert.equal(broken.coverage, r4((W.jdCoverage + W.weakCleared) / TOTAL_W), "中断场次不得进入分母");
});

// ============================================================
// 二、正常算例：精确值
// ============================================================

test("就绪度：三块齐全的精确算例 = 54.4（块权重 3:2:1 与四档分值同时锁死）", () => {
  setCleared(3);
  // jd: 1 + 0.5 + 0.25 + 0 = 1.75，/4 = 0.4375
  const gaps = [gap("mastered"), gap("learning"), gap("weak"), gap("unknown")];
  // 面试：五维均值 60 → 0.6
  const iv = interview({ dims: { tech: 80, expr: 60, depth: 40, edge: 20, reflect: 100 } });
  // 薄弱点：cleared=3 /（3+1）= 0.75
  const r = R.computeReadiness(gaps, idxOf({ weakPoints: [{ topic: "x" }], interviews: [iv] }));

  assert.equal(r.parts.jdCoverage.value, 0.4375, "四档值加权：(1+0.5+0.25+0)/4");
  assert.equal(r.parts.interviewDim.value, 0.6, "五维均值 60/100");
  assert.equal(r.parts.weakCleared.value, 0.75, "3/(3+1)");
  assert.equal(r.coverage, 1, "三块全可用");
  // 100 × (3×0.4375 + 2×0.6 + 1×0.75) / 6 = 100 × 3.2625 / 6 = 54.375 → 54.4
  assert.equal(r.score, 54.4, "总分必须与公式逐位一致（权重被调换会立刻偏离）");
});

test("就绪度：parts 分子分母齐全，且 contribution 之和 = score（前端不得自行编数，AC6）", () => {
  setCleared(3);
  const gaps = [gap("mastered"), gap("learning"), gap("weak"), gap("unknown")];
  const iv = interview({ dims: { tech: 80, expr: 60, depth: 40, edge: 20, reflect: 100 } });
  const r = R.computeReadiness(gaps, idxOf({ weakPoints: [{ topic: "x" }], interviews: [iv] }));

  assert.equal(r.parts.jdCoverage.numerator, 1.75, "分子 = Σ 四档值");
  assert.equal(r.parts.jdCoverage.denominator, 4, "分母 = need=1 的考点数");
  assert.equal(r.parts.interviewDim.numerator, 60, "分子 = 五维均值");
  assert.equal(r.parts.interviewDim.denominator, 100, "分母 = 100");
  assert.equal(r.parts.weakCleared.numerator, 3);
  assert.equal(r.parts.weakCleared.denominator, 4);

  const sum = r.parts.jdCoverage.contribution + r.parts.interviewDim.contribution + r.parts.weakCleared.contribution;
  assert.ok(Math.abs(sum - r.score) < 0.15, `三项贡献之和(${sum})必须约等于总分(${r.score})——否则进度条拆解与总分对不上`);
  assert.equal(r.parts.jdCoverage.weight, W.jdCoverage, "权重随出参回传，前端展示『怎么算的』");
  assert.equal(r.formula, R.READINESS_FORMULA);
});

test("就绪度：need=0 的考点不计入 jdCoverage 分母（非岗位要求不得拉低掌握度）", () => {
  const onlyRequired = R.computeReadiness([gap("mastered", 1), gap("unknown", 0)], idxOf());
  assert.equal(onlyRequired.parts.jdCoverage.denominator, 1, "need=0 不进分母");
  assert.equal(onlyRequired.parts.jdCoverage.value, 1, "要求考点全掌握 → 100%");
  const noneRequired = R.computeReadiness([gap("unknown", 0), gap("weak", 0)], idxOf());
  assert.equal(noneRequired.parts.jdCoverage.value, null, "一个要求考点都没有 → null（不是 0）");
});

test("就绪度：sample 与 parts 口径一致（前端展示 n/m 不自行算）", () => {
  const gaps = [gap("mastered"), gap("weak"), gap("unknown")];
  const r = R.computeReadiness(gaps, idxOf());
  assert.equal(r.sample.required, 3);
  assert.equal(r.sample.masteredRequired, 1);
  assert.equal(r.sample.weakRequired, 1);
  assert.equal(r.sample.required, r.parts.jdCoverage.denominator);
  assert.equal(r.sample.interviewDate, null, "无面试 → 日期 null");
});

test("就绪度：weakCleared 分子分母来自 settings.weak_cleared_count 与未清薄弱点数", () => {
  setCleared(4);
  const r = R.computeReadiness([], idxOf({ weakPoints: [{ topic: "a" }, { topic: "b" }] }));
  assert.equal(r.parts.weakCleared.value, r4(4 / 6));
  assert.equal(r.sample.clearedWeak, 4);
  assert.equal(r.sample.openWeak, 2);
  // 从未清过任何薄弱点、但也没有未清薄弱点 → 无数据（null），不是 0
  setCleared(0);
  assert.equal(R.computeReadiness([], idxOf()).parts.weakCleared.value, null, "0/0 视为无数据");
});

// ============================================================
// 三、"最近一场有效面试"的口径（定稿要求过滤中断场次）
// ============================================================

test("latestInterviewDimAvg：跳过中断场次取最近**有效**场（乱序写入也要按日期取对）", () => {
  const older = interview({ id: "iv_ok", date: "2026-09-01", avg: 60, dims: { tech: 60 }, valid: true });
  const newestBroken = interview({ id: "iv_msycf4wo", date: "2026-10-10", avg: 0, dims: {}, valid: false });
  // 索引里按 date 倒序（loadEvidenceIndex 负责排序）——最近的是中断场次，必须被跳过
  const r = R.latestInterviewDimAvg([newestBroken, older]);
  assert.ok(r, "必须回退到有效场次而不是返回 null");
  assert.equal(r.date, "2026-09-01", "取的是最近**有效**场，不是最近场");
  assert.equal(r.avg, 60);
});

test("latestInterviewDimAvg：全部是中断场次 / 空数组 → null（不抛）", () => {
  assert.equal(R.latestInterviewDimAvg([]), null);
  assert.equal(R.latestInterviewDimAvg([interview({ valid: false, avg: 0 })]), null);
});

test("loadEvidenceIndex：面试按日期倒序，且中断场次标 valid=false（定稿口径的落地点）", async () => {
  // 故意先写旧、后写新：镜像顺序 = 写入顺序，索引必须自行按日期倒序
  memory.saveInterviewHistory({ date: "2026-09-01", position: "前端", dims: { tech: 60, expr: 60, depth: 60, edge: 60, reflect: 60 }, avg: 60, report: "" });
  memory.saveInterviewHistory({ date: "2026-10-10", position: "前端", dims: { tech: 0, expr: 0, depth: 0, edge: 0, reflect: 0 }, avg: 0, report: "" });
  const idx = R.loadEvidenceIndex();
  assert.equal(idx.interviews.length, 2, "两条都要在索引里");
  assert.equal(idx.interviews[0].date, "2026-10-10", "必须按日期倒序（最近在前）");
  assert.equal(idx.interviews[0].valid, false, "avg=0 且五维全 0 → 中断场次，valid=false");
  assert.equal(idx.interviews[1].valid, true, "正常场次 valid=true");
  const r = R.latestInterviewDimAvg(idx.interviews);
  assert.equal(r.date, "2026-09-01", "就绪度取的是最近有效场");
});

test("就绪度（集成）：库里只有中断场次时 interviewDim 为 null，且不得把 score 算成 0", async () => {
  memory.saveInterviewHistory({ date: "2026-10-10", position: "前端", dims: {}, avg: 0, report: "" });
  const idx = R.loadEvidenceIndex();
  const r = R.computeReadiness([gap("mastered")], idx);
  assert.equal(r.parts.interviewDim.value, null);
  assert.equal(r.coverage, r4(W.jdCoverage / TOTAL_W), "只有 jd 块可用");
  assert.ok(r.score > 0 && r.score !== null, "有 jd 数据时 score 不得为 null/0");
  assert.equal(r.score, 100, "唯一可用块是满分 → 100");
});
