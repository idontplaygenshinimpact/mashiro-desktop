// 知识库段落索引初始化（评测前置：knowledge_paragraphs 为空时运行）
// 用法：node --experimental-strip-types benchmark/init-kb-index.mjs
process.env.MIANSHI_DB_PATH = "D:\\mianshi-agent\\data\\mianshi.db";
const { indexStudyNotes, scheduleVectorBackfill, getParagraphStats } = await import("../lib/knowledge-base.ts");

console.log("== 1) 段落索引 ==");
const r = indexStudyNotes();
console.log("indexed:", JSON.stringify(r));
let s = getParagraphStats();
console.log("段落:", s.total, "文档:", s.docs, "追问段:", s.followups, "缺向量:", s.missingVectors);

if (s.missingVectors > 0) {
  console.log("== 2) 向量回填（bge-small-zh-v1.5 首次加载需下载模型，可能几分钟） ==");
  const task = scheduleVectorBackfill();
  if (task) {
    const done = await task;
    console.log("backfill:", JSON.stringify(done));
  } else {
    console.log("回填未启动（模型不可用？）");
  }
}
s = getParagraphStats();
console.log("最终：段落", s.total, "有向量", s.withVectors, "缺向量", s.missingVectors, "覆盖", (s.total ? (s.withVectors / s.total * 100).toFixed(1) : 0) + "%");
