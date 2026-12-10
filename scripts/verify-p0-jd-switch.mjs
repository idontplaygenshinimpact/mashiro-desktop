// P0 按岗位推荐复验：同一份脱敏学习记录 + 两份职责差异 JD → 首选任务随岗位变化
// 走 readiness 生产链路（createTargetRole → extractPointsFromJd 规则兜底 → gaps → buildDailyPlan → resolveDailyResources）。
// 不依赖模型（规则兜底路径），结果可复跑、可比。
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(path.join(tmpdir(), "mashiro-p0-jd-"));
process.env.MIANSHI_DB_PATH = path.join(dir, "t.db");
process.env.MIANSHI_DATA_DIR = dir;
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_MCP_CONFIG = path.join(dir, "mcp-empty.json");
writeFileSync(process.env.MIANSHI_MCP_CONFIG, "[]");

const ROOT = process.cwd();
const R = await import("../lib/readiness.ts");
const { db } = await import("../lib/db.mjs");
const now = Date.now();

const jdA = readFileSync(path.join(ROOT, "data/p0-acceptance/jd-performance.txt"), "utf8");
const jdB = readFileSync(path.join(ROOT, "data/p0-acceptance/jd-component.txt"), "utf8");

function addChallenge(id, title, wrongCount = 0) {
  db.prepare(`INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, title, "handwrite", 2, 3, 20, "", 0, wrongCount, now);
}
// 同一份学习记录：防抖错 2 次；其余未测
addChallenge("p0-debounce", "防抖", 2);
addChallenge("p0-event-loop", "事件循环");
addChallenge("p0-offline-sync", "离线同步");
addChallenge("p0-component", "跨端组件");
addChallenge("p0-react-state", "React 状态管理");
db.prepare("INSERT INTO learning_events (topic,kind,result,ts) VALUES (?,?,?,?)").run("防抖", "challenge_done", "fail", now - 86400000);

// 规则兜底抽取（不消耗模型）； judiciary 用 throw 强制走规则分支
const roleA = R.createTargetRole({ company: "A司", title: "性能方向", jdText: jdA });
const roleB = R.createTargetRole({ company: "B司", title: "组件库方向", jdText: jdB });
assert.ok(roleA.ok && roleB.ok);
const exA = await R.extractPointsFromJd(jdA, { noCache: true, roleId: roleA.role.id, chat: async () => { throw new Error("rule-based"); } });
const exB = await R.extractPointsFromJd(jdB, { noCache: true, roleId: roleB.role.id, chat: async () => { throw new Error("rule-based"); } });

function today(roleId) {
  const idx = R.loadEvidenceIndex();
  const g = R.ensureGaps(roleId, { index: idx });
  return R.resolveDailyResources(R.buildDailyPlan(g.gaps, 10), idx);
}
const itemsA = today(roleA.role.id);
const itemsB = today(roleB.role.id);
assert.ok(itemsA.length && itemsB.length, "两份 JD 都要产出清单");
assert.notEqual(itemsA[0].point, itemsB[0].point, "职责差异 JD 的首选任务必须不同");

const result = {
  sampleId: "p0-acceptance-20261210",
  commit: "ae51c2d4e8f2f3ebd00d46907434ffece9b99f81",
  extraction: {
    A: { role: roleA.role.title, degraded: exA.degraded, points: exA.points.map(p => ({ point: p.point, quote: p.quote })) },
    B: { role: roleB.role.title, degraded: exB.degraded, points: exB.points.map(p => ({ point: p.point, quote: p.quote })) },
  },
  todayA: itemsA.slice(0, 5).map(i => ({ point: i.point, quote: i.quote, recentPractice: i.recentPractice, reason: i.reason })),
  todayB: itemsB.slice(0, 5).map(i => ({ point: i.point, quote: i.quote, recentPractice: i.recentPractice, reason: i.reason })),
  firstA: itemsA[0].point,
  firstB: itemsB[0].point,
};
writeFileSync(path.join(ROOT, "data/p0-acceptance/jd-switch-result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ firstA: result.firstA, firstB: result.firstB, counts: { A: itemsA.length, B: itemsB.length } }, null, 2));
