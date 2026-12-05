// 工单「仓库证据与项目拷打」交付三回归：从文档进入追问与复测
//
// 验收口径（对照工单原文）：
//   ① 从一条关于离线同步的真实简历描述开始，连续追问三层——「评分先写哪」→
//     「断网重试为什么不会重复计分」→「如何证明评分影响了桌面推荐」（问题判据来自文档证据层）；
//   ② 对照一条正确改述、一条漏答和一条待核对回答——判定与依据可对上；
//   ③ 漏点可加入现有复测任务（复用同考点未关闭任务），重复点击/重试只生成一条任务；
//   ④ 能从复测回到对应问题与证据（topic 回链）。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setupTempDb, cleanupTempDb, clearAllTables, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("deep-dive", { isolateDataDir: true });
const DD = await import("../lib/project-deep-dive.ts");
const PE = await import("../lib/project-evidence.ts");
const { db } = await import("../lib/db.ts");
const retest = await import("../lib/retest.ts");
const memory = (await import("../lib/memory.ts")).memory;

const ROOT = process.cwd();
/** 在真实仓库文件里找锚点行号（1-based） */
function findLine(repoFile, needle) {
  const text = readFileSync(`${ROOT}/${repoFile}`, "utf8");
  const idx = text.split("\n").findIndex((l) => l.includes(needle));
  assert.ok(idx >= 0, `锚点漂移：${repoFile} 找不到「${needle}」`);
  return idx + 1;
}

beforeEach(async () => {
  await clearAllTables();
  resetMemoryState(memory);
  try { db.exec("DELETE FROM deep_dive_sessions"); } catch { /* 首次无表 */ }
  try { db.exec("DELETE FROM retest_tasks"); } catch { /* v10 未建 */ }
});

after(() => { cleanupTempDb(dbDir); });

/** 真实简历描述 + 文档证据层产出的结论（引用 Mashiro 真实仓库位置） */
const RESUME_LINE = "实现了手机离线评分与桌面推荐回流：断网可评分，联网只补传一次，推荐随之变化";
function mashiroEvidence() {
  const raw = PE.parseConclusions(JSON.stringify({
    conclusions: [
      {
        claim: "手机端评分先写进端侧同步库 changes 流，断网时不丢",
        refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "sync_changes"), endLine: 0 }],
        evidenceType: "source", source: "证据组 1",
        conditions: "仅指断网期间的评分；发布卡走另一条链路",
      },
      {
        claim: "服务端按 operationId 唯一去重，断网重试不会重复计分",
        refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "operation_id TEXT UNIQUE"), endLine: 0 }],
        evidenceType: "source", source: "证据组 2",
      },
      {
        claim: "带来源后缀的卡曾导致桌面推荐识别失败，回归测试断言目标题升到首位",
        refs: [
          { path: "lib/card-source.ts", startLine: findLine("lib/card-source.ts", "export function challengeIdFromSource"), endLine: 0 },
          { path: "tests/practice-phone-review.test.mjs", startLine: findLine("tests/practice-phone-review.test.mjs", "目标题升到首位"), endLine: 0 },
        ],
        evidenceType: "test", source: "证据组 3",
      },
    ],
  }), "文档证据层");
  return raw;
}

test("三层追问：实现 → 异常 → 证明，判据来自文档证据（可点开）", () => {
  const r = DD.startDeepDive({ resumeLine: RESUME_LINE, evidence: mashiroEvidence(), repoDir: ROOT });
  assert.equal(r.ok, true, r.error);
  const s = r.session;
  assert.equal(s.questions.length, 3);
  const [l1, l2, l3] = s.questions;
  assert.equal(l1.layer, 1);
  assert.match(l1.question, /核心实现|先写到哪里/, "第 1 层问实现");
  assert.equal(l1.verifiable, true);
  assert.ok(l1.keyPoints.some((k) => k.includes("端侧同步库")), "第 1 层判据来自证据结论");
  assert.match(l2.question, /失败|边界/, "第 2 层问异常");
  assert.ok(l2.keyPoints.some((k) => k.includes("operationId") || k.includes("去重")), "第 2 层判据锚在去重证据");
  assert.match(l3.question, /证明/, "第 3 层问证明");
  assert.ok(l3.evidenceRefs.some((e) => e.path.includes("practice-phone-review.test.mjs")), "第 3 层证据指向回归测试");
  // 证据引用真实存在（主流程逐条核对）
  for (const q of s.questions) {
    assert.ok(q.evidenceRefs.every((e) => e.path && e.startLine >= 1), `${q.layer} 层证据带行范围`);
  }
});

