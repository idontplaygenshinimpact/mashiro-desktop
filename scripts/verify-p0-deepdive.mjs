// P0 项目深挖训练可复跑验收：三层追问 + 三种作答 + 漏点接复测幂等
// 证据结论取自 Mashiro 真实源码锚点（与 tests/project-deep-dive.test.mjs 同口径）。
// 口径：判题逻辑（judgeAnswer）为规则/可信判据路径，不消耗模型；真实模型全量生成另见 docgen.log。
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-p0-deepdive-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "test.db");
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
const { writeFileSync } = await import("node:fs");
writeFileSync(process.env.MIANSHI_MCP_CONFIG, "[]");

const ROOT = process.cwd();
const DD = await import("../lib/project-deep-dive.ts");
const PE = await import("../lib/project-evidence.ts");
const { db } = await import("../lib/db.mjs");

function findLine(file, needle) {
  const text = readFileSync(path.join(ROOT, file), "utf8");
  const idx = text.split("\n").findIndex((l) => l.includes(needle));
  assert.ok(idx >= 0, `锚点漂移：${file} 找不到 ${needle}`);
  return idx + 1;
}

const RESUME_LINE = "实现了手机离线评分与桌面推荐回流：断网可评分，联网只补传一次，推荐随之变化";
const raw = PE.parseConclusions(JSON.stringify({
  conclusions: [
    { claim: "手机端评分先写进端侧同步库 changes 流，断网时不丢",
      refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "sync_changes"), endLine: 0 }],
      evidenceType: "source", source: "证据组 1" },
    { claim: "服务端按 operationId 唯一去重，断网重试不会重复计分",
      refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "operation_id TEXT UNIQUE"), endLine: 0 }],
      evidenceType: "source", source: "证据组 2" },
    { claim: "带来源后缀的卡曾导致桌面推荐识别失败，回归测试断言目标题升到首位",
      refs: [
        { path: "lib/card-source.ts", startLine: findLine("lib/card-source.ts", "export function challengeIdFromSource"), endLine: 0 },
        { path: "tests/practice-phone-review.test.mjs", startLine: findLine("tests/practice-phone-review.test.mjs", "目标题升到首位"), endLine: 0 },
      ], evidenceType: "test", source: "证据组 3" },
  ],
}), "P0 验收证据层");
const verified = raw.map((c) => PE.verifyConclusion(c, ROOT));
assert.ok(verified.every((c) => c.verified), "三条关键引用必须都可点开且通过主流程核对");

const start = DD.startDeepDive({ resumeLine: RESUME_LINE, evidence: verified, repoDir: ROOT });
assert.equal(start.ok, true, start.error);
const s = start.session;
assert.equal(s.questions.length, 3, "必须三层追问");
const layers = s.questions.map((q) => ({ layer: q.layer, question: q.question, evidenceRefs: q.evidenceRefs }));

// ① 正确改述：完整覆盖判据
const a1 = DD.answerDeepDive(s.id, { layer: 1, answer: "评分先写进端侧同步库的 changes 流，断网时先落本地不丢，联网再补传。", submissionId: "p0-l1-good" });
assert.equal(a1.ok, true);
// ② 漏答：只说表面，漏 operationId 去重
const a2 = DD.answerDeepDive(s.id, { layer: 2, answer: "存本地，联网再传。", submissionId: "p0-l2-miss" });
assert.equal(a2.ok, true);
// ③ 幂等：同 submissionId 重放
const a2r = DD.answerDeepDive(s.id, { layer: 2, answer: "存本地，联网再传。", submissionId: "p0-l2-miss" });
assert.equal(a2r.replayed, true, "同一提交重放必须命中原结果");
// ④ 待核对场景：无判据（verifiable=false）
const noEvidence = DD.startDeepDive({ resumeLine: "做过一个大促页面的性能优化" });
assert.equal(noEvidence.ok, true);
const a3 = DD.answerDeepDive(noEvidence.session.id, { layer: 1, answer: "做了缓存和预加载。", submissionId: "p0-l3-review" });
assert.equal(a3.ok, true);

const review = DD.reviewDeepDive(s.id);
const gap1 = DD.addGapToRetest(s.id, 2);
const gap2 = DD.addGapToRetest(s.id, 2);
assert.equal(gap1.ok && gap2.ok, true);
// 同一漏点重复加入 → 同一个活动任务
const openTasks = db.prepare("SELECT id FROM retest_tasks WHERE state IN ('learning','due')").all();
assert.equal(openTasks.length, 1, `同一漏点只应有 1 条活动复测任务，实得 ${openTasks.length}`);

const result = {
  sampleId: "p0-acceptance-20261210",
  commit: "ae51c2d4e8f2f3ebd00d46907434ffece9b99f81",
  verifiedRefs: verified.map((c) => ({ claim: c.claim, verified: c.verified, refs: c.refs })),
  questions: layers,
  judgments: {
    layer1_good: a1.answer?.state ?? a1.answer,
    layer2_miss: a2.answer?.state ?? a2.answer,
    layer2_replay: a2r.replayed,
    layer3_review: a3.answer?.state ?? a3.answer,
  },
  reviewItems: review.review?.length ?? 0,
  retestTaskId: gap1.task?.id ?? openTasks[0]?.id,
  openTaskCount: openTasks.length,
};
writeFileSync(path.join(ROOT, "data", "p0-acceptance", "deepdive-result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
