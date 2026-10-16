// 混合检索评测——三路对比（BM25-only / 混合无 rerank / 混合+rerank）
// 评测集：benchmark/hybrid-eval-set.json（101 个 query，分类 + gold）
// 用法：node --experimental-strip-types benchmark/hybrid-eval.mjs [--json]
// 输出：benchmark/eval-report-hybrid.md（或 stdout JSON）
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DB_PATH = path.resolve("data/mianshi.db");
process.env.MIANSHI_DB_PATH = DB_PATH;
const db = new DatabaseSync(DB_PATH, { readOnly: true });

// ---------- 路 1：BM25-only（与生产 bm25Search 同构：FTS5 trigram 拆词 OR + 2 字词 LIKE 兜底） ----------
function bm25Only(query) {
  try {
    const words = String(query || "").split(/\s+/).filter(Boolean).slice(0, 6);
    if (!words.length) return [];
    const out = [];
    const match = words.map((w) => `"${w.replace(/"/g, "").slice(0, 20)}"`).join(" OR ");
    const rows = db.prepare(
      `SELECT id, bm25(knowledge_paragraphs_fts) AS score
       FROM knowledge_paragraphs_fts
       WHERE knowledge_paragraphs_fts MATCH ?
       ORDER BY score LIMIT ?`
    ).all(match, 15);
    for (const r of rows) out.push({ id: String(r.id), score: -Number(r.score) });
    for (const w of words) {
      if (w.length > 2) continue;
      const likeRows = db.prepare("SELECT id FROM knowledge_paragraphs WHERE content LIKE ? LIMIT ?").all(`%${w}%`, 10);
      for (const r of likeRows) {
        if (!out.some((o) => o.id === String(r.id))) out.push({ id: String(r.id), score: 0.1 });
      }
    }
    return out.slice(0, 5);
  } catch { return []; }
}

// ---------- 路 2/3：生产混合检索 ----------
const { searchParagraphs, searchParagraphsReranked, getParagraphStats } = await import("../lib/knowledge-base.ts");

// ---------- 加载评测集 ----------
const setFile = path.resolve("benchmark/hybrid-eval-set.json");
const evalSet = JSON.parse(readFileSync(setFile, "utf8"));
const questions = evalSet.questions;

// 段落信息缓存（id → {docId, section}）
const paraCache = new Map();
function paraInfo(id) {
  if (!paraCache.has(id)) {
    const r = db.prepare("SELECT doc_id, section FROM knowledge_paragraphs WHERE id=?").get(id);
    paraCache.set(id, r ? { docId: String(r.doc_id), section: String(r.section || "") } : null);
  }
  return paraCache.get(id);
}

// ---------- 判定 ----------
// 文档级命中：返回段落的 docId ∈ gold.docs
// 段落级命中（追问类）：gold.sections 与返回段落 section 匹配（gold 前缀包含）
function hit(q, hits) {
  const goldDocs = q.gold?.docs || [];
  const goldSections = q.gold?.sections || [];
  for (const h of hits) {
    const info = paraInfo(h.id);
    if (!info) continue;
    if (goldDocs.includes(info.docId)) return true;
    for (const gs of goldSections) {
      const norm = (s) => s.replace(/^💬 追问[：:]\s*/, "").trim();
      if (norm(gs) && (info.section.includes(norm(gs).slice(0, 20)) || norm(gs).slice(0, 16) === norm(info.section).slice(0, 16))) return true;
    }
  }
  return false;
}
function hitPos(q, hits) { // 首个命中位置（1-based；未命中 = 6）
  const goldDocs = q.gold?.docs || [];
  const goldSections = q.gold?.sections || [];
  for (let i = 0; i < hits.length; i++) {
    const info = paraInfo(hits[i].id);
    if (!info) continue;
    if (goldDocs.includes(info.docId)) return i + 1;
    for (const gs of goldSections) {
      const norm = (s) => s.replace(/^💬 追问[：:]\s*/, "").trim();
      if (norm(gs) && (info.section.includes(norm(gs).slice(0, 20)) || norm(gs).slice(0, 16) === norm(info.section).slice(0, 16))) return i + 1;
    }
  }
  return 6;
}

// ---------- 跑三路 ----------
const routes = { bm25: [], hybrid: [], hybridRerank: [] };
for (const q of questions) {
  const qtext = String(q.query || "");
  const r1 = bm25Only(qtext);
  const r2 = await searchParagraphs(qtext, 5);
  const r3 = await searchParagraphsReranked(qtext, 5);
  routes.bm25.push(r1.map((h) => h.id));
  routes.hybrid.push(r2.map((h) => h.id));
  routes.hybridRerank.push(r3.map((h) => h.id));
}

