// P1 可复跑验收：岗位缺口 → 候选题（三组输入）→ 查看依据 → 纳入练习 → 作答 → 写回原考点
// 三组输入：有面经 / 重复采集 / 无面经（题库+项目证据补题）；记录人工标注五种判分的实际误判。
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-p1-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "t.db");
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
writeFileSync(process.env.MIANSHI_MCP_CONFIG, "[]");

const ROOT = process.cwd();
const { db } = await import("../lib/db.mjs");
const { runMigrations } = await import("../lib/db.ts");
runMigrations();
const C = await import("../lib/question-candidates.ts");

const ROLE = "role_p1";
const now = Date.now();
db.prepare(`INSERT INTO target_roles (id,company,title,jd_text,created_at) VALUES (?,?,?,?,?)`)
  .run(ROLE, "A司", "全栈", "性能优化、缓存、离线同步、事件循环", now);
for (const p of ["事件循环", "防抖", "离线同步"]) {
  db.prepare(`INSERT INTO readiness_gaps (id,role_id,point,source,need,state,evidence,priority,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(`rg_${ROLE}_${p}`, ROLE, p, "jd", 1, "unknown", "", 1, now);
}

// ① 有相关面经（模拟采集结果：链接 + 相关原句 + 考点 + 判据）
const withInterview = C.upsertCandidate({
  roleId: ROLE, point: "事件循环", display: "事件循环",
  question: "宏任务和微任务的执行顺序是怎样的？",
  sourceType: "interview", sourceUrl: "https://www.nowcoder.com/discuss/123456",
  sourceQuote: "一面：讲讲宏任务微任务执行顺序，Promise 回调什么时候执行",
  reason: "目标岗位相关面经（前端方向）命中该缺口",
  criteria: ["微任务", "宏任务", "Promise"],
});
assert.equal(withInterview.candidate.status, "ready");

// ② 重复采集 / 请求重试（同一 dedupe_key，追加出处）
const repeat = C.upsertCandidate({
  roleId: ROLE, point: "事件循环", question: "宏任务和微任务的执行顺序是怎样的？",
  sourceType: "interview", sourceUrl: "https://juejin.cn/post/999",
  sourceQuote: "又一篇面经问了宏微任务", reason: "重复采集",
  criteria: ["微任务", "宏任务", "Promise"],
});
assert.equal(repeat.reused, true);
assert.equal(repeat.candidate.id, withInterview.candidate.id);

// ③ 无相关面经：题库 + 项目证据补题，AI 拟写标注；判据不足标待核对
const bankBacked = C.upsertCandidate({
  roleId: ROLE, point: "防抖", display: "防抖", question: "防抖和节流的区别是什么？",
  sourceType: "bank", sourceUrl: "challenge:c-debounce", reason: "无相关面经，从题库补题",
  criteria: ["防抖", "节流"],
});
const aiPending = C.upsertCandidate({
  roleId: ROLE, point: "离线同步", display: "离线同步", question: "断网时评分先存在哪里？",
  sourceType: "ai", reason: "无面经无题库匹配，按项目场景 AI 拟写",
});
assert.equal(aiPending.candidate.status, "pending");
assert.equal(aiPending.candidate.aiWritten, true);

// 采纳候选题 → 练习 → 结果写回原岗位考点
const adopted = C.adoptToPractice(withInterview.candidate.id);
assert.ok(adopted.challengeId);
const wb = C.writeBackToGap(ROLE, "事件循环", false); // 作答未通过 → weak
assert.equal(wb.ok, true);

// 人工标注五种判分（记录实际误判）
const criteria = ["微任务", "宏任务", "Promise"];
const judging = C.checkJudging([
  { label: "完整答案", expected: "pass", answer: "微任务先执行，宏任务后执行，Promise 回调属于微任务。", criteria },
  { label: "等价正确答法", expected: "pass", answer: "microtask 先跑完才跑 macrotask，Promise then 回调是 microtask。", criteria },
  { label: "漏答", expected: "fail", answer: "微任务先执行。", criteria },
  { label: "关键词堆砌", expected: "fail", answer: "微任务 宏任务 Promise", criteria },
  { label: "证据不足", expected: "fail", answer: "不太清楚，好像跟队列有关。", criteria },
]);

const result = {
  sampleId: "p0-acceptance-20261210",
  commit: "ae51c2d4e8f2f3ebd00d46907434ffece9b99f81",
  scenarios: {
    interview: { id: withInterview.candidate.id, status: withInterview.candidate.status, quote: withInterview.candidate.sourceQuote },
    repeat: { reused: repeat.reused, sameId: repeat.candidate.id === withInterview.candidate.id, sources: repeat.candidate.sourceUrl },
    noInterview: {
      bankBacked: { status: bankBacked.candidate.status, type: bankBacked.candidate.sourceType },
      aiPending: { status: aiPending.candidate.status, aiWritten: aiPending.candidate.aiWritten },
    },
  },
  loop: { adoptedChallengeId: adopted.challengeId, writeBackGapId: wb.gapId },
  judging,
  misjudgements: judging.filter(j => !j.matches).map(j => ({ label: j.label, expected: j.expected, actual: j.actual, basis: j.basis })),
};
writeFileSync(path.join(ROOT, "data/p0-acceptance/p1-candidates-result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ scenarios: Object.keys(result.scenarios), loop: result.loop, misjudgements: result.misjudgements.length }, null, 2));
