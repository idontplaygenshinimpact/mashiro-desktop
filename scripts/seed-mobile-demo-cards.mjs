// 在隔离库中准备 5 张"从桌面实际发布"的错题卡，用于真机录屏与验收。
// 路径与桌面完全一致：建题 → 判错(markChallengeWrong) → 出卡(getPublishableCard) → 发布(publish)
// 不碰真实备考库（MIANSHI_DB_PATH 指向临时目录）。
//
// 用法：node --import ./tests/protocol-guard.mjs --experimental-strip-types scripts/seed-mobile-demo-cards.mjs [输出数据库路径]
// 输出：打印 5 张卡的 ID/题面/来源，并把同步库落盘到指定路径（供 run:card-sync 直接复用）。
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const outDb = process.argv[2] || "data/mobile-demo.db";
const workDir = mkdtempSync(path.join(tmpdir(), "mashiro-seed-"));
process.env.MIANSHI_DB_PATH = path.join(workDir, "seed.db");
process.env.MIANSHI_TEST = "1";
process.env.MIANSHI_DATA_DIR = workDir;
process.env.MIANSHI_MCP_CONFIG = path.join(workDir, "mcp-empty.json");
process.env.KNOWLEDGE_TREES_FILE = path.join(workDir, "knowledge-trees.json");

try {
  const { db } = await import("../lib/db.mjs");
  const { review } = await import("../lib/review.mjs");
  const { markChallengeWrong } = await import("../lib/ai-career.mjs");
  const { CardSyncStore } = await import("../lib/card-sync.ts");

  // 8 道真实错题：8 股 + 算法，标题与复测题库对齐（决定参考答案与要点），来源写真实站点
  const seeds = [
    // 八股 5 道
    { id: "demo_promise_all", title: "Promise.all 失败语义", category: "手写题", source: "牛客 TOP101", desc: "Promise.all 中某 Promise reject 后其余任务怎样？如何全部收集结果？" },
    { id: "demo_eventloop", title: "微任务与宏任务的执行顺序", category: "概念题", source: "牛客 TOP101", desc: "一次事件循环 tick 中，同步代码、微任务、宏任务谁先谁后？" },
    { id: "demo_scope", title: "var/let 提升与暂时性死区", category: "概念题", source: "力扣", desc: "var 与 let 在提升行为上的区别？什么是 TDZ？" },
    { id: "demo_http_cache", title: "强缓存与协商缓存", category: "概念题", source: "掘金", desc: "强缓存与协商缓存分别由哪些响应头控制？命中后状态码有何不同？" },
    { id: "demo_url", title: "从输入 URL 到页面渲染", category: "概念题", source: "牛客 TOP101", desc: "从地址栏输入 URL 到页面显示，中间经历哪些关键阶段？" },
    // 算法 3 道（判错后同样出卡，短面试可覆盖）
    { id: "demo_two_sum", title: "两数之和", category: "算法题", source: "力扣", desc: "给定整数数组和目标值，返回和为目标值的两个数的下标。" },
    { id: "demo_reverse_list", title: "反转链表", category: "算法题", source: "力扣", desc: "反转一个单链表，要求空间复杂度 O(1)。" },
    { id: "demo_debounce", title: "手写防抖 debounce", category: "手写题", source: "牛客 TOP101", desc: "手写 debounce，说明与 throttle 的区别和适用场景。" },
  ];

  const insert = db.prepare(`INSERT INTO challenges
    (id,title,category,difficulty,frequency,time_limit,description,skeleton,test_code,source,done,wrong_count,created_at,mode)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const s of seeds) {
    db.prepare("DELETE FROM challenges WHERE id=?").run(s.id);
    insert.run(s.id, s.title, s.category, 3, 5, 30000, s.desc, "{}", "// demo", s.source, 0, 0, Date.now(), "core");
  }

  // 真实判错 → 自动建卡（answer 为空，由出卡时补全）
  for (const s of seeds) markChallengeWrong(s.id);

  const cards = [];
  for (const s of seeds) {
    const row = db.prepare("SELECT id FROM review_cards WHERE challenge_id=?").get(s.id);
    if (!row) throw new Error("判错未建卡：" + s.id);
    const publishable = review.getPublishableCard(String(row.id));
    if (!publishable) throw new Error("出卡失败：" + s.id);
    cards.push(publishable);
  }

  // 发布到独立的同步库（与 run:card-sync 共用格式）
  mkdirSync(path.dirname(path.resolve(outDb)), { recursive: true });
  const store = new CardSyncStore(path.resolve(outDb));
  const results = [];
  try {
    for (const card of cards) {
      const r = store.publish(card);
      results.push({ id: card.id, question: card.question, source: card.sourceId, status: r.status });
    }
  } finally {
    store.close();
  }

  console.log(`[seed] 已写入同步库：${path.resolve(outDb)}`);
  console.log("[seed] 5 张样卡：");
  results.forEach((r, i) => {
    console.log(`  ${i + 1}. ${r.id}`);
    console.log(`     题面：${r.question}`);
    console.log(`     来源：${r.source}`);
    console.log(`     状态：${r.status}`);
  });
  console.log("");
  console.log("[seed] 启动服务：");
  console.log(`  MIANSHI_CARD_SYNC_DB="${path.resolve(outDb)}" MIANSHI_CARD_SYNC_TOKEN=<32位以上凭据> npm run run:card-sync`);
} finally {
  try {
    const { db } = await import("../lib/db.mjs");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  } catch { /* ignore */ }
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