// ---------- 指标 ----------
function compute(idsList) {
  let hit5 = 0, hit1 = 0, mrr = 0;
  questions.forEach((q, i) => {
    if (!q.gold?.docs?.length && !q.gold?.sections?.length) return; // 负样本/无 gold 不参与命中
    const pos = hitPos(q, idsList[i].map((id) => ({ id })));
    if (pos <= 5) { hit5++; mrr += 1 / pos; if (pos === 1) hit1++; }
  });
  const n = questions.filter((q) => q.gold?.docs?.length || q.gold?.sections?.length).length;
  return { n, hit5: hit5 / n, hit1: hit1 / n, mrr: mrr / n };
}
function computeByCat(idsList, cat) {
  const qs = questions.filter((q) => q.category === cat && (q.gold?.docs?.length || q.gold?.sections?.length));
  if (!qs.length) return null;
  let hit5 = 0, mrr = 0;
  qs.forEach((q) => {
    const i = questions.indexOf(q);
    const pos = hitPos(q, idsList[i].map((id) => ({ id })));
    if (pos <= 5) { hit5++; mrr += 1 / pos; }
  });
  return { n: qs.length, hit5: hit5 / qs.length, mrr: mrr / qs.length };
}
function computeByDiff(idsList, d) {
  const qs = questions.filter((q) => q.difficulty === d && (q.gold?.docs?.length || q.gold?.sections?.length));
  if (!qs.length) return null;
  let hit5 = 0;
  qs.forEach((q) => {
    const i = questions.indexOf(q);
    if (hit(q, idsList[i].map((id) => ({ id })))) hit5++;
  });
  return { n: qs.length, hit5: hit5 / qs.length };
}

const stats = getParagraphStats();
const cats = [...new Set(questions.map((q) => q.category))];
const rep = {
  meta: { questions: questions.length, stats, vectorCoverage: stats?.total ? stats.withVectors / stats.total : 0 },
  overall: { bm25: compute(routes.bm25), hybrid: compute(routes.hybrid), hybridRerank: compute(routes.hybridRerank) },
  byCategory: Object.fromEntries(cats.map((c) => [c, {
    bm25: computeByCat(routes.bm25, c), hybrid: computeByCat(routes.hybrid, c), hybridRerank: computeByCat(routes.hybridRerank, c),
  }])),
  byDifficulty: { easy: { bm25: computeByDiff(routes.bm25, "easy"), hybrid: computeByDiff(routes.hybrid, "easy"), hybridRerank: computeByDiff(routes.hybridRerank, "easy") },
    hard: { bm25: computeByDiff(routes.bm25, "hard"), hybrid: computeByDiff(routes.hybrid, "hard"), hybridRerank: computeByDiff(routes.hybridRerank, "hard") } },
  negative: { bm25: routes.bm25.filter((_, i) => questions[i].category === "negative").map((ids) => ids.length), 
    hybrid: routes.hybrid.filter((_, i) => questions[i].category === "negative").map((ids) => ids.length),
    hybridRerank: routes.hybridRerank.filter((_, i) => questions[i].category === "negative").map((ids) => ids.length) },
};

const args = process.argv.slice(2);
if (args.includes("--json")) {
  console.log(JSON.stringify(rep, null, 1));
} else {
  // 生成 Markdown 报告
  const pct = (x) => (x === null || x === undefined ? "-" : (x * 100).toFixed(1) + "%");
  const fmt = (row) => row && row.n ? `hit@5 ${pct(row.hit5)} / hit@1 ${pct(row.hit1)} / MRR ${(row.mrr || 0).toFixed(3)} (n=${row.n})` : "-";
  let md = `# 混合检索评测报告\n\n- 评测集：${rep.meta.questions} 个 query（benchmark/hybrid-eval-set.json）\n- 段落规模：${stats?.total || 0} 段 / ${stats?.docs || 0} 文档 / 向量覆盖 ${pct(rep.meta.vectorCoverage)}\n\n## 总体\n\n| 路 | ${fmt(rep.overall.bm25) || "-"} |\n| 混合（RRF） | ${fmt(rep.overall.hybrid)} |\n| 混合+rerank | ${fmt(rep.overall.hybridRerank)} |\n`;
  md += `\n## 按类别\n\n| 类别 | BM25 | 混合 | 混合+rerank |\n|---|---|---|---|\n`;
  for (const c of cats) {
    const short = (r) => (r && r.n ? `${pct(r.hit5)} (n=${r.n})` : "-");
    md += `| ${c} | ${short(rep.byCategory[c]?.bm25)} | ${short(rep.byCategory[c]?.hybrid)} | ${short(rep.byCategory[c]?.hybridRerank)} |\n`;
  }
  md += `\n## 按难度\n\n| 难度 | BM25 | 混合 | 混合+rerank |\n|---|---|---|---|\n`;
  for (const d of ["easy", "hard"]) {
    const short = (r) => (r && r.n ? `${pct(r.hit5)} (n=${r.n})` : "-");
    md += `| ${d} | ${short(rep.byDifficulty[d]?.bm25)} | ${short(rep.byDifficulty[d]?.hybrid)} | ${short(rep.byDifficulty[d]?.hybridRerank)} |\n`;
  }
  md += `\n## 负样本（top5 返回段落数均值，越少越好——相关性需 judge 扩展）\n\n`;
  const avg = (arr) => arr && arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) : "-";
  md += `BM25: ${avg(rep.negative.bm25)} / 混合: ${avg(rep.negative.hybrid)} / 混合+rerank: ${avg(rep.negative.hybridRerank)}\n`;
  md += `\n## 决策结论\n\n（待解读：混合 vs BM25 增益、rerank 增益、类别互补性）\n`;
  const outFile = path.resolve("benchmark/eval-report-hybrid.md");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(outFile, md, "utf8");
  console.log("== 报告已写入:", outFile, "==");
  console.log(JSON.stringify(rep.overall, null, 1));
}