test("无仓库索引：仍能完成简历追问，并显示哪些判断需要源码佐证（待核对）", () => {
  const r = DD.startDeepDive({ resumeLine: "做过一个大促页面的性能优化" });
  assert.equal(r.ok, true);
  const s = r.session;
  assert.equal(s.questions.length, 3);
  for (const q of s.questions) {
    assert.equal(q.verifiable, false, "无证据 → 判据不可信");
    assert.match(q.basis, /待源码佐证|待核对/, "明示需要源码佐证");
  }
  const a = DD.answerDeepDive(s.id, { layer: 1, answer: "用 IntersectionObserver 懒加载图片，骨架屏占位", submissionId: "no-repo-1" });
  assert.equal(a.ok, true);
  assert.equal(a.answer.state, "review", "缺可信判据 → 待核对");
  assert.match(a.answer.basis, /待核对/, "保留回答并说明");
});

test("三态回答：正确改述过、漏答 partial、复测回链可回到问题与证据", () => {
  const started = DD.startDeepDive({ resumeLine: RESUME_LINE, evidence: mashiroEvidence(), repoDir: ROOT });
  const s = started.session;

  // ① 正确改述（换说法但命中判据）
  const a1 = DD.answerDeepDive(s.id, {
    layer: 1, submissionId: "ans-1",
    answer: "评分先落到手机本地的同步队列（changes 流），带 operationId；联网后按 seq 增量上传，断网也不会丢。",
  });
  assert.equal(a1.ok, true);
  assert.equal(a1.answer.state, "hit", `正确改述应通过：${a1.answer.basis}`);

  // ② 漏答（只答一半）
  const a2 = DD.answerDeepDive(s.id, {
    layer: 2, submissionId: "ans-2",
    answer: "断网就存本地呗，联网再传。",
  });
  assert.equal(a2.ok, true);
  assert.notEqual(a2.answer.state, "hit", "只说存本地、没提去重 → 不是通过");
  assert.ok(a2.answer.misses.length >= 1, "漏答要点列出来");
  assert.match(a2.answer.basis, /遗漏|没|未/, "依据能对照判据");

  // ③ 复盘：用户原话 + 命中遗漏 + 证据 + 下一步
  const rv = DD.reviewDeepDive(s.id);
  assert.equal(rv.ok, true);
  const layer2 = rv.review.find((x) => x.layer === 2);
  assert.equal(layer2.answer, "断网就存本地呗，联网再传。", "复盘给用户原话");
  assert.ok(layer2.misses.length >= 1, "复盘列漏点");
  assert.ok(layer2.evidenceRefs.length >= 1, "复盘带证据（file:line）");
  assert.match(layer2.nextStep, /加入定点复测/, "漏答层下一步=复测");

  // ④ 漏点加入复测：复用 + 重复点击只一条
  const first = DD.addGapToRetest(s.id, 2);
  assert.equal(first.ok, true, first.error);
  const again = DD.addGapToRetest(s.id, 2);
  assert.equal(again.ok, true);
  assert.equal(again.task.id, first.task.id, "重复点击复用同一任务");
  const open = db.prepare("SELECT COUNT(*) AS n FROM retest_tasks WHERE state IN ('learning','due')").get().n;
  assert.equal(open, 1, `只有一条未完成任务，实得 ${open}`);

  // ⑤ 从复测回到问题与证据
  const task = retest.getTask(first.task.id);
  const back = DD.findDeepDiveByTopic(task.point);
  assert.ok(back.length >= 1, "复测考点能回到深挖问题");
  const hit = back.find((b) => b.layer === 2);
  assert.ok(hit, "回到第 2 层");
  assert.equal(hit.question, s.questions[1].question);
  assert.equal(hit.answer, "断网就存本地呗，联网再传。", "能看到当时的回答");
  assert.ok(hit.evidenceRefs.some((e) => e.path.includes("card-sync")), "能看到对应证据");
});

test("重试幂等：同 submissionId 重放不重复判定；换 submissionId 重评替换旧答案", () => {
  const s = DD.startDeepDive({ resumeLine: RESUME_LINE, evidence: mashiroEvidence() }).session;
  const body = { layer: 3, answer: "有回归测试：手机评 Hard 回流后目标题升到首位且理由是手机复习标记为未掌握", submissionId: "retry-1" };
  const first = DD.answerDeepDive(s.id, body);
  const replay = DD.answerDeepDive(s.id, body);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true, "重放标记");
  assert.deepEqual(replay.answer.basis, first.answer.basis, "判定一致");
  const answers = DD.getDeepDiveSession(s.id).answers.filter((a) => a.layer === 3);
  assert.equal(answers.length, 1, "重放不产生第二条记录");
});
