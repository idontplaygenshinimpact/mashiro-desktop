// 混合检索评测集——素材采集脚本（真实使用数据 → query 候选）
// 来源：薄弱点全部 / 清单抽样 / study_notes 标题 / 真实追问段落（转问法）
// 输出：stdout JSON（数组），供人工筛选分类
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const DB_PATH = path.resolve("data/mianshi.db");
const NOTES_DIR = path.resolve("output/study_notes");

const db = new DatabaseSync(DB_PATH, { readOnly: true });
const candidates = [];

// 1) 薄弱点全部（真实学习需求 —— query 形态 = 用户要查的知识点）
for (const r of db.prepare("SELECT topic FROM weak_points ORDER BY id").all()) {
  const t = String(r.topic).trim();
  if (t) candidates.push({ query: t, source: "weak_point" });
}
// 2) 清单抽样（学习路径主题）
for (const r of db.prepare("SELECT topic FROM study_plan_items LIMIT 30").all()) {
  const t = String(r.topic).trim();
  if (t) candidates.push({ query: t, source: "plan_item" });
}
// 3) study_notes 标题（文档可检索性 —— 用户知道文档存在时的精确检索）
const docs = readdirSync(NOTES_DIR).filter((f) => f.endsWith(".md"));
for (const f of docs.slice(0, 40)) {
  const t = f.replace(/\.md$/, "");
  candidates.push({ query: t, source: "doc_title" });
}
// 4) 真实追问段落 → 转问法（追问指向类核心素材）
for (const f of docs) {
  const content = readFileSync(path.join(NOTES_DIR, f), "utf8");
  const doc = f.replace(/\.md$/, "");
  for (const m of content.matchAll(/^## 💬 追问[：:]\s*(.+)$/gm)) {
    const q = String(m[1]).trim().slice(0, 60);
    if (q) candidates.push({ query: q, source: "followup", doc });
  }
}
db.close();

// 按来源分组的统计
const bySource = {};
for (const c of candidates) bySource[c.source] = (bySource[c.source] || 0) + 1;
const out = { total: candidates.length, bySource, candidates };
// 写入文件（stdout 被 node warning 污染，管道解析不可靠）
import { writeFileSync } from "node:fs";
writeFileSync(path.resolve("benchmark/eval-candidates-raw.json"), JSON.stringify(out, null, 1));
console.log("== candidates written: benchmark/eval-candidates-raw.json ==");
console.log("total:", out.total, JSON.stringify(out.bySource));
