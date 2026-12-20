// 判分器误判修复回归（来自 P1 人工标注样本）：
// ① 中英等价答法（microtask/macrotask）不能被通用规则判成漏答；
// ② 关键词堆砌（只列术语无解释）不能被判通过；
// ③ 人工审过的判据路径不受影响（改的是通用兜底 coversPoint）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeAnswer, canonicalizeTech, isKeywordDump, coversPoint, hasHumanRubric } from "../lib/scoring-rubric.ts";

test("canonicalizeTech：中英术语双向归一", () => {
  assert.equal(canonicalizeTech("microtask 先跑"), "微任务 先跑");
  assert.equal(canonicalizeTech("macrotasks 后跑"), "宏任务 后跑");
  assert.equal(canonicalizeTech("debounce 和 throttle"), "防抖 和 节流");
});

test("等价正确答法：microtask/macrotask 命中中文判据（不再误判 fail）", () => {
  const points = ["微任务", "宏任务", "Promise"];
  const r = judgeAnswer("microtask 先跑完才跑 macrotask，Promise then 回调是 microtask。", points);
  assert.equal(r.passed, true, `等价答法应通过，实得 ${r.state}：${r.basis}`);
  assert.equal(r.state, "pass");
});

test("关键词堆砌：只列术语无解释不判通过（不再误判 pass）", () => {
  assert.equal(isKeywordDump("微任务 宏任务 Promise"), true);
  assert.equal(isKeywordDump("微任务先执行，宏任务后执行"), false, "完整句不应被当成堆砌");
  const r = judgeAnswer("微任务 宏任务 Promise", ["微任务", "宏任务", "Promise"]);
  assert.equal(r.passed, false, `堆砌应判未通过，实得 ${r.state}`);
  assert.equal(r.state, "partial");
  assert.match(r.basis, /堆砌/);
});

test("人工判据路径不受影响：已有 AUDITED_RUBRICS 的考点照常判定", () => {
  assert.equal(hasHumanRubric("提前 reject"), true);
  // 用人工审过的 accept 原文，确保改动通用兜底后不影响已审判据路径
  const r = judgeAnswer("先失败就整体失败，其他请求还在跑，用 allSettled 收集每个结果。", ["提前 reject", "其余任务继续执行", "Promise.allSettled"]);
  assert.equal(r.passed, true, `人工判据完整作答应通过，实得 ${r.state}：${r.basis}`);
});

test("coversPoint：同义词归一后整条匹配", () => {
  // 判据「微任务队列全部清空」→ 归一后答案写相同的中文整串，应命中
  assert.equal(coversPoint("微任务队列全部清空后再跑宏任务", "微任务队列全部清空"), true);
  assert.equal(coversPoint("完全无关的内容", "微任务队列全部清空"), false);
});
