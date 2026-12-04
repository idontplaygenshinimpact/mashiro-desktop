// 短面试判分回归：3 个人工审过的考点 × 三类答案（正确改述 / 只答一半 / 明确答反）。
// 要求：正确改述必须判过（不能只认原句）；只答一半判 partial；明确答反判 fail；
// 规则判不了时给 review（待复核），既不冒充通过也不冒充答错。
import test from "node:test";
import assert from "node:assert/strict";
import { judgeAnswer, hasHumanRubric, AUDITED_RUBRICS } from "../lib/scoring-rubric.ts";
import { gradeAnswer } from "../lib/short-interview.ts";

/** 与样卡发布时带上的 keyPoints 完全一致（variant 0） */
const Q = {
  promise: {
    point: "异步状态机与并发提交控制",
    points: ["提前 reject", "其余任务继续执行", "Promise.allSettled", "不会自动取消"],
  },
  eventloop: {
    point: "事件循环-微任务/宏任务顺序",
    points: ["同步栈先清空", "微任务队列全部清空", "每轮只取一个宏任务", "微任务优先于下一个宏任务"],
  },
  scope: {
    point: "JS作用域与变量提升",
    points: ["var 声明提升到函数顶并初始化 undefined", "let/const 提升但不初始化", "TDZ 是声明前访问报错区间", "块级作用域"],
  },
};

test("三个考点都已有人工判据", () => {
  for (const q of Object.values(Q)) {
    for (const p of q.points) assert.equal(hasHumanRubric(p), true, `缺少人工判据：${p}`);
  }
  assert.ok(AUDITED_RUBRICS.length >= 20, "判据表应覆盖 3 考点两个问法");
});

test("正确改述：不与判据同字面，也必须判过", () => {
  const answers = {
    // 完全不出现"提前 reject"四个字，但语义正确
    promise: "任意一个先失败就整体失败；其他请求还在跑，不会被中断；要等全部结束再判断就用 allSettled，聚合提前结束不代表取消。",
    eventloop: "先执行同步代码，调用栈清空后再把微任务全部执行完，然后一次取一个宏任务；微任务先于宏任务。",
    scope: "var 提升后是 undefined；let 也提升但不初始化，声明之前访问会报错（暂时性死区）；只在代码块内有效。",
  };
  for (const [key, answer] of Object.entries(answers)) {
    const r = judgeAnswer(answer, Q[key].points);
    assert.equal(r.state, "pass", `${key} 正确改述应判通过，实际 ${r.state}：${r.basis}`);
    assert.equal(r.passed, true);
    assert.equal(r.hits.length, Q[key].points.length);
  }
});

test("只答一半：判 partial，不算通过", () => {
  const answers = {
    promise: "Promise.all 一个先失败就整体失败，所以要用 allSettled 收集全部结果。",
    eventloop: "先执行同步代码，然后清空微任务队列。",
    scope: "var 声明会提升，声明前访问是 undefined。",
  };
  for (const [key, answer] of Object.entries(answers)) {
    const r = judgeAnswer(answer, Q[key].points);
    assert.equal(r.state, "partial", `${key} 只答一半应判 partial，实际 ${r.state}`);
    assert.equal(r.passed, false);
    assert.ok(r.misses.length > 0);
    assert.ok(r.hits.length > 0);
  }
});

test("明确答反：即使包含判据关键词，也必须判 fail（不能被关键词救回）", () => {
  const cases = [
    { points: Q.promise.points, answer: "Promise.all 一个先失败就整体失败，其余任务会被取消，所以要等全部完成。" },
    { points: Q.eventloop.points, answer: "先执行同步代码，然后一次清空宏任务队列，最后才跑微任务。" },
    { points: Q.scope.points, answer: "var 声明前访问报错，let 不会提升，声明前访问是 undefined。" },
  ];
  for (const c of cases) {
    const r = judgeAnswer(c.answer, c.points);
    assert.equal(r.state, "fail", `明确答反应判 fail，实际 ${r.state}：${r.basis}`);
    assert.equal(r.passed, false);
    assert.ok(r.contradicted.length > 0, "必须记录被答反的判据");
  }
});

test("判不了时不猜：实质内容但零命中 → review（待复核，passed 为 null）", () => {
  const answer = "面试时我会先讲清楚这个场景的背景，然后按团队约定处理，具体实现看项目要求再定，总之先把边界和异常考虑完整。";
  const r = judgeAnswer(answer, Q.promise.points);
  assert.equal(r.state, "review");
  assert.equal(r.passed, null, "待复核既不算通过也不算失败");
  assert.match(r.basis, /待复核/);
});

test("空答案/无关短答不进待复核：直接判 fail", () => {
  const r = judgeAnswer("不知道", Q.promise.points);
  assert.equal(r.state, "fail");
  assert.equal(r.passed, false);
});

test("结果可对照用户原话与判据：逐条给结论与依据", () => {
  const answer = "一个失败立刻失败，其他请求还在跑。";
  const r = judgeAnswer(answer, Q.promise.points);
  assert.equal(r.points.length, Q.promise.points.length);
  const byPoint = new Map(r.points.map((p) => [p.point, p]));
  assert.equal(byPoint.get("提前 reject").verdict, "hit");
  assert.match(byPoint.get("提前 reject").evidence, /立刻失败/, "依据必须来自用户原话");
  assert.equal(byPoint.get("其余任务继续执行").verdict, "hit");
  assert.equal(byPoint.get("Promise.allSettled").verdict, "miss");
  assert.equal(byPoint.get("Promise.allSettled").evidence, "");
});

test("gradeAnswer：没有评分要点的卡给待复核，不假装通过也不假装答错", () => {
  const card = { id: "c1", question: "随便一问", answer: "", sourceId: "x", version: 1, nextDueAt: 0, lastReviewedAt: null };
  const r = gradeAnswer(card, "我答了一些内容");
  assert.equal(r.state, "review");
  assert.equal(r.passed, null);
  assert.equal(r.reviewHint, null, "待复核不冒充漏点、不给复习入口");
});

test("gradeAnswer：答反时 reviewHint 指向被答反的判据（不只是遗漏）", () => {
  const card = {
    id: "c2", question: "Promise.all 失败语义", answer: "", sourceId: "x", version: 1, nextDueAt: 0, lastReviewedAt: null,
    keyPoints: Q.promise.points,
  };
  const r = gradeAnswer(card, "一个失败整体失败，但其余任务会被取消，也不需要用 allSettled，不会自动取消这句我不认同。");
  assert.equal(r.state, "fail");
  assert.ok(r.reviewHint);
  assert.ok(r.reviewHint.points.length > 0);
});
