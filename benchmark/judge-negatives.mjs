// 负样本假阳性判定（混合检索"库里没有的内容"是否返回看似相关实则无关的段落）
// 用法：node --experimental-strip-types benchmark/judge-negatives.mjs
// 输出：benchmark/eval-report-negatives.md
process.env.MIANSHI_DB_PATH = "D:\\mianshi-agent\\data\\mianshi.db";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const { searchParagraphsReranked } = await import("../lib/knowledge-base.ts");
const { llmChat, getReplyText, extractJson } = await import("../lib/llm.ts");

const evalSet = JSON.parse(readFileSync(path.resolve("benchmark/hybrid-eval-set.json"), "utf8"));
const negatives = evalSet.questions.filter((q) => q.category === "negative");
console.log("负样本数:", negatives.length);

const results = [];
for (const q of negatives) {
  const hits = await searchParagraphsReranked(String(q.query || ""), 5);
  if (!hits.length) { results.push({ query: q.query, relevant: [], sections: [] }); continue; }
  // 段落拼接 → LLM 判定相关性
  const sections = hits.map((h, i) => `[${i}] ${h.content.slice(0, 120)}`).join("\n");
  let relevant = [];
  try {
    const data = await llmChat([
      { role: "system", content: "你是检索质量评审。判断下面每个段落是否与查询相关（主题一致、能回答问题就算相关；只是提到部分关键词不算）。只输出 JSON。" },
      { role: "user", content: `查询：${q.query}\n段落：\n${sections}\n输出：{"relevant":[相关段落序号]}` },
    ], { maxTokens: 100, temperature: 0, role: "judge" });
    const j = extractJson(getReplyText(data));
    if (j && Array.isArray(j.relevant)) relevant = j.relevant.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < hits.length);
  } catch (e) { console.log("judge 失败（API 不可用?）:", String(e?.message || e).slice(0, 80)); }
  results.push({ query: q.query, relevant, sections: hits.map((h) => h.docId + " / " + h.section.slice(0, 30)) });
  console.log(`- ${String(q.query).slice(0, 30)} → 相关段 [${relevant.join(",")}]`);
}

// 统计
const withFalsePos = results.filter((r) => r.relevant.length > 0);
const totalRelevant = results.reduce((a, r) => a + r.relevant.length, 0);
const md = `# 负样本假阳性判定报告\n\n- 负样本：${negatives.length} 个 query（知识库不存在的主题）\n- 混合检索 top5 被判"相关"的 query 数：**${withFalsePos.length} / ${results.length}（${(withFalsePos.length / results.length * 100).toFixed(1)}%）**\n- 平均相关段数：${(totalRelevant / results.length).toFixed(2)}\n\n## 明细\n\n| query | 被判相关段 | 命中段落（doc / section） |\n|---|---|---|\n${results.map((r) => `| ${r.query.slice(0, 30)} | [${r.relevant.join(",")}] | ${r.sections.map((s) => s.slice(0, 40)).join("; ") || "（无返回）"} |`).join("\n")}\n\n## 结论\n\n（待解读：假阳性率高 → 检索器对"库里没有的"也返回相关段落；建议无结果提示策略）\n`;
writeFileSync(path.resolve("benchmark/eval-report-negatives.md"), md, "utf8");
console.log("== 报告已写入: benchmark/eval-report-negatives.md ==");
