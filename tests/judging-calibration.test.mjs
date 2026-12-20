// 判分校准回归：基础校准集（25 条）+ 难例校准集（40 条，对抗/边界形态）。
// 逐条跑 judgeAnswer，核对状态与通过语义；结果写入 data/p0-acceptance/judging-calibration-result.json
// （误判逐条列出，不隐藏——难例集允许有记录的残留偏差，由阈值门槛兜住）。规则路径，不调模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { judgeAnswer, isQuestionEcho, isCriteriaEcho, isExplicitRefusal } from "../lib/scoring-rubric.ts";

const BASE_PATH = "data/calibration/judging-calibration.json";
const HARD_PATH = "data/calibration/judging-hard.json";
const RESULT_PATH = "data/p0-acceptance/judging-calibration-result.json";
const VALID = new Set(["pass", "partial", "fail", "review"]);

function load(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function runSet(path) {
  const cal = load(path);
  const results = cal.samples.map((s) => {
    const r = judgeAnswer(s.answer, s.points);
    return {
      id: s.id, group: s.group, category: s.category, difficulty: s.difficulty || "",
      expected: s.expected, actual: r.state,
      expectedPassed: s.expected === "pass",
      passed: r.passed,
      stateMatch: r.state === s.expected,
      passedMatch: (s.expected === "pass") === (r.passed === true),
      basis: r.basis,
    };
  });
  const total = results.length;
  const stateCorrect = results.filter((x) => x.stateMatch).length;
  const passCorrect = results.filter((x) => x.passedMatch).length;
  const mismatches = results.filter((x) => !x.stateMatch);
  const byCategory = {};
  for (const r of results) {
    const c = byCategory[r.category] || (byCategory[r.category] = { total: 0, correct: 0 });
    c.total += 1;
    if (r.stateMatch) c.correct += 1;
  }
  return {
    total,
    stateAccuracy: total ? Math.round((stateCorrect / total) * 1000) / 10 : null,
    passAgreement: total ? Math.round((passCorrect / total) * 1000) / 10 : null,
    stateCorrect, passCorrect, byCategory, mismatches, results,
  };
}

test("校准集结构：基础 >=25 条、难例 >=40 条，字段完整且 id 唯一", () => {
  for (const [path, min] of [[BASE_PATH, 25], [HARD_PATH, 40]]) {
    const cal = load(path);
    assert.ok(Array.isArray(cal.samples) && cal.samples.length >= min, `${path} 样本数应 >=${min}，实得 ${cal.samples?.length}`);
    const ids = new Set();
    for (const s of cal.samples) {
      assert.ok(s.id && !ids.has(s.id), `${path}：样本 id 唯一且非空（${s.id}）`);
      ids.add(s.id);
      assert.ok(Array.isArray(s.points) && s.points.length > 0, `${path}#${s.id} points 非空`);
      assert.ok(typeof s.answer === "string" && s.answer.length > 0, `${path}#${s.id} answer 非空`);
      assert.ok(VALID.has(s.expected), `${path}#${s.id} expected 合法：${s.expected}`);
      assert.ok(s.category, `${path}#${s.id} 需要 category`);
    }
  }
});

test("分类覆盖：基础集两类路径 × 六类答案；难例集含复述题干/堆砌/答反/英文/拒绝等", () => {
  const base = load(BASE_PATH);
  const groups = new Set(base.samples.map((s) => s.group));
  assert.ok(groups.has("audited") && groups.has("generic"), "基础集应覆盖人工判据与通用规则两条路径");
  const baseCats = new Set(base.samples.map((s) => s.category));
  for (const c of ["完整答案", "等价改述", "漏答", "答反", "关键词堆砌", "证据不足"]) {
    assert.ok(baseCats.has(c), `基础集应覆盖类别：${c}`);
  }
  const hard = load(HARD_PATH);
  const hardCats = new Set(hard.samples.map((s) => s.category));
  for (const c of ["复述题干", "关键词堆砌", "答反", "完整答案"]) {
    assert.ok(hardCats.has(c), `难例集应覆盖类别：${c}`);
  }
  const diffs = new Set(hard.samples.map((s) => s.difficulty));
  for (const d of ["adversarial", "english", "refusal", "synonym"]) {
    assert.ok(diffs.has(d), `难例集应覆盖难度维度：${d}`);
  }
});

test("基础集核心口径：完整/等价通过、答反失败、堆砌不得通过、无状态漂移", () => {
  const out = runSet(BASE_PATH);
  for (const r of out.results) {
    if (r.category === "完整答案" || r.category === "等价改述") {
      assert.equal(r.passed, true, `${r.id}（${r.category}）应判通过，实得 ${r.actual}：${r.basis}`);
    }
    if (r.category === "答反") {
      assert.equal(r.actual, "fail", `${r.id}（答反）应判 fail，实得 ${r.actual}：${r.basis}`);
      assert.equal(r.passed, false);
    }
    if (r.category === "关键词堆砌") {
      assert.notEqual(r.passed, true, `${r.id}（关键词堆砌）不得判通过，实得 ${r.actual}`);
    }
  }
});

test("难例集核心口径：正确答法不得被误杀；堆砌不得通过；复述题干与证据不足不得判通过", () => {
  const out = runSet(HARD_PATH);
  for (const r of out.results) {
    if (r.category === "完整答案" || r.category === "等价改述") {
      assert.equal(r.passed, true, `${r.id}（${r.category}）正确答法被误杀：${r.actual}：${r.basis}`);
    }
    if (r.category === "关键词堆砌") {
      assert.notEqual(r.passed, true, `${r.id}（堆砌）不得判通过，实得 ${r.actual}`);
    }
    if (r.category === "复述题干") {
      assert.equal(r.actual, "fail", `${r.id}（复述题干）应判 fail，实得 ${r.actual}：${r.basis}`);
    }
    if (r.category === "证据不足") {
      assert.notEqual(r.passed, true, `${r.id}（证据不足）不得判通过，实得 ${r.actual}`);
    }
  }
});

test("判定辅助函数：题干复述/判据复述/明确弃答", () => {
  assert.equal(isQuestionEcho("请说明提前 reject 和其余任务继续执行？"), true);
  assert.equal(isQuestionEcho("题目问的是提前 reject、其余任务继续执行和 Promise.allSettled 这三点。"), true);
  assert.equal(isQuestionEcho("先失败就整体失败，其他请求还在跑，原因是 Promise.all 不等全部完成。"), false);
  assert.equal(isCriteriaEcho("提前 reject，其余任务继续执行，Promise.allSettled，就是这样。", ["提前 reject", "其余任务继续执行", "Promise.allSettled"]), true);
  assert.equal(isCriteriaEcho("闭包和原型链都会执行", ["闭包", "原型链"]), true);
  assert.equal(isCriteriaEcho("闭包靠词法作用域实现", ["闭包", "词法作用域"]), false, "有说明关系的不算复述");
  assert.equal(isExplicitRefusal("不知道，下一个问题吧。"), true);
  assert.equal(isExplicitRefusal("这块我记得不太清楚，大概和浏览器渲染有关。"), false, "含糊但有尝试的不直接判 fail");
});

test("校准统计：写结果文件；基础集一致率 >=95%，难例集状态一致率 >=80% 且通过语义一致率 >=85%", () => {
  const base = runSet(BASE_PATH);
  const hard = runSet(HARD_PATH);
  const total = base.total + hard.total;
  const stateCorrect = base.stateCorrect + hard.stateCorrect;
  const passCorrect = base.passCorrect + hard.passCorrect;
  const out = {
    sources: [BASE_PATH, HARD_PATH],
    total,
    stateAccuracy: Math.round((stateCorrect / total) * 1000) / 10,
    passAgreement: Math.round((passCorrect / total) * 1000) / 10,
    baseline: {
      total: base.total, stateAccuracy: base.stateAccuracy, passAgreement: base.passAgreement,
      byCategory: base.byCategory, mismatches: base.mismatches,
    },
    hard: {
      total: hard.total, stateAccuracy: hard.stateAccuracy, passAgreement: hard.passAgreement,
      byCategory: hard.byCategory, mismatches: hard.mismatches,
    },
    results: [...base.results, ...hard.results],
  };
  writeFileSync(RESULT_PATH, JSON.stringify(out, null, 2));

  assert.ok(base.stateAccuracy >= 95, `基础集状态一致率应 >=95%，实得 ${base.stateAccuracy}%`);
  assert.ok(hard.stateAccuracy >= 80, `难例集状态一致率应 >=80%，实得 ${hard.stateAccuracy}%（${hard.mismatches.map((m) => `${m.id}:${m.expected}->${m.actual}`).join("; ")}）`);
  assert.ok(hard.passAgreement >= 85, `难例集通过语义一致率应 >=85%，实得 ${hard.passAgreement}%`);
});
