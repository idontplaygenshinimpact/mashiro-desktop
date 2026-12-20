// 判分校准回归：加载人工标注校准集，逐条跑 judgeAnswer，核对状态与通过语义。
// 输出结构化结果到 data/p0-acceptance/judging-calibration-result.json（误判逐条列出，不隐藏）。
// 规则路径，不调模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { judgeAnswer } from "../lib/scoring-rubric.ts";

const CAL_PATH = "data/calibration/judging-calibration.json";
const RESULT_PATH = "data/p0-acceptance/judging-calibration-result.json";
const VALID = new Set(["pass", "partial", "fail", "review"]);

function loadCalibration() {
  return JSON.parse(readFileSync(CAL_PATH, "utf8"));
}

function runAll() {
  const cal = loadCalibration();
  const results = cal.samples.map((s) => {
    const r = judgeAnswer(s.answer, s.points);
    return {
      id: s.id, group: s.group, category: s.category,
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
  return { cal, results, total, stateCorrect, passCorrect, mismatches, byCategory };
}

test("校准集结构：>=20 条、字段完整、期望值合法", () => {
  const cal = loadCalibration();
  assert.ok(Array.isArray(cal.samples) && cal.samples.length >= 20, `样本数应 >=20，实得 ${cal.samples?.length}`);
  const ids = new Set();
  for (const s of cal.samples) {
    assert.ok(s.id && !ids.has(s.id), `样本 id 唯一且非空：${s.id}`);
    ids.add(s.id);
    assert.ok(Array.isArray(s.points) && s.points.length > 0, `${s.id} points 非空`);
    assert.ok(typeof s.answer === "string" && s.answer.length > 0, `${s.id} answer 非空`);
    assert.ok(VALID.has(s.expected), `${s.id} expected 合法：${s.expected}`);
  }
});

test("校准集分类覆盖：两类路径 + 完整/等价/漏答/答反/堆砌/证据不足", () => {
  const cal = loadCalibration();
  const groups = new Set(cal.samples.map((s) => s.group));
  assert.ok(groups.has("audited"), "应覆盖人工审过判据路径");
  assert.ok(groups.has("generic"), "应覆盖通用规则路径");
  const cats = new Set(cal.samples.map((s) => s.category));
  for (const c of ["完整答案", "等价改述", "漏答", "答反", "关键词堆砌", "证据不足"]) {
    assert.ok(cats.has(c), `应覆盖类别：${c}`);
  }
});

test("校准核心口径：完整/等价应判通过；答反应判失败；堆砌不得判通过", () => {
  for (const r of runAll().results) {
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

test("校准统计：状态一致率写入结果文件；状态一致率 >= 90%", () => {
  const out = runAll();
  writeFileSync(RESULT_PATH, JSON.stringify({
    source: CAL_PATH,
    total: out.total,
    stateAccuracy: out.total ? Math.round((out.stateCorrect / out.total) * 1000) / 10 : null,
    passAgreement: out.total ? Math.round((out.passCorrect / out.total) * 1000) / 10 : null,
    byCategory: out.byCategory,
    mismatches: out.mismatches,
    results: out.results,
  }, null, 2));
  assert.ok(out.stateCorrect / out.total >= 0.9, `状态一致率应 >=90%，实得 ${out.stateCorrect}/${out.total}：${out.mismatches.map((m) => `${m.id} 期望${m.expected} 实得${m.actual}`).join("; ")}`);
});
