// 生成全量逐文件审计报告：docs/Mashiro-全仓文件审计报告.md + 全量 CSV
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";

const audit = JSON.parse(readFileSync("data/p0-acceptance/repo-audit.json", "utf8"));
const cov = JSON.parse(readFileSync("data/p0-acceptance/repo-coverage.json", "utf8"));
const noTest = new Set(cov.noTest);
const orphans = new Set(cov.orphans);

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name).replace(/\\/g, "/");
    if (e.isDirectory()) {
      if (["node_modules", ".git", "output", "dist", "build", "release", ".cache"].includes(e.name)) continue;
      walk(p, out);
    } else if (/\.(ts|mjs|js|jsx|vue|html|css)$/.test(e.name)) out.push(p);
  }
  return out;
}
const allFiles = [];
for (const d of ["lib", "plugins", "desktop", "mobile", "scripts", "tests", "skills", "bin"]) allFiles.push(...walk(d));
for (const f of ["config.mjs", "mcp-server.mjs", "widget.mjs", "run.mjs", "discover.mjs", "probe-detail2.mjs"]) if (existsSync(f)) allFiles.push(f);

const firstComment = (p) => {
  const t = readFileSync(p, "utf8").split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ");
  return t.replace(/[|]/g, "\\|").slice(0, 70);
};

// 分类统计
const byDir = {};
for (const f of allFiles) {
  const k = f.includes("/") ? f.split("/")[0] : "(root)";
  byDir[k] = (byDir[k] || 0) + 1;
}

// 孤岛标签精确化（按真实可达路径）
const SCRIPT_ONLY = new Set(["lib/acm-bank.ts", "lib/eval-cost.ts", "lib/eval-scoring.ts", "lib/eval-summary.ts"]);
const TEST_ONLY = new Set(["lib/tts-gpt-sovits.ts"]);
const WORKER_CHAIN = new Set(["lib/speech.ts"]);
const DEAD = new Set(); // 2026-12-20 全量修复：lib/contracts/common.ts 已删除，当前无死代码孤岛

// lib 表
const libEntries = audit.lib.map((l) => {
  const file = l.file.replace(/\\/g, "/");
  const isNoTest = noTest.has(file);
  const isOrphan = orphans.has(file);
  let status = "✓";
  if (DEAD.has(file)) status = "❌死代码";
  else if (TEST_ONLY.has(file)) status = "⚠仅测试引用";
  else if (SCRIPT_ONLY.has(file)) status = "⚠仅脚本引用";
  else if (WORKER_CHAIN.has(file)) status = "⚠worker链";
  else if (isOrphan) status = "⚠孤岛";
  else if (isNoTest) status = "⚠无测试";
  return { ...l, file, status };
});
libEntries.sort((a, b) => a.file.localeCompare(b.file));

const routeNoUI = JSON.parse(readFileSync("data/p0-acceptance/route-noUI-classified.json", "utf8"));

function libTable() {
  const rows = libEntries.map((l) => `| \`${l.file}\` | ${l.lines} | ${l.exports} | ${l.prodReferrers} | ${l.testCount} | ${l.hasRoute ? "✓" : ""} | ${l.status} |`);
  return ["| 文件 | 行 | 导出 | 生产引用 | 测试文件 | 路由 | 判定 |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

const routeNoUITable = routeNoUI.map((r) => `| ${r.method} | \`${r.path}\` | ${r.kind} |`).join("\n");

const listFiles = (prefix) => allFiles.filter((f) => f.startsWith(prefix)).map((f) => {
  const st = statSync(f);
  return `| \`${f}\` | ${st.size} | ${firstComment(f)} |`;
}).join("\n");

const md = `# Mashiro 全仓逐文件审计报告

生成时间：${new Date().toISOString()} · 方式：静态扫描（零模型调用）
数据：\`data/p0-acceptance/repo-audit.json\`、\`repo-coverage.json\`、\`route-noUI-classified.json\`

## 一、总览

| 指标 | 数值 |
|---|---|
| 源码文件总数 | ${allFiles.length} |
| lib/*.ts（实现） | ${audit.lib.length} |
| lib/*.mjs（桶） | ${allFiles.filter(f => f.startsWith("lib/") && f.endsWith(".mjs")).length} |
| 路由条数 | ${audit.routes.length} |
| 测试文件 | ${audit.totals.tests} |
| lib 测试可达（传递） | ${cov.testCovered} / ${cov.totalLibTs} |
| lib 无测试（传递） | ${cov.noTest.length} |
| lib 孤岛（生产不可达） | ${cov.orphans.length} |
| 无 UI 调用方的路由 | ${audit.routeNoUI.length} |
| TODO/待办标记 | ${audit.todoHits.length} |

目录分布：${Object.entries(byDir).map(([k, v]) => `${k}=${v}`).join(" · ")}

## 二、关键发现（按严重度）

### 🟢 已修复（2026-12-20 全量修复）
1. **周回顾 UI 已接线** — 驾驶舱新增「周回顾」区块（\`panel.html #dashboard-weekly\` + \`panel-jobs.js loadWeeklyReview\`），调用 \`/api/weekly/review\` 渲染三项指标分子/分母与已练/仍漏答/已验证记录。
2. **候选题生成/写回闭环** — 就绪度面板新增「从岗位缺口生成候选题」按钮（\`/api/candidates/generate-from-gaps\`：题库匹配取测试断言作判据，无匹配自动拟写标待核对）；做题通过/未通过经 \`applyChallengeFeedback → writeBackByChallenge\` 自动写回原岗位考点。
3. **其余无 UI 入口** — 知识库接入段落索引统计/精排检索/追问转复习卡；复测弹窗接入作答记录详情（\`retest/detail\`）、关闭任务（\`retest/close\`）、回看项目追问（\`deepdive/back\`）；驾驶舱接入今日专注统计（\`focus/stats\`）；校招面板接入抓取岗位详情（\`jobs/fetch-details\`）。
4. **死代码/重复路由清理** — 删除 \`lib/contracts/common.ts/.mjs\`；移除重复路由 \`/api/knowledge/search\`、\`/api/agent/sessions\`、\`/api/expression/actions\`、\`/api/retest/learn\`、\`/api/candidates/upsert\`。
5. **保留为 API（非 UI 功能）** — \`/api/candidates/generate\`、\`/api/candidates/write-back\`：批量写入/手动写回的集成接口（UI 链路走 generate-from-gaps 与自动回流）。
6. **安全增强（2026-12-20）** — 安全事件哈希链 \`security_events\` + \`/api/security/report\` + 自检项；模型端点出境策略（\`MIANSHI_EGRESS_POLICY\`）与可选 PII 脱敏（\`MIANSHI_MASK_PII\`）；数据主体权利 \`/api/privacy/export\`、\`/api/privacy/clear\`；驾驶舱新增安全与审计块。
7. **产品问题修复（2026-12-20）** — 推荐曝光埋点 \`recommendation_events\`（v15，\`lib/recommendation-log.ts\`，周回顾指标①改为真实曝光分母，无数据时退回近似并标注）；判分校准集 \`data/calibration/judging-calibration.json\`（25 条人工标注）+ \`tests/judging-calibration.test.mjs\` 校准门禁；说明见 \`docs/Mashiro-产品问题与解决方法-20261220.md\`。

### 🟠 观察项
- **仅测试引用**：\`lib/tts-gpt-sovits.ts\`（客户端存在，未接入；README 已写实时 TTS 暂缓）。
- **已更正**：\`lib/data-detect.ts\` 并非孤岛——被 \`bin/mashiro-mcp.mjs\`（npm 包入口）引用并设置 \`MIANSHI_DATA_DIR\`，随后 \`import("../mcp-server.mjs")\`。README 的声称实质成立（入口是 bin 而非 mcp-server）。
- **路径加载 worker**（非孤岛）：\`lib/speech-worker.ts\`（\`new Worker(path)\`，desktop/main.ts:892）、\`lib/sandbox-worker.ts\`（sandbox-runner 按路径加载）。

### 🟡 低：无 UI 调用方路由 ${routeNoUI.length} 条（均为内部/自动化/框架/集成的 API 调用，无 DEAD 功能断点；分类见 §四）

### 无测试（传递覆盖不到，${cov.noTest.length} 个）
${cov.noTest.map((f) => `- \`${f}\``).join("\n")}

### 孤岛（生产不可达，${cov.orphans.length} 个）
${cov.orphans.map((f) => `- \`${f}\``).join("\n")}
> 说明：acm-bank 被 scripts/import-acm-bank.mjs 用；eval-* 被 scripts/bench*.mjs 用；speech 被 speech-worker（路径加载）用；tts-gpt-sovits 仅测试。

## 三、lib 逐文件表（${audit.lib.length} 个实现文件）

${libTable()}

## 四、无 UI 调用方的路由（${routeNoUI.length} 条）

| 方法 | 路径 | 分类 |
|---|---|---|
${routeNoUITable}

## 五、各目录文件清单

### plugins（${byDir.plugins || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("plugins/")}

### desktop（${byDir.desktop || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("desktop/")}

### mobile（${byDir.mobile || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("mobile/")}

### skills（${byDir.skills || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("skills/")}

### bin（${byDir.bin || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("bin/")}

### scripts（${byDir.scripts || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("scripts/")}

### tests（${byDir.tests || 0}）
| 文件 | 字节 | 首行说明 |
|---|---|---|
${listFiles("tests/")}

## 六、口径与限制

- 引用关系为静态 import/require 解析（含相对路径与 #lib 别名）；动态拼接的路径（如模板字符串）可能漏检。
- 测试可达为传递闭包：从 tests 出发沿 import 图可达即算覆盖，非行覆盖率。
- 路由调用方按 UI/desktop/main/preload/mobile/scripts 文本命中统计；可能因拼接字符串出现误判，已在 §四 逐条人工分类。
`;
writeFileSync("docs/Mashiro-全仓文件审计报告.md", md);

// 全量 CSV
const csv = ["path,lines,bytes,dir"].concat(allFiles.map((f) => `"${f}",${readFileSync(f, "utf8").split("\n").length},${statSync(f).size},"${f.includes("/") ? f.split("/")[0] : "(root)"}"`)).join("\n");
writeFileSync("data/p0-acceptance/repo-audit-files.csv", csv + "\n");
console.log("报告生成: docs/Mashiro-全仓文件审计报告.md；CSV: data/p0-acceptance/repo-audit-files.csv，文件数", allFiles.length);
