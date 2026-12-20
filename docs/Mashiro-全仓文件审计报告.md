# Mashiro 全仓逐文件审计报告

生成时间：2026-12-20T11:58:29.275Z · 方式：静态扫描（零模型调用）
数据：`data/p0-acceptance/repo-audit.json`、`repo-coverage.json`、`route-noUI-classified.json`

## 一、总览

| 指标 | 数值 |
|---|---|
| 源码文件总数 | 705 |
| lib/*.ts（实现） | 149 |
| lib/*.mjs（桶） | 80 |
| 路由条数 | 163 |
| 测试文件 | 215 |
| lib 测试可达（传递） | 143 / 149 |
| lib 无测试（传递） | 6 |
| lib 孤岛（生产不可达） | 6 |
| 无 UI 调用方的路由 | 9 |
| TODO/待办标记 | 165 |

目录分布：lib=229 · plugins=42 · desktop=81 · mobile=10 · scripts=100 · tests=223 · skills=9 · bin=5 · (root)=6

## 二、关键发现（按严重度）

### 🟢 已修复（2026-12-20 全量修复）
1. **周回顾 UI 已接线** — 驾驶舱新增「周回顾」区块（`panel.html #dashboard-weekly` + `panel-jobs.js loadWeeklyReview`），调用 `/api/weekly/review` 渲染三项指标分子/分母与已练/仍漏答/已验证记录。
2. **候选题生成/写回闭环** — 就绪度面板新增「从岗位缺口生成候选题」按钮（`/api/candidates/generate-from-gaps`：题库匹配取测试断言作判据，无匹配自动拟写标待核对）；做题通过/未通过经 `applyChallengeFeedback → writeBackByChallenge` 自动写回原岗位考点。
3. **其余无 UI 入口** — 知识库接入段落索引统计/精排检索/追问转复习卡；复测弹窗接入作答记录详情（`retest/detail`）、关闭任务（`retest/close`）、回看项目追问（`deepdive/back`）；驾驶舱接入今日专注统计（`focus/stats`）；校招面板接入抓取岗位详情（`jobs/fetch-details`）。
4. **死代码/重复路由清理** — 删除 `lib/contracts/common.ts/.mjs`；移除重复路由 `/api/knowledge/search`、`/api/agent/sessions`、`/api/expression/actions`、`/api/retest/learn`、`/api/candidates/upsert`。
5. **保留为 API（非 UI 功能）** — `/api/candidates/generate`、`/api/candidates/write-back`：批量写入/手动写回的集成接口（UI 链路走 generate-from-gaps 与自动回流）。
6. **安全增强（2026-12-20）** — 安全事件哈希链 `security_events` + `/api/security/report` + 自检项；模型端点出境策略（`MIANSHI_EGRESS_POLICY`）与可选 PII 脱敏（`MIANSHI_MASK_PII`）；数据主体权利 `/api/privacy/export`、`/api/privacy/clear`；驾驶舱新增安全与审计块。
7. **产品问题修复（2026-12-20）** — 推荐曝光埋点 `recommendation_events`（v15，`lib/recommendation-log.ts`，周回顾指标①改为真实曝光分母，无数据时退回近似并标注）；判分校准集 `data/calibration/judging-calibration.json`（25 条人工标注）+ `tests/judging-calibration.test.mjs` 校准门禁；说明见 `docs/Mashiro-产品问题与解决方法-20261220.md`。

### 🟠 观察项
- **仅测试引用**：`lib/tts-gpt-sovits.ts`（客户端存在，未接入；README 已写实时 TTS 暂缓）。
- **已更正**：`lib/data-detect.ts` 并非孤岛——被 `bin/mashiro-mcp.mjs`（npm 包入口）引用并设置 `MIANSHI_DATA_DIR`，随后 `import("../mcp-server.mjs")`。README 的声称实质成立（入口是 bin 而非 mcp-server）。
- **路径加载 worker**（非孤岛）：`lib/speech-worker.ts`（`new Worker(path)`，desktop/main.ts:892）、`lib/sandbox-worker.ts`（sandbox-runner 按路径加载）。

### 🟡 低：无 UI 调用方路由 9 条（均为内部/自动化/框架/集成的 API 调用，无 DEAD 功能断点；分类见 §四）

### 无测试（传递覆盖不到，6 个）
- `lib/context-providers.ts`
- `lib/log-rotate.ts`
- `lib/music.ts`
- `lib/sandbox-worker.ts`
- `lib/skill-constants.ts`
- `lib/speech-worker.ts`

### 孤岛（生产不可达，6 个）
- `lib/acm-bank.ts`
- `lib/eval-cost.ts`
- `lib/eval-scoring.ts`
- `lib/eval-summary.ts`
- `lib/speech.ts`
- `lib/tts-gpt-sovits.ts`
> 说明：acm-bank 被 scripts/import-acm-bank.mjs 用；eval-* 被 scripts/bench*.mjs 用；speech 被 speech-worker（路径加载）用；tts-gpt-sovits 仅测试。

## 三、lib 逐文件表（149 个实现文件）

| 文件 | 行 | 导出 | 生产引用 | 测试文件 | 路由 | 判定 |
|---|---|---|---|---|---|---|
| `lib/acm-bank.ts` | 197 | 2 | 2 | 1 |  | ⚠仅脚本引用 |
| `lib/acm-statement.ts` | 88 | 4 | 1 | 1 |  | ✓ |
| `lib/adapters/agent-watcher.ts` | 614 | 24 | 3 | 1 |  | ✓ |
| `lib/adapters/cc-watcher.ts` | 206 | 8 | 3 | 1 |  | ✓ |
| `lib/agent-timeline.ts` | 553 | 15 | 3 | 2 |  | ✓ |
| `lib/agent.ts` | 886 | 1 | 10 | 13 |  | ✓ |
| `lib/ai-career.ts` | 263 | 15 | 13 | 14 | ✓ | ✓ |
| `lib/ai-compact.ts` | 129 | 6 | 3 | 1 |  | ✓ |
| `lib/ai.ts` | 837 | 17 | 16 | 21 |  | ✓ |
| `lib/ask-user.ts` | 110 | 8 | 2 | 1 |  | ✓ |
| `lib/atomic-json.ts` | 30 | 2 | 5 | 1 |  | ✓ |
| `lib/autonomy.ts` | 222 | 6 | 2 | 2 |  | ✓ |
| `lib/backup.ts` | 256 | 13 | 4 | 2 |  | ✓ |
| `lib/card-source.ts` | 36 | 2 | 3 | 1 |  | ✓ |
| `lib/card-sync-reflow.ts` | 214 | 7 | 3 | 3 |  | ✓ |
| `lib/card-sync-retest.ts` | 176 | 7 | 1 | 1 |  | ✓ |
| `lib/card-sync-server.ts` | 207 | 1 | 2 | 5 |  | ✓ |
| `lib/card-sync-tls.ts` | 194 | 11 | 3 | 2 |  | ✓ |
| `lib/card-sync.ts` | 187 | 5 | 6 | 9 |  | ✓ |
| `lib/career.ts` | 269 | 12 | 19 | 17 | ✓ | ✓ |
| `lib/chrome-cookies.ts` | 133 | 3 | 1 | 1 |  | ✓ |
| `lib/context-meter.ts` | 40 | 3 | 2 | 1 |  | ✓ |
| `lib/context-providers.ts` | 200 | 6 | 2 | 0 |  | ⚠无测试 |
| `lib/contracts/candidates.ts` | 91 | 14 | 4 | 2 |  | ✓ |
| `lib/contracts/chat.ts` | 51 | 7 | 2 | 3 |  | ✓ |
| `lib/contracts/interview.ts` | 29 | 4 | 9 | 12 | ✓ | ✓ |
| `lib/contracts/misc.ts` | 46 | 6 | 6 | 2 |  | ✓ |
| `lib/contracts/practice.ts` | 11 | 1 | 4 | 11 |  | ✓ |
| `lib/contracts/retest.ts` | 99 | 17 | 10 | 6 | ✓ | ✓ |
| `lib/contracts/review.ts` | 88 | 9 | 27 | 28 | ✓ | ✓ |
| `lib/contracts/sse.ts` | 70 | 13 | 5 | 3 |  | ✓ |
| `lib/contracts/study.ts` | 26 | 3 | 30 | 25 | ✓ | ✓ |
| `lib/contracts/weekly.ts` | 28 | 4 | 4 | 3 |  | ✓ |
| `lib/data-detect.ts` | 53 | 3 | 0 | 1 |  | ✓ |
| `lib/date-utils.ts` | 23 | 2 | 11 | 1 |  | ✓ |
| `lib/db.ts` | 694 | 7 | 68 | 79 | ✓ | ✓ |
| `lib/dreaming.ts` | 305 | 8 | 2 | 1 |  | ✓ |
| `lib/edge-session.ts` | 286 | 5 | 2 | 0 |  | ✓ |
| `lib/egress-policy.ts` | 95 | 7 | 2 | 1 |  | ✓ |
| `lib/electron-permission-policy.ts` | 47 | 3 | 1 | 1 |  | ✓ |
| `lib/emotions.ts` | 40 | 2 | 2 | 1 |  | ✓ |
| `lib/eval-cost.ts` | 91 | 5 | 2 | 1 |  | ⚠仅脚本引用 |
| `lib/eval-scoring.ts` | 132 | 11 | 2 | 1 |  | ⚠仅脚本引用 |
| `lib/eval-summary.ts` | 74 | 5 | 6 | 1 |  | ⚠仅脚本引用 |
| `lib/events.ts` | 145 | 12 | 10 | 20 |  | ✓ |
| `lib/fetch-page.ts` | 608 | 19 | 17 | 2 |  | ✓ |
| `lib/focus.ts` | 414 | 21 | 8 | 5 | ✓ | ✓ |
| `lib/followup-cache.ts` | 168 | 10 | 4 | 1 | ✓ | ✓ |
| `lib/greeting.ts` | 129 | 7 | 2 | 1 |  | ✓ |
| `lib/hooks.ts` | 52 | 4 | 4 | 4 |  | ✓ |
| `lib/interview-agent.ts` | 135 | 7 | 3 | 0 |  | ✓ |
| `lib/interview-config.ts` | 45 | 8 | 2 | 0 |  | ✓ |
| `lib/interview-focus.ts` | 80 | 1 | 2 | 1 |  | ✓ |
| `lib/interview-scoring.ts` | 135 | 10 | 1 | 1 |  | ✓ |
| `lib/interview-session.ts` | 562 | 11 | 2 | 1 |  | ✓ |
| `lib/interview-start.ts` | 217 | 3 | 1 | 0 |  | ✓ |
| `lib/job-collect.ts` | 320 | 13 | 2 | 1 |  | ✓ |
| `lib/job-match.ts` | 217 | 12 | 10 | 2 | ✓ | ✓ |
| `lib/job-platforms.ts` | 232 | 12 | 3 | 2 | ✓ | ✓ |
| `lib/job-reminders.ts` | 70 | 2 | 2 | 1 |  | ✓ |
| `lib/jobs.ts` | 336 | 17 | 12 | 4 | ✓ | ✓ |
| `lib/knowledge-base.ts` | 450 | 15 | 3 | 1 | ✓ | ✓ |
| `lib/knowledge.ts` | 363 | 21 | 13 | 5 |  | ✓ |
| `lib/lane.ts` | 56 | 3 | 1 | 1 |  | ✓ |
| `lib/learning-plan.ts` | 334 | 10 | 11 | 2 |  | ✓ |
| `lib/learning.ts` | 221 | 10 | 2 | 3 | ✓ | ✓ |
| `lib/llm.ts` | 580 | 17 | 37 | 9 |  | ✓ |
| `lib/log-rotate.ts` | 25 | 1 | 2 | 0 |  | ⚠无测试 |
| `lib/loop.ts` | 461 | 12 | 3 | 3 | ✓ | ✓ |
| `lib/mail.ts` | 562 | 22 | 9 | 2 | ✓ | ✓ |
| `lib/mascot-models.ts` | 81 | 4 | 1 | 1 |  | ✓ |
| `lib/match-utils.ts` | 72 | 6 | 5 | 1 |  | ✓ |
| `lib/mcp-client.ts` | 162 | 6 | 3 | 1 |  | ✓ |
| `lib/mcp-gate.ts` | 97 | 7 | 1 | 3 |  | ✓ |
| `lib/memory.ts` | 660 | 9 | 35 | 32 | ✓ | ✓ |
| `lib/music.ts` | 171 | 12 | 1 | 1 |  | ⚠无测试 |
| `lib/oj.ts` | 321 | 15 | 7 | 9 | ✓ | ✓ |
| `lib/output-import.ts` | 45 | 1 | 1 | 1 |  | ✓ |
| `lib/patrol.ts` | 411 | 9 | 2 | 2 |  | ✓ |
| `lib/permission.ts` | 148 | 9 | 5 | 4 |  | ✓ |
| `lib/personal-projects.ts` | 398 | 9 | 9 | 5 | ✓ | ✓ |
| `lib/pii-mask.ts` | 45 | 3 | 3 | 1 |  | ✓ |
| `lib/pipeline.ts` | 78 | 5 | 1 | 2 |  | ✓ |
| `lib/platform-accounts.ts` | 133 | 10 | 3 | 2 |  | ✓ |
| `lib/platforms/boss.ts` | 296 | 12 | 2 | 1 |  | ✓ |
| `lib/plugin-admin.ts` | 192 | 16 | 2 | 1 |  | ✓ |
| `lib/plugin-loader.ts` | 126 | 8 | 1 | 2 |  | ✓ |
| `lib/practice-next.ts` | 168 | 3 | 2 | 3 |  | ✓ |
| `lib/privacy-center.ts` | 84 | 5 | 2 | 1 | ✓ | ✓ |
| `lib/project-deep-dive.ts` | 402 | 14 | 3 | 1 | ✓ | ✓ |
| `lib/project-evidence.ts` | 291 | 12 | 4 | 3 |  | ✓ |
| `lib/prompt-guard.ts` | 97 | 6 | 26 | 1 | ✓ | ✓ |
| `lib/question-candidates.ts` | 317 | 16 | 5 | 1 | ✓ | ✓ |
| `lib/quiz.ts` | 252 | 10 | 2 | 1 | ✓ | ✓ |
| `lib/rag.ts` | 505 | 11 | 8 | 5 |  | ✓ |
| `lib/readiness.ts` | 1841 | 98 | 6 | 10 | ✓ | ✓ |
| `lib/recommend.ts` | 38 | 2 | 1 | 2 |  | ✓ |
| `lib/recommendation-log.ts` | 70 | 4 | 2 | 1 | ✓ | ✓ |
| `lib/repo-analyze.ts` | 345 | 25 | 3 | 1 |  | ✓ |
| `lib/retest.ts` | 432 | 22 | 10 | 6 | ✓ | ✓ |
| `lib/review.ts` | 699 | 4 | 27 | 28 | ✓ | ✓ |
| `lib/routes/contract.ts` | 193 | 11 | 14 | 4 |  | ✓ |
| `lib/routes/core.ts` | 700 | 3 | 2 | 11 |  | ✓ |
| `lib/routes/router.ts` | 65 | 5 | 24 | 24 |  | ✓ |
| `lib/rss.ts` | 293 | 16 | 5 | 1 | ✓ | ✓ |
| `lib/sandbox-runner.ts` | 86 | 3 | 1 | 1 |  | ✓ |
| `lib/sandbox-worker.ts` | 227 | 0 | 0 | 0 |  | ⚠无测试 |
| `lib/scenarios.ts` | 112 | 7 | 2 | 1 |  | ✓ |
| `lib/scheduler.ts` | 406 | 12 | 2 | 1 |  | ✓ |
| `lib/scoring-rubric.ts` | 402 | 16 | 4 | 3 |  | ✓ |
| `lib/security-events.ts` | 188 | 11 | 8 | 3 | ✓ | ✓ |
| `lib/self-check.ts` | 264 | 7 | 3 | 2 | ✓ | ✓ |
| `lib/short-interview.ts` | 376 | 8 | 1 | 3 |  | ✓ |
| `lib/similarity.ts` | 250 | 18 | 6 | 1 |  | ✓ |
| `lib/skill-constants.ts` | 8 | 2 | 2 | 0 |  | ⚠无测试 |
| `lib/skills.ts` | 297 | 19 | 4 | 7 |  | ✓ |
| `lib/speech-worker.ts` | 47 | 0 | 0 | 0 |  | ⚠无测试 |
| `lib/speech.ts` | 349 | 6 | 2 | 6 |  | ⚠worker链 |
| `lib/study-files.ts` | 70 | 5 | 10 | 2 |  | ✓ |
| `lib/study-groups.ts` | 164 | 7 | 5 | 1 |  | ✓ |
| `lib/study-notes-learn.ts` | 116 | 6 | 2 | 1 |  | ✓ |
| `lib/study-plan.ts` | 419 | 10 | 3 | 0 |  | ✓ |
| `lib/study-review.ts` | 154 | 4 | 2 | 1 |  | ✓ |
| `lib/study-store.ts` | 101 | 5 | 2 | 2 |  | ✓ |
| `lib/study-topic.ts` | 39 | 2 | 3 | 2 |  | ✓ |
| `lib/subagent-tools.ts` | 206 | 11 | 1 | 1 |  | ✓ |
| `lib/subagent.ts` | 141 | 4 | 7 | 2 |  | ✓ |
| `lib/text-utils.ts` | 37 | 4 | 10 | 0 |  | ✓ |
| `lib/today-brief.ts` | 111 | 4 | 3 | 4 |  | ✓ |
| `lib/todo.ts` | 211 | 15 | 5 | 3 | ✓ | ✓ |
| `lib/tool-policy.ts` | 266 | 9 | 1 | 1 |  | ✓ |
| `lib/tools/exec-tools.ts` | 294 | 15 | 1 | 0 |  | ✓ |
| `lib/tools/exec-utils.ts` | 77 | 3 | 3 | 1 |  | ✓ |
| `lib/tools/impl-interview.ts` | 129 | 4 | 1 | 0 |  | ✓ |
| `lib/tools/impl-memory.ts` | 56 | 3 | 2 | 0 |  | ✓ |
| `lib/tools/impl-misc.ts` | 45 | 2 | 2 | 1 |  | ✓ |
| `lib/tools/impl-search.ts` | 358 | 4 | 3 | 1 |  | ✓ |
| `lib/tools/impl-study.ts` | 188 | 6 | 2 | 1 |  | ✓ |
| `lib/tools/mcp.ts` | 66 | 3 | 3 | 4 |  | ✓ |
| `lib/tools/schemas.ts` | 580 | 3 | 2 | 0 |  | ✓ |
| `lib/trace.ts` | 249 | 16 | 11 | 7 |  | ✓ |
| `lib/tts-gpt-sovits.ts` | 64 | 3 | 0 | 1 |  | ⚠仅测试引用 |
| `lib/types.d.ts` | 96 | 9 | 6 | 0 |  | ✓ |
| `lib/web-search.ts` | 182 | 4 | 3 | 2 |  | ✓ |
| `lib/weekly-review.ts` | 157 | 6 | 3 | 2 | ✓ | ✓ |
| `lib/widget-auth.ts` | 143 | 9 | 1 | 1 |  | ✓ |
| `lib/widget-core.ts` | 255 | 15 | 16 | 2 | ✓ | ✓ |
| `lib/win-toast.ts` | 30 | 2 | 1 | 1 |  | ✓ |
| `lib/zhenti.ts` | 436 | 16 | 6 | 1 | ✓ | ✓ |

## 四、无 UI 调用方的路由（9 条）

| 方法 | 路径 | 分类 |
|---|---|---|
| POST | `/api/candidates/write-back` | CALLED |
| (handler) | `/api/jobs/daily-collect` | CALLED |
| POST | `/api/platforms/search` | CALLED(拼接) |
| POST | `/api/platforms/apply` | CALLED(拼接) |
| POST | `/api/challenges/mark-wrong` | CALLED |
| (handler) | `/api/oj/progress` | CALLED |
| GET | `/api/privacy/export` | CALLED |
| POST | `/api/privacy/clear` | CALLED |
| POST | `/api/review/add` | CALLED |

## 五、各目录文件清单

### plugins（42）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `plugins/job-hunter/routes/candidates.mjs` | 33 | export * from "./candidates.ts";  |
| `plugins/job-hunter/routes/candidates.ts` | 2104 | // 岗位缺口候选题域路由（P1） // 链路：岗位缺口 → 候选问题（来源/原句/判据）→ 查看依据 → 纳入练习 → 作答 → 结果写回 |
| `plugins/job-hunter/routes/deepdive.mjs` | 31 | export * from "./deepdive.ts";  |
| `plugins/job-hunter/routes/deepdive.ts` | 9667 | // 项目深挖训练路由（工单「仓库证据与项目拷打」交付三） // 链路：简历描述 + 文档证据 → 三层追问（实现/异常/证明）→ 逐层作答 |
| `plugins/job-hunter/routes/focus.mjs` | 107 | // focus 域路由（实现已迁至 focus.ts，此处仅保留同名薄桶） export * from "./focus.ts";  |
| `plugins/job-hunter/routes/focus.ts` | 4948 | // focus 域路由（纵向拆分：/api/focus* 从 widget.mjs 迁出） import { readBody } fro |
| `plugins/job-hunter/routes/interview.mjs` | 119 | // interview 域路由（实现已迁至 interview.ts，此处仅保留同名薄桶） export * from "./interv |
| `plugins/job-hunter/routes/interview.ts` | 5833 | // 模拟面试域路由（纵向拆分：/api/interview/* 从 widget.mjs 迁出） import * as intervie |
| `plugins/job-hunter/routes/jobs.mjs` | 104 | // jobs 域路由（实现已迁至 jobs.ts，此处仅保留同名薄桶） export * from "./jobs.ts";  |
| `plugins/job-hunter/routes/jobs.ts` | 12683 | // jobs 域路由（纵向拆分：/api/jobs* 从 widget.mjs 迁出） import { readBody } from  |
| `plugins/job-hunter/routes/kb.mjs` | 98 | // kb 域路由（实现已迁至 kb.ts，此处仅保留同名薄桶） export * from "./kb.ts";  |
| `plugins/job-hunter/routes/kb.ts` | 19556 | // 知识库域路由（纵向拆分：原 widget.mjs /api/knowledge/*、/api/learning/*、/api/care |
| `plugins/job-hunter/routes/mail.mjs` | 104 | // mail 域路由（实现已迁至 mail.ts，此处仅保留同名薄桶） export * from "./mail.ts";  |
| `plugins/job-hunter/routes/mail.ts` | 3285 | // mail 域路由（纵向拆分：/api/mail* 从 widget.mjs 迁出） import { readBody } from  |
| `plugins/job-hunter/routes/misc.mjs` | 104 | // misc 域路由（实现已迁至 misc.ts，此处仅保留同名薄桶） export * from "./misc.ts";  |
| `plugins/job-hunter/routes/misc.ts` | 41525 | // 杂项域路由（纵向拆分：对话历史/上下文计量/待办/闭环建议/问候语/自检/招聘平台/技能/专注目标/驾驶舱/提问） import {  |
| `plugins/job-hunter/routes/oj.mjs` | 98 | // oj 域路由（实现已迁至 oj.ts，此处仅保留同名薄桶） export * from "./oj.ts";  |
| `plugins/job-hunter/routes/oj.ts` | 3658 | // oj 域路由（纵向拆分：/api/oj* 从 widget.mjs 迁出） import * as ojApi from "#lib/ |
| `plugins/job-hunter/routes/practice.mjs` | 116 | // practice 域路由（实现已迁至 practice.ts，此处仅保留同名薄桶） export * from "./practice |
| `plugins/job-hunter/routes/practice.ts` | 14875 | // 题库域路由（纵向拆分：原 widget.mjs /api/challenges/*、/api/oj/mark-done、/api/oj |
| `plugins/job-hunter/routes/privacy.mjs` | 30 | export * from "./privacy.ts";  |
| `plugins/job-hunter/routes/privacy.ts` | 1690 | // 隐私/数据主体权利路由：导出个人业务数据 + 按范围清除（必须显式 confirm="DELETE"） import { readBo |
| `plugins/job-hunter/routes/readiness.mjs` | 429 | // 全量 TS 升级工单阶段 4（插件）：routes/readiness.mjs → .ts 后保留的一行桶 // 为什么必须有：plu |
| `plugins/job-hunter/routes/readiness.ts` | 24010 | // 就绪度域路由（纵向拆分：/api/readiness/* 归本域） // 设计：docs/迭代设计-目标岗位就绪度闭环.md 第 3  |
| `plugins/job-hunter/routes/retest.mjs` | 29 | export * from "./retest.ts";  |
| `plugins/job-hunter/routes/retest.ts` | 4462 | // 定点复测域路由（Spring 迭代） // 链路：面试复盘 → ensure → 学 → learn（隔天）→ 首页 due → an |
| `plugins/job-hunter/routes/review.mjs` | 110 | // review 域路由（实现已迁至 review.ts，此处仅保留同名薄桶） export * from "./review.ts";  |
| `plugins/job-hunter/routes/review.ts` | 14213 | // 复习域路由（纵向拆分：原 widget.mjs /api/review/*） // 依赖：lib/review.mjs（FSRS 调度 |
| `plugins/job-hunter/routes/rss.mjs` | 101 | // rss 域路由（实现已迁至 rss.ts，此处仅保留同名薄桶） export * from "./rss.ts";  |
| `plugins/job-hunter/routes/rss.ts` | 2761 | // rss 域路由（纵向拆分：/api/rss* 从 widget.mjs 迁出） import { readBody } from "# |
| `plugins/job-hunter/routes/security.mjs` | 31 | export * from "./security.ts";  |
| `plugins/job-hunter/routes/security.ts` | 1075 | // 安全域路由：安全事件汇总报告（哈希链完整性 + 近 N 天事件统计 + 最近事件，全部脱敏） import * as security |
| `plugins/job-hunter/routes/study.mjs` | 107 | // study 域路由（实现已迁至 study.ts，此处仅保留同名薄桶） export * from "./study.ts";  |
| `plugins/job-hunter/routes/study.ts` | 50889 | // 学习清单域路由（纵向拆分：/api/study-* 从 widget.mjs 迁出） // 依赖注入：corsOrigin（SSE 跨 |
| `plugins/job-hunter/routes/weekly.mjs` | 29 | export * from "./weekly.ts";  |
| `plugins/job-hunter/routes/weekly.ts` | 639 | // 周回顾域路由（P2）：三项有分母的闭环指标 + 已练/仍漏答/已验证记录入口。规则统计，不调模型。 import { withCont |
| `plugins/job-hunter/routes/zhenti.mjs` | 110 | // zhenti 域路由（实现已迁至 zhenti.ts，此处仅保留同名薄桶） export * from "./zhenti.ts";  |
| `plugins/job-hunter/routes/zhenti.ts` | 5363 | // zhenti 域路由（纵向拆分：/api/zhenti* 从 widget.mjs 迁出） import { readBody } f |
| `plugins/job-hunter/server.mjs` | 361 | // 全量 TS 升级工单阶段 4（插件）：plugins/job-hunter/server.mjs → .ts 后保留的一行桶 // 原 |
| `plugins/job-hunter/server.ts` | 4393 | // plugins/job-hunter/server.ts —— 面试陪练插件入口 // 协议：导出 register(api)，api |
| `plugins/plugin-template/server.mjs` | 153 | // 示例插件 server（实现已迁至 server.ts，此处仅保留同名薄桶——manifest.server 路径约定不变） expo |
| `plugins/plugin-template/server.ts` | 4676 | // 示例插件 server（协议即文档——新插件照抄本文件） // 演示 4 个注册点： // 1) API 路由（router）：GET |

### desktop（81）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `desktop/foreground.mjs` | 120 | // 前台窗口检测（实现已迁至 foreground.ts，此处仅保留同名薄桶） export * from "./foreground.t |
| `desktop/foreground.ts` | 5264 | // 前台窗口检测（koffi FFI 直调 Win32，毫秒级，替代慢速 PowerShell） // 全量 TS 升级工单阶段 4（桌面 |
| `desktop/kanban-api.d.ts` | 6077 | // 真白面板 API 类型声明（Phase 2 §3.5）：preload 桥接的全量签名，renderer 侧 import type  |
| `desktop/lib/companion-poller.ts` | 6350 | // 桌宠伴侣表达轮询器（Phase 事件驱动内核 W1） // 独立模块（依赖注入）：2s 轻轮询 widget /api/pet-eve |
| `desktop/lib/restart.ts` | 3339 | // desktop/lib/restart.ts —— 桌宠重启设施（纵向拆分：从 desktop/main.mjs 迁出） // 渲染层 |
| `desktop/lib/widget-server.mjs` | 134 | // 后端 widget 服务守护（实现已迁至 widget-server.ts，此处仅保留同名薄桶） export * from "./w |
| `desktop/lib/widget-server.ts` | 6927 | // desktop/lib/widget-server.mjs —— 后端 widget 服务守护（纵向拆分：从 desktop/main |
| `desktop/lib/window-state.ts` | 2579 | // desktop/lib/window-state.ts —— 窗口位置持久化（纵向拆分：从 desktop/main.mjs 迁出）  |
| `desktop/main.mjs` | 350 | // 看板娘 Electron 主进程（实现已迁至 main.ts，此处仅保留同名薄桶） // 全量 TS 升级工单阶段 4（桌面）：实现迁 |
| `desktop/main.ts` | 88247 | // 看板娘 Electron 主进程 // 透明无边框窗口 + 置顶 + 拖拽 + 系统托盘 // 全量 TS 升级工单阶段 4（桌面）： |
| `desktop/preload.js` | 11432 | // preload：安全桥接 IPC // Phase 2 §3.5：类型契约（kanban-api.d.ts 声明全量 API；chec |
| `desktop/renderer/api-client.mjs` | 264 | // 全量 TS 升级工单阶段 4：desktop/renderer/api-client.mjs → .ts 后保留的一行桶（Vite 子 |
| `desktop/renderer/api-client.ts` | 3154 | // 渲染层统一 API client（Phase 2 §3.5）：收编 120 处硬编码 8899 直连的基址单一来源。 // 用法：ap |
| `desktop/renderer/app.bundle.js` | 1160358 | var __create = Object.create; var __defProp = Object.defineProperty; v |
| `desktop/renderer/app.js` | 14482 | // 桌宠渲染层（精简版）：Live2D 真白 + 气泡 + 点击开面板 + 部位反应 + 时间问候 // 学习清单/对话/爬取/模拟面试全 |
| `desktop/renderer/error-text.mjs` | 97 | // 桶（全量 TS 迁移兼容层）：实现在 error-text.ts export * from "./error-text.ts";  |
| `desktop/renderer/error-text.ts` | 2307 | // 产品化 P0-4：错误文案脱水（前端上屏前的最后一道防线） // 背景：后端契约层 catch(e) 会把 `String(e.mes |
| `desktop/renderer/index.html` | 1634 | <!DOCTYPE html> <html lang="zh-CN"> <head> |
| `desktop/renderer/lib/live2d.min.js` | 129056 |  (function(){var j=true;function aa(){if(j){return;}this._$MT=null;thi |
| `desktop/renderer/panel-chat.js` | 49732 | // 真白面板 · 对话/产出/杂项域（纵向拆分） /* exported checkServiceVersion, loadMascotM |
| `desktop/renderer/panel-core.js` | 52117 | // 真白面板 · 核心（纵向拆分：desktop/renderer/panel.js → 5 个文件，普通 script 按序加载共享全局 |
| `desktop/renderer/panel-jobs.js` | 96024 | // 真白面板 · 求职/设置域（纵向拆分） /* exported loadLoop, loadLoopBar, loadTodayBar |
| `desktop/renderer/panel-react/index.html` | 613 | <!DOCTYPE html> <html lang="zh-CN"> <head> |
| `desktop/renderer/panel-react/public/mic-worklet.js` | 575 | /* global AudioWorkletProcessor, registerProcessor */ // 麦克风采集 AudioWo |
| `desktop/renderer/panel-react/src/api.js` | 621 | // React 版面板的数据入口（前端三态并行展示工单任务 2） // 复用渲染层统一 client（api-client.mjs）：端口 |
| `desktop/renderer/panel-react/src/main.jsx` | 3528 | // React 版面板入口（渲染层可替换性验证）：同一 preload IPC 桥（window.kanban），只换渲染层 // 入口参 |
| `desktop/renderer/panel-react/src/markdown.js` | 1957 | // 轻量 Markdown 渲染（React 版复盘报告用；对齐原生 renderMd 的核心子集） // 安全性：先 esc 全部 HT |
| `desktop/renderer/panel-react/src/panel.jsx` | 26917 | // React 版模拟面试面板（渲染层可替换性验证的核心交互） // 全部交互经 window.kanban IPC 桥（同一 prelo |
| `desktop/renderer/panel-react/src/panel.test.jsx` | 4141 | // React 版模拟面试面板测试（Vitest + Testing Library） // mock window.kanban IPC |
| `desktop/renderer/panel-react/src/score.jsx` | 3497 | // 五维评分可视化：评分条 + SVG 雷达图（React 版模拟面试） // 框架特色展示工单任务 2②：雷达图几何计算 useMemo |
| `desktop/renderer/panel-react/src/tabs/Chat.jsx` | 9850 | // React 版对话 Tab（前端三态并行展示工单任务 2 · S4：会话列表 + 消息流 + 流式发送 + 工具事件展示） // 同一 |
| `desktop/renderer/panel-react/src/tabs/Crawl.jsx` | 7390 | // React 版爬取 Tab（前端三态并行展示工单任务 2 · S2②：表单/工具栏 + 进度 + 产出列表 + 今日推荐 + 运行监控 |
| `desktop/renderer/panel-react/src/tabs/Dashboard.jsx` | 8004 | // React 版求职驾驶舱（前端三态并行展示工单任务 2 · S1 数据展示型 Tab） // 同一数据源 /api/dashboard |
| `desktop/renderer/panel-react/src/tabs/Jobs.jsx` | 11210 | // React 版校招 Tab（前端三态并行展示工单任务 2 · S3：岗位列表 + 筛选 + 投递状态） // 同一数据源与路由（与原  |
| `desktop/renderer/panel-react/src/tabs/Kb.jsx` | 6331 | // React 版本地知识库（前端三态并行展示工单任务 2 · S1 数据展示型 Tab） // 同一数据源 /api/knowledge |
| `desktop/renderer/panel-react/src/tabs/Practice.jsx` | 22108 | // React 版「专项练习」（手写/算法题库 + CodeMirror 6 判题编辑器） // 前端三态 CodeMirror 6 升级 |
| `desktop/renderer/panel-react/src/tabs/ReadinessTab.jsx` | 36349 | // ⚛️ React 版「就绪度」面板（迭代：目标岗位驱动的就绪度闭环） // 数据源：与原生版 panel-readiness.js 完 |
| `desktop/renderer/panel-react/src/tabs/Review.jsx` | 6333 | // React 版复习卡（前端三态并行展示工单任务 2 收尾：补全三态矩阵最后一格——review 此前只有 Vue 版） // 同一 I |
| `desktop/renderer/panel-react/src/tabs/Study.jsx` | 10994 | // React 版学习清单（前端三态并行展示工单任务 2 · S2①：列表 + 勾选 + 状态流分组 + 搜索过滤） // 同一 IPC  |
| `desktop/renderer/panel-react/vite.config.js` | 779 | // 独立 Vite 项目（React 版模拟面试面板） // 生产构建：vite build → dist/（固定产物名 react-pa |
| `desktop/renderer/panel-readiness.js` | 91779 | // 真白面板 · 目标岗位就绪度域（迭代：目标岗位驱动的就绪度闭环；纵向拆分第 6 个面板模块） /* exported loadRead |
| `desktop/renderer/panel-rest.js` | 95359 | // 真白面板 · 个人/题库/专注/初始化域（纵向拆分） /* exported gotoChallenge */ // 跨文件共享全局（ |
| `desktop/renderer/panel-state.js` | 4356 | // 原生面板状态收敛工单：模块级状态对象 + 事件总线（渲染层状态管理真空区补课） // 背景：panel-study.js 的 sdGe |
| `desktop/renderer/panel-study.js` | 149376 | // 真白面板 · 学习/复习/面试域（纵向拆分） // 原生面板状态收敛工单：模块级状态对象（studyDetailState/inter |
| `desktop/renderer/panel-vue-review/index.html` | 672 | <!DOCTYPE html> <html lang="zh-CN"> <head> |
| `desktop/renderer/panel-vue-review/public/mic-worklet.js` | 579 | /* global AudioWorkletProcessor, registerProcessor */ // 麦克风采集 AudioWo |
| `desktop/renderer/panel-vue-review/src/api.js` | 260 | // Vue 版面板的数据入口（任务 3）：复用渲染层统一 client（api-client.mjs，端口解析单一来源）。 // 三态（原 |
| `desktop/renderer/panel-vue-review/src/App.vue` | 21109 | <template> <div class="vr-wrap"> <div class="vr-head"> |
| `desktop/renderer/panel-vue-review/src/components/ForgettingCurve.vue` | 3287 | <template> <div class="fc-wrap"> <div class="fc-title"> |
| `desktop/renderer/panel-vue-review/src/components/RatingButtons.vue` | 3796 | <template> <!-- 算法题：多维自评 → 映射四级（写代码能力） --> <div v-if="cardType === 'al |
| `desktop/renderer/panel-vue-review/src/components/ReviewCard.vue` | 7928 | <template> <!-- 算法题：手写模式（看题 → 手写代码 → 对照关键点；不翻转看答案） --> <div v-if="card |
| `desktop/renderer/panel-vue-review/src/components/ScheduleTimeline.vue` | 1741 | <template> <div class="st-wrap"> <div class="st-title">调度时间线（interval  |
| `desktop/renderer/panel-vue-review/src/main.js` | 2357 | // Vue 复习卡入口：独立窗口挂 #app；同窗内嵌由 panel-core 调 __mountVueReview 挂指定容器 impo |
| `desktop/renderer/panel-vue-review/src/tabs/Chat.vue` | 7681 | <!-- Vue 版对话（前端三态并行展示工单任务 3）：同一 IPC 桥（chatSessions/chatMessages/chatSt |
| `desktop/renderer/panel-vue-review/src/tabs/Crawl.vue` | 6745 | <!-- Vue 版爬取（前端三态并行展示工单任务 3）：同一 IPC 桥（getData/getStats/runDiscover/ope |
| `desktop/renderer/panel-vue-review/src/tabs/Dashboard.vue` | 6510 | <!-- Vue 版求职驾驶舱（前端三态并行展示工单任务 3 起步：Vue 侧从只有复习扩到全 Tab） --> <!-- 同一数据源 /a |
| `desktop/renderer/panel-vue-review/src/tabs/Interview.vue` | 9261 | <!-- Vue 版模拟面试（前端三态并行展示工单任务 3 最后一块）：同一 IPC 桥，状态机在 useInterview.js -->  |
| `desktop/renderer/panel-vue-review/src/tabs/Jobs.vue` | 9046 | <!-- Vue 版校招（前端三态并行展示工单任务 3）：同一路由（/api/jobs/recommended、/api/jobs?stat |
| `desktop/renderer/panel-vue-review/src/tabs/Kb.vue` | 4862 | <!-- Vue 版本地知识库（前端三态并行展示工单任务 3）：同一数据源 /api/knowledge/*，样式复用 .rf-* 词汇 - |
| `desktop/renderer/panel-vue-review/src/tabs/Practice.vue` | 20107 | <!-- Vue 版「专项练习」题库 + CodeMirror 6 判题（前端三态并行展示工单任务 3）： 与原生 panel-rest.j |
| `desktop/renderer/panel-vue-review/src/tabs/ReadinessTab.vue` | 33446 | <!-- 🟢 Vue 版「就绪度」面板（迭代：目标岗位驱动的就绪度闭环） --> <!-- 数据源：与原生 panel-readiness |
| `desktop/renderer/panel-vue-review/src/tabs/Study.vue` | 8299 | <!-- Vue 版学习清单（前端三态并行展示工单任务 3）：同一 IPC 桥（studyPlan/studyCheck/studyGene |
| `desktop/renderer/panel-vue-review/src/useInterview.js` | 10262 | // Vue 版面试状态机（composable 组织：会话/评分/复盘集中一处，组件只做渲染） // 同一 IPC 桥（invStart/ |
| `desktop/renderer/panel-vue-review/src/useReview.js` | 16646 | // 复习卡业务状态（FSRS 调度可视化） // 数据源：面板环境走 window.kanban.reviewDue/reviewSubm |
| `desktop/renderer/panel-vue-review/vite.config.js` | 693 | // 独立 Vite 项目（Vue 版复习卡：FSRS 调度可视化） // 生产构建：vite build → dist/（固定产物名 as |
| `desktop/renderer/panel.css` | 81377 |  /* ===== 字号设计 token（2026-08-27 归一化：13 种 → 5 级）===== */ :root { |
| `desktop/renderer/panel.html` | 72379 | <!DOCTYPE html> <html lang="zh-CN"> <head> |
| `desktop/renderer/pcm-worklet.js` | 845 | // desktop/renderer/pcm-worklet.js —— AudioWorklet 处理器：采集麦克风 PCM 到主线程  |
| `desktop/renderer/practice-editor.bundle.js` | 505964 | var PracticeEditor=(()=>{var br=Object.defineProperty;var Nd=Object.ge |
| `desktop/renderer/practice-editor.ts` | 3717 | // 判题代码编辑器（CodeMirror 6 封装）——三态渲染层共用的唯一编辑器实现 // 为什么单独成文件 + esbuild IIF |
| `desktop/renderer/renderer-sizes.js` | 735 | // 自动生成，请勿手改——node scripts/gen-renderer-sizes.mjs 重新实测 // 前端三态并行展示工单任务 |
| `desktop/renderer/speech-queue.bundle.js` | 4288 | var SpeechQueue = (() => { var __defProp = Object.defineProperty; var  |
| `desktop/renderer/speech-queue.mjs` | 176 | // 实时语音调度核心（实现已迁至 speech-queue.ts，此处仅保留同名薄桶——esbuild 入口/脚本/测试路径不变） exp |
| `desktop/renderer/speech-queue.ts` | 6592 | // 实时语音调度核心：句子切分 + 串行播放队列 + 打断 + 预算（渲染层，esbuild 打包） // 播放动作由注入的 play(t |
| `desktop/renderer/style.css` | 10212 |  /* ===== 字号设计 token（2026-08-27 归一化：13 种 → 5 级）===== */ :root { |
| `desktop/renderer/test-direct.html` | 3700 | <!DOCTYPE html> <html lang="zh-CN"> <head> |
| `desktop/renderer/vad.js` | 2683 | // desktop/renderer/vad.js —— 简单能量 VAD（浏览器普通 script，挂 window.trimSilen |
| `desktop/tts-edge.mjs` | 110 | // 真白语音（实现已迁至 tts-edge.ts，此处仅保留同名薄桶） export * from "./tts-edge.ts";  |
| `desktop/tts-edge.ts` | 3031 | // 真白语音：日语预设台词（GPT-SoVITS 真白声线 wav）优先 + 实时合成兜底 // 显示中文 → 按关键词匹配场景 → 播放 |
| `desktop/voice-pack.mjs` | 129 | // 真白固定日语语音包（实现已迁至 voice-pack.ts，此处仅保留同名薄桶） export * from "./voice-pac |
| `desktop/voice-pack.ts` | 15674 | // 真白固定日语语音包：预先合成的角色台词（wav），运行时零模型、毫秒级播放 // 模式1：中文文本关键词 → 场景 → 随机播放该场景 |

### mobile（10）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `mobile/android/app/src/main/assets/public/app.js` | 10456 | const get = (id) => document.getElementById(id); const native = window |
| `mobile/android/app/src/main/assets/public/cordova.js` | 0 |  |
| `mobile/android/app/src/main/assets/public/cordova_plugins.js` | 0 |  |
| `mobile/android/app/src/main/assets/public/index.html` | 2050 | <!doctype html> <html lang="zh-CN"> <head> |
| `mobile/android/app/src/main/assets/public/style.css` | 1969 | :root{font:16px/1.55 system-ui,"Microsoft YaHei",sans-serif;color:#292 |
| `mobile/android/app/src/main/assets/public/sw.js` | 591 | const name = "mashiro-review-v1"; const shell = ["/", "/style.css", "/ |
| `mobile/www/app.js` | 41305 | // Mashiro 移动复习端（今日 / 复习卡 / 记录 / 设置） // 同步内核（增量游标 / 操作去重 / 冲突处理 / Inde |
| `mobile/www/index.html` | 8889 | <!doctype html> <html lang="zh-CN"> <head> |
| `mobile/www/style.css` | 14260 | :root { font: 16px/1.55 system-ui, "Microsoft YaHei", sans-serif; colo |
| `mobile/www/sw.js` | 828 | const name = "mashiro-review-v2"; const shell = ["/", "/style.css", "/ |

### skills（9）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `skills/company-intel/skill.mjs` | 4514 | // 公司面经情报技能：搜目标公司面经 → 抓 2 篇 → LLM 汇总高频考点与真题线索 // 只读；复用 agent 的搜索工具与抓页能 |
| `skills/dev-history-guide/skill.mjs` | 19298 | // 开发历史面试文档技能：git 时间线 + opencode 会话 + DSH 会话 → LLM 生成 → 存档 // 三条红线：只读（ |
| `skills/github-repo/skill.mjs` | 2106 | // 示例 Skill：GitHub 仓库信息查询（公开 API，无需 token） // 演示 skills 插件机制：目录 skills |
| `skills/interview-prep/skill.mjs` | 20423 | // 项目面试准备技能：基于真实源码生成完整面试准备文档（源码要点 + 全部八股 + 全覆盖拷打问答——可背） // 工具（skill__i |
| `skills/nowcoder-surf/skill.mjs` | 7070 | // nowcoder-surf：自主逛牛客（牛客逛完强化方案任务 2） // 从"基础爬虫"到"逛"：围绕用户目标自主决策——价值判断 / |
| `skills/project-doc/skill.mjs` | 19781 | // 项目学习文档技能（强化版）：对标 interview-prep.md 覆盖 ≥95% // 分步生成（概览/源码要点/八股/拷打问答  |
| `skills/project-eval/skill.mjs` | 12940 | // 项目全面评估技能：基于真实源码生成全面评估报告（8 维度 + 问题清单 + Top 5 改进——强化：分步评估 + 打磨循环） //  |
| `skills/project-guide/skill.mjs` | 14794 | // 项目面试讲解指南技能：基于真实源码生成 7 段结构化指南（工单 docs/project-guide功能工单.md） // 两个动态工 |
| `skills/resume-coach/skill.mjs` | 3220 | // 简历优化技能：结构化输出亮点/风险/量化改进/面试预设问题（LLM 提炼，只读） // 用户数据（简历）不是外部不可信内容，无需 un |

### bin（5）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `bin/card-sync-backup.mjs` | 1069 | import { DatabaseSync, backup } from "node:sqlite"; import { chmod, li |
| `bin/card-sync-cert.mjs` | 4669 | // M4：生成局域网自签名证书（手机通过 HTTPS 访问同步服务的第一步） // 用法：node bin/card-sync-cert. |
| `bin/card-sync-server.mjs` | 2341 | import { mkdirSync, readFileSync } from "node:fs"; import path from "n |
| `bin/mashiro-mcp.mjs` | 1491 | #!/usr/bin/env node // Mashiro 秋招助手 MCP Server 入口（npm 全局安装后 `mashiro-m |
| `bin/tts-server.mjs` | 5479 | // 实时 TTS 服务（GPT-SoVITS 本地）：spawn python worker + HTTP :8900 + 串行请求管理  |

### scripts（100）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `scripts/audit-coverage.mjs` | 3522 | // 传递覆盖分析：从 tests 出发按 import 图反向可达，重算「无测试 lib」与「孤岛」 import { readFileS |
| `scripts/audit-repo.mjs` | 6352 | // 全仓逐文件审计（静态、零模型）：为每个源码文件建立索引并打标记 // 输出：data/p0-acceptance/repo-audit |
| `scripts/audit-route-callers.mjs` | 2298 | // 路由调用方分类：无 UI 路由的调用方（排除路由定义自身），区分 DEAD / TEST-ONLY / SCRIPT-ONLY / C |
| `scripts/bench-ablation.mjs` | 10760 | // 消融基线 A/B（Phase 评测 W3 §5：诚实版——prompt 工程消融，非 RAG） // 基线 A：裸 prompt——一 |
| `scripts/bench-compare.mjs` | 5550 | // 回归对比 + 分层门禁（Phase 评测 W2 §4.3） // 用法: node scripts/bench-compare.mjs |
| `scripts/benchmark-agent.mjs` | 31891 | // Agent/Harness 能力评测（Layer B）：mock LLM 故障注入，与模型水平无关 // 测的是 harness 本身 |
| `scripts/benchmark.mjs` | 24997 | // 模型基线评测（Layer A）：讲解质量 + 分类 + 检测 + 静态匹配 // 注意：本层反映「模型 + prompt」组合能力（内 |
| `scripts/check-renderer.mjs` | 4440 | // 渲染产物一致性检查：源码内容变了但 bundle 没重建 → 拦下来（防止"改了源码但产物是旧的"的假回归） // 用法：node s |
| `scripts/dep-audit.mjs` | 3733 | // 依赖分析：扫描 lib/ + 顶层入口，构建 import 依赖矩阵，找出孤岛/单向模块 import { readdirSync,  |
| `scripts/download-paraformer.mjs` | 1767 | // scripts/download-paraformer.mjs —— 下载 sherpa-onnx paraformer-zh 离线  |
| `scripts/electron-e2e.mjs` | 11076 | // E2E 冒烟测试：Electron 桌宠窗口层（Playwright _electron） // 验证：窗口创建 / 渲染进程零未捕获 |
| `scripts/fixtures/listtree-refs.mjs` | 2582 | // 链表/树题参考解（用于验证 scripts/gen-listtree-tests.mjs 生成的 test_code 是否**判得对* |
| `scripts/gen-audit-report.mjs` | 9701 | // 生成全量逐文件审计报告：docs/Mashiro-全仓文件审计报告.md + 全量 CSV import { readFileSync |
| `scripts/gen-bench-report.mjs` | 5369 | // 评测可视化报告生成（Phase 评测 W4 §6.1：无前端依赖） // 用法: node scripts/gen-bench-rep |
| `scripts/gen-challenge-tests.mjs` | 5443 | // 题库 test_code 自动生成：从 CodeTop 题目描述解析示例 → 生成沙箱测试用例 // 覆盖范围：函数题（骨架为 fun |
| `scripts/gen-listtree-tests.mjs` | 8736 | // 链表/树题 test_code 生成（2026-09-16） // 为什么需要：真实库 448 道 core 题里 167 道没有 t |
| `scripts/gen-renderer-hashes.mjs` | 2889 | // 记录渲染源码的内容哈希（供 check-renderer.mjs 判断"改了源码但没重建 bundle"） // 用法：node sc |
| `scripts/gen-renderer-sizes.mjs` | 3135 | // 生成三态对比卡所需的"实测"包体积数据（前端三态并行展示工单任务 4：对比卡数据必须真实） // 为什么要生成文件：panel-cor |
| `scripts/import-acm-bank.mjs` | 1023 | // 导入 ACM 模式题库（标准输入输出）到 challenges 表 // 用法：node scripts/import-acm-ban |
| `scripts/import-ai-career.mjs` | 1669 | // 导入 ai-career 的手写/算法题库到 mianshi-agent（challenges 表） // 用法: node scri |
| `scripts/import-codetop-top400.mjs` | 5248 | // 导入 CodeTop 高频题 Top 400 到本地题库（challenges 表） // 数据源： // 1) CodeTop AP |
| `scripts/kb-eval.mjs` | 6211 | // 个人学习知识库：检索评测（三条基线 top5 命中率对比） // 用法：node scripts/kb-eval.mjs（需先有 ou |
| `scripts/migrate-json-to-sqlite.mjs` | 7213 | // 一次性迁移：4 个 JSON → SQLite（单事务 + count 校验 + JSON 备份 .bak） // 用法: node  |
| `scripts/migrate-study-grp.mjs` | 781 | // 迁移学习清单 grp 到固定大类（可重复执行：幂等） import { normalizeGroup } from "../lib/s |
| `scripts/nowcoder-login.mjs` | 2312 | // 牛客 Edge 内核登录（可靠版）：登录成功 = NOWCODERUID cookie 出现 + begin API 通过 // 窗口 |
| `scripts/prepare-publish.mjs` | 3235 | // scripts/prepare-publish.mjs —— 生成发布用 package.json（临时覆盖，发布后 --restor |
| `scripts/publish-gh-packages.mjs` | 2013 | // scripts/publish-gh-packages.mjs —— 本地手动发布到 GitHub Packages（npm.pkg. |
| `scripts/reclassify-others.mjs` | 2064 | // 分类判定相似度引擎工单任务 2：存量重分类——"其他"组条目用 similarity 引擎重分类 // 规则层（similarityG |
| `scripts/seed-mobile-demo-cards.mjs` | 5233 | // 在隔离库中准备 8 张"从桌面实际发布"的错题卡，用于真机录屏与验收。 // 路径与桌面完全一致：建题 → 判错(markChalle |
| `scripts/set-icon.mjs` | 1350 | // 桌宠图标设置：rcedit 把椎名真白图标嵌进 electron.exe（快捷方式/任务栏图标） // 用法: node script |
| `scripts/shot-all-tabs.mjs` | 7595 | // 全量 UI 截图：所有业务 Tab × 三态（原生/React/Vue）逐格截图，供视觉复核与机器审计。 // 为什么单独一份：scr |
| `scripts/shot-panel.mjs` | 11291 | // UI 截图 + 审计（前端 UI 批量优化：优先新增界面） // 为什么用真实 Chromium 而不是 jsdom：jsdom 不渲 |
| `scripts/shot-practice.mjs` | 13271 | // UI 效果检查（本次改动面）：专项练习三态 × 核心代码/ACM 模式、ACM 做题编辑器与用例面板、判题逐用例 diff、 // 录 |
| `scripts/smoke-companion.mjs` | 2376 | // 端到端联调冒烟（Phase 事件驱动内核 W4）：模拟 CC 会话 jsonl → watcher → 总线 → 决策 → 表达队列  |
| `scripts/smoke-test.mjs` | 5934 | // 冒烟测试：widget API 全路由 + 核心模块导入检查 // 用法: node scripts/smoke-test.mjs [ |
| `scripts/synthesize-voice.mjs` | 1719 | // VoiceVox 台词合成：lines-text.mjs 的 40 句 → assets/voice/*.wav // 用法: nod |
| `scripts/test-module.mjs` | 3574 | // 按模块跑测试：升级某模块只跑它及其依赖的测试，不用全量 // 用法： // node scripts/test-module.mjs  |
| `scripts/tmp-import-mianjing.mjs` | 9301 | // 临时脚本：明月缺清风 22 条面经 → 学习清单（知识点提取 + 分级 + 来源标注） // 用法：node scripts/tmp- |
| `scripts/tmp-migrate-normalize.mjs` | 1114 | // 迁移等价性自检（临时脚本，不入库）：用 TS 官方 transpileModule（即类型剥离，Node strip-types 同款 |
| `scripts/tmp-nowcoder-all.mjs` | 2551 | // 临时脚本：牛客用户主页全部面经完整抓取（研究结论：分页参数是 contentPage，SSR 无需登录） // 用法：node scr |
| `scripts/tmp-regenerate-ai-career.mjs` | 556 | // 真实重跑：ai-career 项目学习文档（强化版生成 + 覆盖校验） import { generateProjectDoc } f |
| `scripts/tmp-rerun-doc.mjs` | 504 | // 真实重跑：ai-career 学习文档（Subagent v2 工具修正版） import { generateProjectDoc  |
| `scripts/typecheck-probe.mjs` | 1789 | // TS 增量收益工单任务 D：类型检查探针——验证 checkJs/strict 配置未被意外放宽 // 原理：临时生成含故意类型错误的 |
| `scripts/ui-contrast-audit.mjs` | 4890 | // UI 对比度审计（WCAG AA）：遍历可见元素，计算文字色 vs 实际背景色对比度 // 背景透明时向上查找父元素背景；标记 < 4 |
| `scripts/ui-contrast-pixels.mjs` | 8217 | // 像素级对比度审计：对**真渲染**的截图逐文字行采样，量化"文字到底看不看得清"。 // 为什么不能用 computed style： |
| `scripts/ui-dpi-shot.mjs` | 2750 | // DPI 矩阵截图：不同显示缩放下的面板布局检查（125%/150%） // 用法：node scripts/ui-dpi-shot.m |
| `scripts/ui-layout-audit.mjs` | 4093 | // UI 布局断言审计：启动桌宠 → 面板 → 逐 tab 程序化检查布局问题 // 检查项：①横向溢出 ②nowrap 文字截断 ③ta |
| `scripts/ui-shot.mjs` | 2351 | // UI 截图基线工具：启动桌宠 → 打开面板 → 逐 tab 截图（供视觉回归/审查） // 用法：node scripts/ui-sh |
| `scripts/ui-vision-review.mjs` | 3232 | // UI 视觉复核工具：把截图逐张交给视觉模型看，输出"一句话描述 + 缺陷清单"（紧凑，便于批量审 27 格）。 // 背景（2026- |
| `scripts/validate-evaldata.mjs` | 7749 | // 评测数据合法性校验器（Phase 评测 W1） // 用法: node scripts/validate-evaldata.mjs [ |
| `scripts/verify-agent-sources.mjs` | 2260 | // 多源 Agent 感知工程验收：逐源真实会话时间线 + 两路并发会话统计隔离。 // 只读本机会话元数据（不落正文），不调用任何模型。 |
| `scripts/verify-card-sync-e2e.mjs` | 7329 | // 跨端链路实测：Electron 判错 → 发布样卡（含参考答案/来源）→ 服务增量拉取 → 离线评分补传 → 桌面读回 // 用法：n |
| `scripts/verify-card-sync-m4.mjs` | 3837 | // M4 端到端验证：对运行中的同步服务复现五项关键行为 // 用法：先启动服务（见 docs/数据闭环 HTTPS 章节），再 node |
| `scripts/verify-final-menu.mjs` | 2811 | // 最终测量：菜单不溢出 + 不挡角色 + 模拟单击/长按 import { _electron } from "playwright"; |
| `scripts/verify-interaction.mjs` | 2706 | // 验证桌宠快捷菜单 + 手势（Playwright 模拟指针事件） import { _electron } from "playwri |
| `scripts/verify-mobile-sim.mjs` | 9941 | // 移动端「模拟环境」验收：不用物理真机，覆盖真机验收里可模拟的全部逻辑链路。 // // 相比 tests/card-sync-clie |
| `scripts/verify-p0-deepdive.mjs` | 5224 | // P0 项目深挖训练可复跑验收：三层追问 + 三种作答 + 漏点接复测幂等 // 证据结论取自 Mashiro 真实源码锚点（与 tes |
| `scripts/verify-p0-jd-switch.mjs` | 3823 | // P0 按岗位推荐复验：同一份脱敏学习记录 + 两份职责差异 JD → 首选任务随岗位变化 // 走 readiness 生产链路（cr |
| `scripts/verify-p1-candidates.mjs` | 5413 | // P1 可复跑验收：岗位缺口 → 候选题（三组输入）→ 查看依据 → 纳入练习 → 作答 → 写回原考点 // 三组输入：有面经 / 重 |
| `scripts/verify-p2-continuity.mjs` | 5167 | // P2 可复跑验收：漏答 → 补练 → 隔天换问法独立作答 → 已验证 → 周回顾指标。 // 全程规则路径（judgeAnswer / |
| `scripts/verify-phone-review-e2e.mjs` | 23102 | // 交付验收：手机评分回流 → 桌面推荐变化；手机漏点 → 桌面复用原复测任务。 // // 用最新 Electron 真实启动桌面（面板 |
| `scripts/voice-train/train.mjs` | 5662 | // 真白语音训练一键编排：数据准备 → 数据格式化 → GPT 训练 → SoVITS 训练 → 推理权重接入 → 合成 → 评测 //  |
| `scripts/web-agent-bench.mjs` | 3486 | // 上网能力评测（Web Agent Benchmark）：真实网络 + 真实 LLM // 验证 agent 的上网链路：搜索 → 抓取 |
| `scripts/web-task-bench.mjs` | 16819 | // scripts/web-task-bench.mjs // Web 任务成功率评测（WebArena 风格）：固定真实任务，真实 LL |
| `scripts/_asr-ab.mjs` | 6271 | // scripts/_asr-ab.mjs —— 临时对照实验：同一段中文面试长答案，「整段送 ASR」 vs 「按能量谷分段送 ASR」 |
| `scripts/_asr-concat.mjs` | 1709 | // scripts/_asr-concat.mjs —— 把多段 wav（每句一个文件）用长静音拼接成一段"边想边说"的音频 // 目的： |
| `scripts/_asr-smoke.mjs` | 3030 | // scripts/_asr-smoke.mjs —— 临时冒烟：edge-tts 合成中文 → 16k → worker ASR 转写  |
| `scripts/_audit-split.mjs` | 2236 | import { readFileSync, readdirSync } from "node:fs"; const show = (lab |
| `scripts/_audit-study-notes.mjs` | 2058 | // 讲解存档清查：study_notes 存量文件——伪讲解/过短/结构异常 // 检测：① 头部是追问回答（## 💬 追问 出现在 5 |
| `scripts/_check-mic-electron.mjs` | 2654 | // scripts/_check-mic-electron.mjs —— 验证 Electron 内 getUserMedia 设备与能量 |
| `scripts/_check-sherpa-electron-worker.mjs` | 1506 | // scripts/_check-sherpa-electron-worker.mjs —— 验证 Electron 主进程内 worke |
| `scripts/_check-sherpa-electron.mjs` | 1578 | // scripts/_check-sherpa-electron.mjs —— 验证 sherpa-onnx-node 原生 addon  |
| `scripts/_dedupe-extractjson.mjs` | 952 | // L1：删除 4 处 extractJson 重复定义（统一到 llm.mjs 导出）+ 注入 import // 函数结束 `}` 在 |
| `scripts/_diag-panel-load.mjs` | 1815 | // scripts/_diag-panel-load.mjs —— 诊断面板脚本顶层加载异常（jsdom 模拟真实加载） // 逐文件拼接 |
| `scripts/_diag-restart-btn.mjs` | 816 | // scripts/_diag-restart-btn.mjs —— 诊断「一键重启」按钮：点击后 restartApp 是否被调用 im |
| `scripts/_fix-unused-imports.mjs` | 3017 | // 架构评审遗留收尾工单任务 3：批量清理 unused imports / unused eslint-disable（基于 eslin |
| `scripts/_fix-unused-vars.mjs` | 1620 | // 架构评审遗留收尾工单任务 3（第二轮）：剩余 unused 变量加 _ 前缀（不碰 import——上轮 import 处理已完成）  |
| `scripts/_jsdoc-impl.mjs` | 3145 | // 收尾工单任务 2：tools/impl-*.mjs 补 JSDoc（函数名 → JSDoc 块映射，插入到函数行前） import { |
| `scripts/_mic-probe.html` | 52 | <!DOCTYPE html> <html><body>mic probe</body></html>  |
| `scripts/_migrate-datekey.mjs` | 1483 | // 批量替换：UTC 日期分桶 → localDateKey（M12 修复） import { readFileSync, writeFi |
| `scripts/_panel-symbol-check.mjs` | 2693 | // 验证 panel 拆分文件的加载顺序：按序累积"全局声明"，检查每个文件顶层立即执行的 // 调用引用的标识符是否已声明（防 Refe |
| `scripts/_panel-top-level.mjs` | 859 | // 分析 panel.js 顶层直接执行的调用（行首非缩进的函数调用/赋值，决定拆分加载顺序） import { readFileSync |
| `scripts/_panel-vm-check.mjs` | 4334 | // 模拟浏览器环境按序执行拆分后的 panel 文件，验证顶层执行无 ReferenceError // stub：window/docu |
| `scripts/_postprocess-voices.mjs` | 2692 | // 长句音频后处理 v2：loudnorm 归一化 + 保守静音压缩 + 尾部淡出（修复结尾突兀） // 结尾突兀原因：silencere |
| `scripts/_probe-edge.mjs` | 966 | // 临时：查 edge profile 的 cookie 过滤状态 import { DatabaseSync } from "node: |
| `scripts/_split-agent-impl.mjs` | 3220 | // 拆分辅助：从 agent.mjs 提取工具实现函数 → lib/tools/impl.mjs import { readFileSyn |
| `scripts/_split-agent-remove.mjs` | 1654 | // 拆分辅助：从 agent.mjs 删除已迁出的块（TOOLS/MCP/exec-utils/impl） import { readFi |
| `scripts/_split-agent-schema.mjs` | 1042 | // 拆分辅助：从 agent.mjs 提取 TOOLS 数组 → lib/tools/schemas.mjs import { readF |
| `scripts/_style-check.mjs` | 2000 | // 检查 Vue 复习卡样式是否生效（css 引入后） import { _electron } from "playwright"; i |
| `scripts/_tts-play-sim.mjs` | 2467 | // 实时语音模拟播放：切句 → 队列（prepare 合成 / play 播放 + 预取）→ 真实 TTS 服务 + ffplay //  |
| `scripts/_ui-check.mjs` | 3756 | // UI 排查：Vue 复习卡（同窗内嵌）/ React 面试（同窗内嵌）——截图 + 布局检查 + 控制台错误 import { _el |
| `scripts/_verify-acm-bank.mjs` | 5017 | // 验证 ACM 题库 + 新判题器：为每道题写参考解，用**新加的 ACM 判题**跑一遍，期望全部 success:true。 //  |
| `scripts/_verify-lazy.mjs` | 2523 | // 验证 M9：首屏不加载 react/vue bundle（动态 import） + 轮询门控（tab 切换后请求停止） import  |
| `scripts/_verify-renderer-switch.mjs` | 2129 | // 验证渲染层切换下拉：选 React → React 窗口；选 Vue → Vue 窗口 import { _electron } fr |
| `scripts/_verify-review-scroll.mjs` | 7094 | // scripts/_verify-review-scroll.mjs —— 复习卡滚动修复的断言验证（真实 Chromium） // 现 |
| `scripts/_verify-sandbox-escape.mjs` | 3243 | // 验收复现脚本 v3：精确验证两个攻击路径 // 路径 A：vm 沙箱内 getBuiltinModule 可达性调试 // 路径 B： |
| `scripts/_verify-study-review.mjs` | 1928 | // 验收复现：study-review 判分失败仍标记已复盘（study-review.ts:87-98） // 场景：LLM 返回乱码（ |
| `scripts/_verify-switch-d.mjs` | 3233 | // 验证方案 D 同窗切换（逐步日志版） import { _electron } from "playwright"; import p |
| `scripts/_verify-vue.mjs` | 1438 | // 验证：tab-review 恢复原生独占（无 Vue 叠加） import { _electron } from "playwrigh |
| `scripts/_worker-asr-probe.mjs` | 968 | // scripts/_worker-asr-probe.mjs —— 被 Electron 主进程 fork 的 worker：加载 sh |

### tests（223）
| 文件 | 字节 | 首行说明 |
|---|---|---|
| `tests/acm-mode.test.mjs` | 10351 | // ACM 模式（标准输入输出判题）回归护栏 // 背景：秋招笔试（牛客/赛码等）绝大多数是 ACM 模式——自己读输入、自己输出、多组用 |
| `tests/acm-statement.test.mjs` | 10732 | // 题面解析 + 题目身份（按 id 认亲）+ 自定义笔试题录入 护栏（2026-09-16） // 用户提问："题目解析你做了吗？Lee |
| `tests/agent-session-status.test.mjs` | 4425 | // 工单二回归：明确结束 ≠ 闲置推断；会话重新活动、待用户信号、采集失败与用户处理动作都可追溯。 import test from "n |
| `tests/agent-timeline.test.mjs` | 11111 | // Agent 会话时间线 + 项目投入统计测试（方向 A：把感知层信号沉淀成数据） import { test } from "node |
| `tests/agent-watcher.test.mjs` | 15463 | // 多源 agent 会话感知测试（2026-09-11 扩展：原感知层只看 Claude Code，实战中等于没输入） // 覆盖：四源 |
| `tests/agent.test.mjs` | 30070 | // agent.mjs 单测：工具循环 / 参数校验 / 压缩 / 记忆（mock LLM + mock fetch-page + 临时  |
| `tests/ai-career.test.mjs` | 11442 | // 手写/算法题库（ai-career）测试：导入 / 查询 / 统计 / 沙箱判题 / 闭环回流 // 导入幂等（INSERT OR R |
| `tests/ai-compact.test.mjs` | 5904 | // ai-compact.mjs 上下文压缩测试（纵向拆分第 1 刀：从 ai.test.mjs 223-306 平移，直连新模块） im |
| `tests/ai.test.mjs` | 33582 | // ai.ts 单测：分类/挑帖/题目检测/讲解/压缩（mock LLM + 临时 DB） import { test, beforeEa |
| `tests/algo-review.test.mjs` | 5140 | // 算法题复习工单测试：type 标记（检测/回填）+ 多维自评映射（mapAlgoRating）+ 概念题不受影响 import { t |
| `tests/ask-user.test.mjs` | 5016 | // ask-user 提问服务单测 + agent 集成（ask_user / plan_mode 挂起→点选→继续） import {  |
| `tests/atomic-json.test.mjs` | 2123 | // atomic-json.ts 单测：原子写入 + 安全读取 import { test } from "node:test"; imp |
| `tests/autonomy.test.mjs` | 7554 | // autonomy 决策层单测（Phase 事件驱动内核 W3）：规则表/三级模式/防抖/寂静/预算/审计 import { test  |
| `tests/backup.test.mjs` | 10608 | // tests/backup.test.mjs —— 数据备份与恢复单测（数据安全：自动备份 + 一键恢复，重启生效） import {  |
| `tests/boot-lazy-graph.test.mjs` | 3409 | // 后端启动路径回归护栏（性能）：**启动即加载 playwright/jsdom** 是"后端比前端慢"的根因 // 实测（隔离环境 + |
| `tests/candidate-routes.test.mjs` | 5578 | // 候选题路由层回归（/api/candidates/*）：从正常页面入口走 生成→列表→采纳→写回。 import { test, be |
| `tests/card-sync-client.test.mjs` | 27727 | import { test } from "node:test"; import assert from "node:assert/stri |
| `tests/card-sync-m3a.test.mjs` | 6564 | // M3a 桌面出卡护栏：真实判错 → 找到卡 → 发布带题面/参考答案/原题来源 // 关键：判错自动建卡时 answer 为空（历史缺 |
| `tests/card-sync-reflow.test.mjs` | 8696 | // 工单一回归：桌面消费同步评分 → 今日/推荐随新证据变化；重放同一页只入账一次。 import test from "node:tes |
| `tests/card-sync-tls.test.mjs` | 5731 | // 联机复习 HTTPS 信任链回归：自签 CA 必须真的能拉通，而不是"配了就算"。 // 覆盖：① 默认 fetch 不信任自签 CA |
| `tests/card-sync-truncation.test.mjs` | 6135 | // 响应体半途断开回归：服务被 kill / 网络断 / 代理截断时，请求必须快速失败， // 不能悬挂（旧实现只监听 res.end，P |
| `tests/card-sync.test.mjs` | 7492 | import { test } from "node:test"; import assert from "node:assert/stri |
| `tests/career.test.mjs` | 4667 | // career.mjs 单测：方向画像（讲解/面试/提炼链路的方向参数，默认前端） import { test, beforeEach, |
| `tests/cc-watcher.test.mjs` | 7020 | // cc-watcher 单测（Phase 事件驱动内核 W2）：mock jsonl 临时目录，增量幂等 import { test } |
| `tests/challenge-judgeable.test.mjs` | 5565 | // 「无判题用例的题不得给假判题按钮」护栏（2026-09-16） // 由来（仓库 P1 里记着的真实缺陷）：真实库 448 道 cor |
| `tests/challenge-reflow.test.mjs` | 7701 | // 题库判题回流回归护栏（闭环清查）： // ① 判题通过 → 自动标记完成（challenges.done=1 + 学习进度回流） // |
| `tests/contracts.test.mjs` | 8915 | // 契约层测试（Phase 2 Wave 0 基建：router schema / readBodyJson / withContract |
| `tests/crawl-stop.test.mjs` | 8541 | // 爬取停止入口 / 互斥闸门回归护栏（闭环清查第五批②） // 背景（三条都是"样子货"）： // ① createCrawlMutex |
| `tests/data-detect.test.mjs` | 2889 | // 数据目录自动探测单测（Phase MCP 分发：装包即连零配置） // 注意：开发机项目 data/ 有真实库——用 MIANSHI_ |
| `tests/data-integrity.test.mjs` | 4174 | // 数据完整性工单测试：S5 判分失败不标记 / S6 addCard 失败信号 / S7 savePlan 可观测 / M12 本地日期 |
| `tests/db-migrations.test.mjs` | 2245 | // 架构 P0-2：schema 迁移框架单测——版本游标 + 幂等 + ensureColumn import { test, afte |
| `tests/deepdive-routes.test.mjs` | 6529 | // 项目深挖路由层回归（/api/deepdive/*）：闭卷口径 + 幂等 + query 契约 // 锁的行为： // ① start |
| `tests/desktop-utils.test.mjs` | 4947 | // desktop/lib 模块单测（纵向拆分产物：window-state/restart 纯逻辑，无 electron 依赖） imp |
| `tests/dev-history-guide.test.mjs` | 5042 | // dev-history-guide 技能测试：三源读取（git/opencode/DSH）+ 生成编排 + 红线（只读/不读凭据/截断 |
| `tests/discover.test.mjs` | 4747 | // discover 管线阶段测试：collectPostsStage（列表提取/去重/历史过滤/AI挑帖）+ classifyStage |
| `tests/dreaming.test.mjs` | 9866 | // dreaming.mjs 单测：候选收集（origin 门禁）/ 加权筛选 / 巩固流程（真实临时 DB + 注入 fake LLM） |
| `tests/egress-policy.test.mjs` | 3152 | // 出境策略单测：端点地域分类 + all/no-overseas/local-only + 显式白名单 import test, { a |
| `tests/electron-security.test.mjs` | 11115 | // Electron 与前端安全护栏测试（安全工单）： // 1) 渲染层 Web 权限策略纯函数（lib/electron-permis |
| `tests/emotions.test.mjs` | 1003 | // emotions.ts 单测 import { test } from "node:test"; import assert from |
| `tests/error-text.test.mjs` | 2731 | // 产品化 P0-4 护栏：错误文案上屏前脱水。 // 锁死：① 中文人话原样透传（保护 readiness 域既有的人话断言）；② 英文 |
| `tests/eval-metrics.test.mjs` | 6364 | // 评测指标层单测（Phase 评测 W2）：eval-cost 汇总 / eval-summary CSV / bench-compar |
| `tests/eval-report.test.mjs` | 2557 | // gen-bench-report 纯函数单测（Phase 评测 W4：徽章/趋势生成，无依赖） import { test } fro |
| `tests/events.test.mjs` | 3743 | // 事件总线 + 表达队列单测（Phase 事件驱动内核 W1） import { test } from "node:test"; im |
| `tests/expression-reminder.test.mjs` | 7479 | // 工单三回归：稳定 ID 去重（含重启）、同来源多会话不互斥、勿扰/忙碌期间缓冲并在恢复后汇总。 import test from "n |
| `tests/fetch-page.test.mjs` | 3974 | // fetch-page.mjs SSRF 防护单测：纯函数 + 无需网络的 URL 校验（内网字面量/IP 字面量） import {  |
| `tests/fixtures/boss-detail.html` | 921 | <!DOCTYPE html> <html lang="zh-CN"> <head><meta charset="UTF-8"><title |
| `tests/fixtures/boss-search.html` | 1154 | <!DOCTYPE html> <html lang="zh-CN"> <head><meta charset="UTF-8"><title |
| `tests/fixtures/skills/bad-skill/skill.mjs` | 100 | // 测试用坏 Skill：import 时抛错（验证加载隔离） throw new Error("bad skill boom");  |
| `tests/fixtures/skills/good-skill/skill.mjs` | 1122 | // 测试用 Skill：正常插件（含 auto 与 confirm 两种权限工具 + system 说明 + hooks） export  |
| `tests/fixtures/test-mcp-server.mjs` | 871 | // 测试用 MCP server（stdio 传输）：暴露 add / echo / get_time 三个工具 // 供 mcp-cli |
| `tests/focus.test.mjs` | 12911 | // focus.mjs 测试：分心标题匹配 / 专注状态机 / 今日统计 / 黑名单（临时 DB 隔离） import { test, b |
| `tests/followup-cache.test.mjs` | 7764 | // followup-cache.mjs 单测：追问段落解析 / 语义相似度 / 去重命中 / 前缀稳定拆分 import { test  |
| `tests/gen-challenge-tests.test.mjs` | 2695 | // gen-challenge-tests.mjs 相关：buildExportArgs 支持 LeetCode var 骨架 + 解析正 |
| `tests/greeting.test.mjs` | 3902 | // 投递优势招呼语生成器测试：简历亮点提取 / 规则版文案拼装 / 无简历兜底 / 精修回退 import { test, beforeE |
| `tests/helpers.mjs` | 18857 | // 测试基座：临时 DB / LLM mock / 页面 mock / 工具函数 // 用法：测试文件顶部 // import { set |
| `tests/hooks.test.mjs` | 2696 | // hooks 事件系统单测：注册/触发/拦截语义/异常隔离 import { test } from "node:test"; impo |
| `tests/impl-search.test.mjs` | 6372 | // 工具直测：impl-search（纵向拆分第 3 刀新增——此前工具实现只能靠 agent 循环间接测） // 直测 toolSear |
| `tests/impl-study.test.mjs` | 2434 | // 工具直测：impl-study（纵向拆分第 3 刀新增） // 直测 toolAddStudyItems（清单反哺 + todo 挂载 |
| `tests/integration/integration-widget.test.mjs` | 17853 | // 集成测试：widget HTTP 服务全路由（spawn 真实服务 + 临时库 + 禁巡检） // 策略：无 LLM 路由全测；LLM |
| `tests/integration/stream-timeout.test.mjs` | 6316 | // 流式链路故障注入工单任务 2：LLM 挂起（MIANSHI_MOCK_LLM=hang）→ 流式链路超时 error + 连接关闭 / |
| `tests/integration/widget-boot-race.test.mjs` | 4165 | // 启动竞态回归（2026-09-11 真实事故）：widget 在 tryListen() 之后还有多个 top-level await |
| `tests/interview-codemirror.test.mjs` | 5183 | // 面试代码轮的 CodeMirror 6 接线护栏（2026-09-16） // 背景：面试「手写轮」原来是手搓 textarea（Ta |
| `tests/interview-framework-codemirror.test.mjs` | 3587 | // 框架版面试「代码作答」三态对齐 护栏（2026-09-16） // 背景：原生面板的面试手写轮已上 CodeMirror 6（a7bc |
| `tests/interview-history-delete.test.mjs` | 7527 | // 面试历史删除终态回归护栏（闭环清查 ⑦"状态机无终态"补齐）： // 历史复盘此前"读得到、永远删不掉"（无删除函数/无路由/UI 无 |
| `tests/interview.test.mjs` | 40766 | // interview.mjs 单测：模拟面试全流程（mock LLM + 临时 DB） import { test, beforeEac |
| `tests/ipc-declaration.test.mjs` | 2120 | // IPC 声明一致性护栏（闭环清查）：preload 暴露的每个方法都必须在 kanban-api.d.ts 里声明 // 背景：che |
| `tests/job-collect.test.mjs` | 4372 | // job-collect.mjs 测试：官网搜集/公司档案/公司名单/中厂兜底/每日门控（mock fetch-page/LLM） // |
| `tests/job-platforms.test.mjs` | 6576 | // 平台注册表单测：注册/路由/启用检查/投递频率限制链路（fake 平台 + 临时账号文件） import { test, before |
| `tests/jobs.test.mjs` | 20661 | // jobs.mjs 测试：岗位入库/去重/推荐/状态 + 公司档案 + 官网搜集（mock fetch-page/LLM） import |
| `tests/judging-calibration.test.mjs` | 8188 | // 判分校准回归：基础校准集（25 条）+ 难例校准集（40 条，对抗/边界形态）。 // 逐条跑 judgeAnswer，核对状态与通过 |
| `tests/knowledge-base.test.mjs` | 12572 | // 个人学习知识库工单任务 1：段落级索引 + 混合检索测试 // 覆盖：段落切分（主文按标题/追问按 💬 标记）/ 混合检索（BM25 |
| `tests/knowledge.test.mjs` | 7613 | // knowledge.mjs 单测：知识树匹配 + 掌握度记录（临时 DB 隔离） import { test, beforeEach, |
| `tests/lane.test.mjs` | 2390 | // lane.ts 测试：串行执行/错误隔离/状态 // 2026-09：用 createLane 独立实例——lane 是全局单例，测试 |
| `tests/learning-plan.test.mjs` | 13016 | // learning-plan.mjs 单测：长期学习计划引擎（计划 CRUD / 事件流 / scope 归属 / 趋势聚合 / 通用反 |
| `tests/learning.test.mjs` | 4348 | // learning 模块单测：清单读取 / 版本检测（mock fetch-page + 临时 DB）/ registry 兜底 / 项 |
| `tests/llm-egress-pii.test.mjs` | 3739 | // LLM 出站控制回归：出境策略阻断（不发 fetch + 记安全事件）；MIANSHI_MASK_PII=1 时请求体脱敏 impor |
| `tests/llm-provider-headers.test.mjs` | 5252 | // provider 自定义请求头 + 端点去重回归（opencode go 通道要求 x-opencode-session 才能路由）  |
| `tests/llm-retry.test.mjs` | 9000 | // llm.mjs 空响应重试测试：网关偶发 HTTP 200 + 空 content → llmChat 应自动重试 import {  |
| `tests/llm-utils.test.mjs` | 1918 | // llm.mjs 纯函数单测：extractJson / getReplyText import { test } from "node |
| `tests/loop.test.mjs` | 11005 | // 闭环驱动引擎单测：JD→学习 / 岗位→面试 / 短板→岗位 / 方向→学习 / 闭环建议 import { test, before |
| `tests/mail.test.mjs` | 12699 | // mail.mjs 测试：配置往返 / LLM 邀约识别（成功/失败/垃圾/默认路径）/ 入库去重 / 窗口过滤 / 流水线（DI 假  |
| `tests/mascot-models.test.mjs` | 2877 | // mascot-models 桌宠形象管理单测：扫描/当前/保存（临时目录隔离） import { test, before, afte |
| `tests/mastery-key-space.test.mjs` | 2204 | // 掌握度 key 空间回归护栏（闭环清查）： // 写侧 recordKp(matchKp(topic)) 在未命中知识树时会用**归一 |
| `tests/match-utils.test.mjs` | 4555 | // match-utils 统一匹配层测试（7 个独立实现的公共层回归） // 覆盖 7 类已知误命中 + 潜在场景：组合词/独立成词/词 |
| `tests/mcp-client.test.mjs` | 7208 | // MCP 客户端测试：连接测试 server → 工具发现 → 调用 → agent 集成 import { test, before, |
| `tests/mcp-gate.test.mjs` | 3826 | // 架构 P1-3：MCP 敏感数据门控 + 审计（lib/mcp-gate.mjs） import { test, beforeEach |
| `tests/mcp-server-start.test.mjs` | 7754 | // MCP 服务启动护栏（回归：2026-10-17 实测「服务根本起不来」却无人发现） // // 背景：lib/mcp-gate.ts |
| `tests/memory.test.mjs` | 27426 | // memory.mjs 单测：画像/关注点/薄弱点/已掌握/对话历史/复盘回流 // 策略：静态单例 + resetMemoryStat |
| `tests/misc-reminders.test.mjs` | 4026 | // misc 域「通知提醒开关」路由契约测试（TS 升级发现并修复的真实缺陷回归护栏） // 缺陷：POST /api/settings/ |
| `tests/music.test.mjs` | 2918 | // music.mjs 单测：音乐扫描/播放状态/音量/自动播放（不真实播放，只验证逻辑） import { test, beforeEa |
| `tests/nowcoder-surf.test.mjs` | 6520 | // nowcoder-surf 技能测试（牛客逛完强化方案任务 2）：决策循环——价值判断/归档/线索/逛完汇报 import { tes |
| `tests/oj.test.mjs` | 17007 | // oj 专项练习测试：TOP101 解析（parseOjDetail：预览卡跳过/字段值收集/数据范围多行） // + collect/ |
| `tests/output-import.test.mjs` | 3242 | // tests/output-import.test.mjs —— 手动导入面经落盘单测（临时目录隔离） import { mkdtemp |
| `tests/panel-challenges.test.mjs` | 16567 | // tests/panel-challenges.test.mjs —— 手写题库面板功能（搜索/状态筛选/懒加载/编辑器高亮） // 背 |
| `tests/panel-chat-session.test.mjs` | 2692 | // 对话多会话回归：修「永远是同一个 default 会话」——启动应恢复最近/上次会话并载入其消息； // 点「新对话」应生成独立 se |
| `tests/panel-dashboard-security.test.mjs` | 2182 | // 驾驶舱安全块回归：显示哈希链完整性 + 近 7 天事件计数 + 最近事件（脱敏） import test from "node:tes |
| `tests/panel-dashboard-weekly.test.mjs` | 2769 | // 驾驶舱周回顾 UI 回归：P2 周回顾后端原本无前端入口——切到驾驶舱应拉取 /api/weekly/review 并渲染 // 三项 |
| `tests/panel-dom-consistency.test.mjs` | 9324 | // tests/panel-dom-consistency.test.mjs —— 面板 JS 元素引用 ↔ HTML 实际元素一致性 / |
| `tests/panel-focus-jsdom.test.mjs` | 4420 | // tests/panel-focus-jsdom.test.mjs —— 专注监督 + 面板基础交互 jsdom 回归测试 // 背景： |
| `tests/panel-helper.mjs` | 6759 | // tests/panel-helper.mjs —— 面板 jsdom 测试公共设施 // 真实加载 panel.html + 全部 p |
| `tests/panel-import-jsdom.test.mjs` | 2333 | // tests/panel-import-jsdom.test.mjs —— 面板「📥 导入面经」流程 jsdom 测试 // 覆盖：打 |
| `tests/panel-interview-jsdom.test.mjs` | 13943 | // tests/panel-interview-jsdom.test.mjs —— 模拟面试前端全流程交互 jsdom 测试 // 覆盖用 |
| `tests/panel-native-dialogs.test.mjs` | 2130 | // 产品化 P0-3 护栏：原生面板不再调用浏览器原生 confirm/alert，统一走应用内弹窗。 // 背景：Electron 渲染 |
| `tests/panel-nav-domains.test.mjs` | 4550 | // 产品重定位护栏：一级功能域导航（目标/今日/实战/助手/数据） // 背景：原 10 个平级 Tab 让"从哪开始"不可见，主线锚点（ |
| `tests/panel-no-dirty-literals.test.mjs` | 3813 | // 「字段缺失不得渲染成字面量 undefined」护栏（2026-09-16） // 由来：全量 UI 视觉复核（27 格 Tab×三态 |
| `tests/panel-renderer.test.mjs` | 15019 | // 前端三态并行展示工单任务 1：三态切换框架测试 // 覆盖：全 Tab 切换按钮生成 / switchRenderer 泛化（未实现  |
| `tests/panel-state.test.mjs` | 3444 | // 原生面板状态收敛工单：panel-state.js 状态对象 + 事件总线测试 // 覆盖：resetStudyDetail 复位路径 |
| `tests/panel-study-jsdom.test.mjs` | 17517 | // tests/panel-study-jsdom.test.mjs —— 学习清单前端全流程交互 jsdom 测试 // 覆盖用户主路径 |
| `tests/panel-tab-registration.test.mjs` | 5509 | // Tab 登记完整性护栏（2026-09-16）：防止"三态矩阵登记了、但容器没建 → 切换静默失效" // 背景（真浏览器渲染检查实测 |
| `tests/path-all.test.mjs` | 18454 | // 全路径冒烟测试：遍历 widget.mjs 全部 API 路由（91 个） // 目标：每个路由在真实服务上至少走一遍——GET 安全 |
| `tests/patrol-config-route.test.mjs` | 2057 | // 巡检设置回填回归护栏（闭环清查）：GET /api/patrol-config 必须带 ok // 背景：面板是 `if (r?.ok |
| `tests/patrol.test.mjs` | 4653 | // tests/patrol.test.mjs —— 巡检避开 DS 峰时段单测 // 背景：DeepSeek 2026-08-16 起峰 |
| `tests/permission.test.mjs` | 12172 | // 权限门禁测试：审批状态机 + agent 接入（mock LLM 驱动） import { test, beforeEach, aft |
| `tests/personal-projects-learn.test.mjs` | 7966 | // 工单任务 1/2/4：subagent task 八股提取 + 学习文档存档（独立文件——mockLLM 必须在 import 前，  |
| `tests/personal-projects.test.mjs` | 7634 | // tests/personal-projects.test.mjs —— 个人项目档案上下文注入单测 // 背景：清单"简历项目"条目讲 |
| `tests/pii-mask.test.mjs` | 1634 | // PII / 密钥脱敏单测：手机号/邮箱/身份证/API Key/Bearer 被替换为占位符；普通文本与时间戳不误伤 import t |
| `tests/pipeline.test.mjs` | 2181 | // pipeline 管线测试：顺序执行/中间产物/错误处理（fatal vs 非 fatal）+ discover 阶段函数 impor |
| `tests/plan-store.test.mjs` | 4990 | // 编排能力缺口工单 T1：PlanStore 计划状态机（创建/确认/推进/取消/恢复 + 门禁） import { test, bef |
| `tests/platform-accounts.test.mjs` | 3566 | // 平台账号配置单测：读写/默认值/频率限制/投递计数（临时文件隔离） import { test, before, after } fr |
| `tests/platform-boss.test.mjs` | 2797 | // BOSS 直聘平台单测：解析纯函数（不碰真实浏览器/网络） import { test } from "node:test"; imp |
| `tests/plugin-admin.test.mjs` | 8185 | // tests/plugin-admin.test.mjs —— 插件管理单测（阶段 3：启停/列表/设置/市场安装） import {  |
| `tests/plugin-loader.test.mjs` | 6309 | // tests/plugin-loader.test.mjs —— 插件加载器单测（阶段 1 协议） // 覆盖：发现 manifest  |
| `tests/practice-editor.test.mjs` | 6744 | // 判题编辑器（原生态）回归护栏：三态上 CodeMirror 6 的原生那一半 // 背景：原生面板原来的"编辑器"是 textarea |
| `tests/practice-next.test.mjs` | 5040 | import { after, test } from "node:test"; import assert from "node:asse |
| `tests/practice-phone-review.test.mjs` | 5019 | // 手机评分回流 → 桌面推荐排序。 // // 真实缺陷：桌面发布的卡 sourceId 是 "practice:phone_targe |
| `tests/preload-stream-events.test.mjs` | 4238 | // preload 流式桥回归护栏（闭环清查）：SSE 事件必须按类型送到正确的回调 // 背景：streamPromise 把 type |
| `tests/preset-skills.test.mjs` | 4944 | // 预设技能测试：5 个内置技能加载/形态/工具路由/mock LLM 跑通 import { test, before, after } |
| `tests/privacy-center.test.mjs` | 3235 | // 数据主体权利：导出不含 settings/密钥；清除必须 confirm="DELETE" 且写安全事件 import test, { |
| `tests/project-deep-dive.test.mjs` | 8851 | // 工单「仓库证据与项目拷打」交付三回归：从文档进入追问与复测 // // 验收口径（对照工单原文）： |
| `tests/project-doc.test.mjs` | 7406 | // project-doc skill 测试：分步生成 / 源码外信息注入 / 打磨循环 / 覆盖校验 / 缩水保护 // mockLLM |
| `tests/project-evidence.test.mjs` | 9951 | // 工单「仓库证据与项目拷打」交付二回归：证据整理 → 学习文档 // // 验收口径（对照工单原文）： |
| `tests/project-guide.test.mjs` | 8767 | // project-guide 技能测试（工单 docs/project-guide功能工单.md） // 路径穿越防护 / 大小限制 / |
| `tests/prompt-guard.test.mjs` | 4272 | // prompt-guard 测试：注入检测 / untrusted 包裹 / 正常内容不误伤 / agent 端到端 import {  |
| `tests/protocol-guard.mjs` | 4678 | // node:test 协议通道守卫（2026-09-11 定位的真实 CI 事故） // // 事故：CI 上 tests/integr |
| `tests/protocol-guard.test.mjs` | 4055 | // node:test 协议通道守卫的回归测试。 // 背景见 tests/protocol-guard.mjs：CI 上 integra |
| `tests/question-candidates.test.mjs` | 9782 | // P1 岗位缺口候选题回归：三组输入 / 幂等归并 / 采纳写回 / 五种判分 // ① 有相关面经 ② 重复采集 ③ 无相关面经（题库 |
| `tests/quiz.test.mjs` | 13378 | // quiz.mjs 单测：复习选择题（懒生成/校验/抽题洗牌/判分记录） import { test, beforeEach, afte |
| `tests/rag-pipeline.test.mjs` | 10962 | // rag 流水线测试：全量重建采集（md 切片/去重/kind + DB 资产）/ RAG 问答闭环 / 增量更新（增改删） // 轻量 |
| `tests/rag.test.mjs` | 10097 | // rag.mjs 测试：混合检索（FTS5 id 关联 + 向量通道）/ RAG 问答降级 / 增量更新 import { test,  |
| `tests/react-acm-tab.test.mjs` | 4938 | // React 版「专项练习」Tab 的 ACM 模式护栏（源码级，纯静态断言）。 // 断言五件事：① 存在「📐 核心代码 / 🖥️ |
| `tests/react-panel-code-editor-fallback.render.test.mjs` | 4023 | // React 版面板：手写轮代码作答的**兜底分支**（产物不可用 → textarea，绝不留空白作答区） // 2026-09-16 |
| `tests/react-panel-code-editor.render.test.mjs` | 4251 | // React 版面板：手写轮代码作答形态（jsdom + 真实构建产物，mock window.kanban IPC 桥） // 202 |
| `tests/react-panel.render.test.mjs` | 5398 | // React 版面板渲染交互测试（jsdom + 真实构建产物，mock window.kanban IPC 桥） // 验证渲染层功能 |
| `tests/react-panel.test.mjs` | 8634 | // React 版面板护栏（渲染层可替换性验证）： // ① main.mjs 有 React 窗口接线（同一 preload IPC 桥 |
| `tests/react-practice-tab.test.mjs` | 4328 | // React 版「专项练习」Tab 护栏（前端三态 CodeMirror 6 升级工单 · React 侧） // 断言四件事：① Pr |
| `tests/react-tabs.render.test.mjs` | 24958 | // React 版全 Tab（S1：驾驶舱 / 知识库）渲染测试——jsdom + 真实构建产物 + mock fetch（同一 HTTP |
| `tests/readiness-coverage.test.mjs` | 22361 | // 就绪度闭环 · 分母口径与落库健壮性（针对独立验收 D4 / D5 的补强用例） // // 背景：docs/验收报告-就绪度闭环.m |
| `tests/readiness-degrade.test.mjs` | 22234 | // 就绪度闭环 · 降级路径 / 表缺失容错 / resource 真实性 / 今日清单单测 // // 锁的回归（AC7、AC5、定稿  |
| `tests/readiness-jd-focus.test.mjs` | 12275 | // 工单「按岗位备考」回归：JD 原句（quote）/ 最近练习证据 / 15 分钟 quickPick / 未测摸底 / 两份 JD 首 |
| `tests/readiness-mutation.test.mjs` | 22093 | // 就绪度闭环 · AC10 反向验证：把**错误实现**注入进来，证明前面那些断言真的有牙齿 // // 为什么要这个文件：一组全绿的单 |
| `tests/readiness-normalize.test.mjs` | 13179 | // 就绪度闭环 · 考点归一化（AC4 的关键一环：JD 写法 ≠ 题库写法时缺口还能不能匹配上） // // 锁的回归（v0.2 定稿  |
| `tests/readiness-panel-render.test.mjs` | 22927 | // 就绪度面板渲染护栏（jsdom 真加载经典脚本，非静态字符串断言） // // 为什么需要它（2026-10-17 实测由来）：开发期 |
| `tests/readiness-priority.test.mjs` | 20256 | // 就绪度闭环 · priority（优先级）、need 映射与缺口rebuild 单测 // // 锁的回归（docs/迭代设计-目标岗 |
| `tests/readiness-routes.test.mjs` | 22349 | // 就绪度闭环 · 路由层白盒单测（/api/readiness/* 的 7 条 withContract 路由） // // 为什么必须 |
| `tests/readiness-score.test.mjs` | 12484 | // 就绪度闭环 · 就绪度公式（四档值 + 可缺席权重 + coverage）单测 // // 锁的回归（v0.2 定稿 §D + 评审第 |
| `tests/recommend.test.mjs` | 2427 | // tests/recommend.test.mjs —— 今日推荐分类与轮转去重单测 // 背景：旧分类把 discover 目录（巡检 |
| `tests/recommendation-exposure.test.mjs` | 5382 | // 推荐曝光埋点回归：recommendation_events（v15）+ 周回顾指标①真实曝光分母。 // 不调模型：全部本地 SQL |
| `tests/renderer-bundle-fresh.test.mjs` | 2153 | // 渲染产物新鲜度（内容哈希口径）：源码内容改了但 bundle 没重建 → 这里红 // 背景（2026-09-11）：旧的 check |
| `tests/renderer-sizes.test.mjs` | 4877 | // 三态对比展示（前端三态并行展示工单任务 4）测试 // ① 对比卡数据"真实"：renderer-sizes.js 的字节数必须与磁盘 |
| `tests/repo-analyze.test.mjs` | 10311 | // 工单「仓库证据与项目拷打」交付一回归：读取截断与版本问题 // // 锁的行为（对应验收口径）： |
| `tests/retest-demo.test.mjs` | 2184 | // 演示模式护栏：预置评分必须明确标注，且只能走独立库（绝不污染个人备考库） import { test } from "node:tes |
| `tests/retest.test.mjs` | 5918 | // 定点复测（Spring 迭代）护栏：状态机 / 幂等 / 答案先写评分后写 / 独立通过才清薄弱点 // 关键：防"学完就算会了"的假 |
| `tests/retrieve-relevant.test.mjs` | 3465 | // 编排能力缺口工单 T4：相关记忆检索注入（retrieveRelevant——query 相关优先） import { test, b |
| `tests/review-go-challenge.test.mjs` | 3933 | // 复习卡「✍️ 去做题」入口 + gotoChallenge 跨模式回退 护栏（2026-09-16） // 背景：复习卡（答错自动建卡 |
| `tests/review-routes.test.mjs` | 4538 | // review 路由契约测试（TS 升级发现并修复的真实缺陷回归护栏） // 缺陷：/api/review/feedback 与 /ap |
| `tests/review-terminal-states.test.mjs` | 5292 | // 复习终态回归护栏（闭环清查）：错题本门槛与重练队列终态 // 背景：① 错题本 SQL 曾排除"首刷那次答错" → 门槛被抬成"要错  |
| `tests/review.test.mjs` | 24511 | // review.mjs 单测：FSRS 复习卡调度（临时 DB 隔离） import { test, beforeEach, after |
| `tests/routes-registry.test.mjs` | 7439 | // 路由注册表回归测试：把 widget.mjs 的全部域路由注册到 fake router， // 断言关键路径齐全（防纵向拆分再次丢路 |
| `tests/rss.test.mjs` | 6314 | // RSS 聚合测试：fetchRss（假 parser 注入）+ buildDigest（LLM 注入：成功/失败/垃圾/去重/上限）  |
| `tests/sandbox-listtree-helpers.test.mjs` | 3988 | // 链表/树沙箱构造器 护栏（2026-09-16）：__buildListNode__/__listToArray__/__buildT |
| `tests/sandbox.test.mjs` | 9480 | // 判题沙箱测试（第二轮任务 ③：最危险组件补盲区） // lib/sandbox-runner.ts（worker 线程）+ lib/s |
| `tests/scenarios.test.mjs` | 5991 | // 场景装配单测（Phase P1）：事件→场景匹配/优先级/兜底/切换幂等/状态持久化 import { test } from "no |
| `tests/scheduler.test.mjs` | 15501 | // scheduler.mjs 单测：持久化定时任务（临时 DB + 注入时钟 + 注入 executes，全离线，无真实定时器） imp |
| `tests/scoring-rubric-synonyms.test.mjs` | 2627 | // 判分器误判修复回归（来自 P1 人工标注样本）： // ① 中英等价答法（microtask/macrotask）不能被通用规则判成漏 |
| `tests/security-events.test.mjs` | 3622 | // 安全事件台账 + 哈希链回归：追加记录、脱敏、汇总、篡改定位、MCP 门控接入、自检安全项 import test, { before |
| `tests/security-modules.test.mjs` | 3017 | // 安全模块最小用例集（测试与 CI 工单任务 3①）：win-toast 注入 / chrome-cookies 失败可见 / eval |
| `tests/security-privacy-routes.test.mjs` | 3767 | // 安全/隐私路由闭环：GET /api/security/report、GET /api/privacy/export、POST /ap |
| `tests/self-assess.test.mjs` | 4918 | // 薄弱点闭环工单任务 1：知识树三档自评摸底测试 // 覆盖：自评"不会"写入薄弱点+入清单 / "一般"写掌握度 / "熟悉"不采信（ |
| `tests/self-check.test.mjs` | 8657 | // 系统自检测试：表堆积自动清理 / 产出污染检测 / 巡检停摆 / LLM 失败率 / 错误日志 / 正常态 import { test |
| `tests/short-interview-grading.test.mjs` | 6314 | // 短面试判分回归：3 个人工审过的考点 × 三类答案（正确改述 / 只答一半 / 明确答反）。 // 要求：正确改述必须判过（不能只认原 |
| `tests/short-interview-retest.test.mjs` | 16708 | // 手机漏点 → 桌面定点复测：串起"同一考点一条任务"的完整链路。 // 覆盖：重复点击/网络重试只产生一条请求与一条任务；跨来源复用同 |
| `tests/short-interview.test.mjs` | 5677 | // 短面试后端护栏：三题会话 / 中途续接 / 同 submission 重评不重复写 / 漏答给出复习任务 import { test  |
| `tests/similarity.test.mjs` | 4714 | // 相似度引擎统一工单任务 4：已知案例测试集（回归保护——不再"改一个漏一个"） // 9 个误判案例（必须不相似）+ 3 个正确案例（ |
| `tests/skills.test.mjs` | 7004 | // skills 插件机制单测：SKILL.md 声明 + skill.mjs 合并 + 工具/权限/hooks/提示注入 import  |
| `tests/speech-queue.test.mjs` | 7306 | // speech-queue 测试：切句规则 + 串行队列行为（纯逻辑，无播放依赖） import { test } from "node |
| `tests/speech-segment.test.mjs` | 5823 | // tests/speech-segment.test.mjs —— 长音频分段（真实面试回答跨句串位修复）+ 术语/同音词纠错 // 背 |
| `tests/speech-sherpa.test.mjs` | 3561 | // tests/speech-sherpa.test.mjs —— sherpa-onnx 引擎分支单测（SPEECH_ENGINE=sh |
| `tests/speech-terms.test.mjs` | 2711 | // tests/speech-terms.test.mjs —— 语音识别术语纠错（中文 ASR 对英文术语识别差的补偿） // 背景：s |
| `tests/speech-whisper.test.mjs` | 1625 | // tests/speech-whisper.test.mjs —— whisper fallback 引擎分支单测（SPEECH_ENG |
| `tests/sse-contract.test.mjs` | 3847 | // SSE 契约测试（Phase 2 §3.6）：事件序列化 → 反解 → safeParse；"字段改名"用例证明契约拦漂移。 // 漂 |
| `tests/study-acm-explain.test.mjs` | 9197 | // 讲解按题目形态分流 + 题目↔清单闭环 护栏（2026-09-16） // 背景（用户实测反馈）："学习清单对算法的讲解不好——Lee |
| `tests/study-due-semantics.test.mjs` | 2801 | // 清单「待复习」口径回归护栏（闭环清查）： // 原实现把从未复习过的新卡（fsrs_due=0）按"创建超 1 天"也算到期 → 实测 |
| `tests/study-files.test.mjs` | 5689 | // study-files.ts 单测：讲解文件查找/文件名安全化/规范化 import { test, beforeEach, afte |
| `tests/study-groups.test.mjs` | 5969 | // study-groups.ts 测试：大类归一化（仅临时 DB 供 knowledge 知识树，独立直测） // 纵向拆分第 4 刀： |
| `tests/study-llm.test.mjs` | 13208 | // study.mjs 单测（LLM 依赖部分）：generateStudyPlan / answerReview // mock llm |
| `tests/study-notes-learn.test.mjs` | 4018 | // study-notes-learn.ts 单测：讲解存档 → 学习清单（列表/单条/全部/增量/频率 level） import {  |
| `tests/study-routes.test.mjs` | 17117 | // study 路由异常路径测试（讲解存档链路）：生成失败不写档 / 文件不存在拒绝追加 / 素材过短拒绝 / 集成链路 // 覆盖盲区根 |
| `tests/study-topic.test.mjs` | 2166 | // study-topic.ts 测试：topic 归一化 + 相似判定（零依赖零 mock——纯函数独立直测） // 纵向拆分第 4 刀 |
| `tests/study.test.mjs` | 11333 | // study.mjs 单测（无 LLM 部分）：清单 CRUD / 勾选 / 复习出题（临时 DB 隔离） import { test, |
| `tests/subagent-v2.test.mjs` | 5345 | // Subagent v2 测试：agent loop（工具调用+循环+反馈）/ 工具执行 / 安全 / 兼容退化 import { te |
| `tests/subagent.test.mjs` | 3889 | // subagent 编排单测：独立执行器 + agent 集成（spawn_subagent 工具） import { test, be |
| `tests/tech-visibility.test.mjs` | 3576 | // 技术可见化护栏（阶段 3）：把"技术怎么工作"显式呈现在产品里，而不是只躺在代码/README。 // 三处：① 就绪度证据链 ② 复 |
| `tests/terminal-states.test.mjs` | 13978 | // 终态补齐回归护栏（闭环清查第五批③）： // ① schedule_events 只有写与读，没有删除入口——解析错的/已取消的邀约永 |
| `tests/today-brief.test.mjs` | 4042 | // today-brief.mjs 单测：今日任务聚合（计划配额/到期卡/薄弱点/清单未完成）+ 播报文案 import { test,  |
| `tests/todo-context.test.mjs` | 2811 | // todo 任务清单 + context-meter 上下文计量单测 import { test, before, after } fr |
| `tests/tool-policy.test.mjs` | 6858 | // tool-policy.mjs 单测：工具策略分层（override > profile > default > builtin）+  |
| `tests/tool-result-roundtrip.test.mjs` | 3241 | // >8K 工具结果落盘/回读链路回归护栏（闭环清查）： // 写端 exec-utils.toolResultContent（认 MIA |
| `tests/trace.test.mjs` | 7804 | // trace.mjs 单测：LLM/工具调用入库 + 统计视图（临时 DB 隔离） import { test, after } fro |
| `tests/tts-client.test.mjs` | 3781 | // TTS 客户端测试（mock HTTP 服务，不依赖 GPU/真实 worker） import { test, before, af |
| `tests/ui-contrast.test.mjs` | 9040 | // 对比度回归护栏（2026-09-16）：正文压在壁纸上 = 可读性缺陷，用**像素实测**钉住，防"改样式时又把它弄回去"。 // 由 |
| `tests/ui-render-geometry.test.mjs` | 5248 | // 真浏览器几何护栏（2026-09-16）：jsdom 不做排版，量不出宽高——"编辑器被压成一条窄条"这类 // 布局塌陷它永远发现不 |
| `tests/vad.test.mjs` | 3364 | // tests/vad.test.mjs —— 语音 VAD 裁剪单测 // vad.js 是浏览器普通 script（挂 window） |
| `tests/validate-evaldata.test.mjs` | 4205 | // validate-evaldata.mjs 自测 + 真数据合法性（Phase 评测 W1） // 验收 §8.1：校验器全绿；故意塞 |
| `tests/voice-pack.test.mjs` | 5084 | // voice-pack.mjs 单测：语音播放互斥 + 防抖 + 长句保护（mock spawn 控制播放进程状态） // 时序用 mo |
| `tests/vue-interview-speech.test.mjs` | 3614 | // Vue 版模拟面试「语音作答」回归护栏（前端三态补齐工单第 ⑨ 种样子货） // 历史：React 面试 Tab 已支持语音作答，Vu |
| `tests/vue-practice-tab.test.mjs` | 8851 | // Vue 版「专项练习」Tab 源码级护栏（前端三态并行展示工单任务 3 补口）： // Practice.vue 是唯一带 CodeM |
| `tests/vue-review.test.mjs` | 3418 | // Vue 复习面板 P0 修复验证（useReview.js）： // ①真实队列加载（r.due + c.topic 映射）；②评分数 |
| `tests/vue-tabs.render.test.mjs` | 24579 | // Vue 版全 Tab 渲染测试（复习/驾驶舱/知识库/清单/爬取/校招/对话/面试）——jsdom + 真实构建产物 + mock I |
| `tests/web-search.test.mjs` | 2699 | // web-search.mjs 单测：Bing 搜索结果解析 / 去重 / 失败降级（注入 fetchFn seam——2026-08  |
| `tests/weekly-review.test.mjs` | 5125 | // P2 周回顾回归：三项有分母的指标 + 已练/仍漏答/已验证记录入口。规则统计，不调模型。 import { test, before |
| `tests/widget-auth.test.mjs` | 10507 | // widget-auth.ts 单测：token 提取 / 轮询 / 注入判断 / fetch 包装 / 健康探测 URL // 全 f |
| `tests/widget-core.test.mjs` | 10414 | // widget-core.mjs 单测：覆盖 token 认证 + 爬取互斥等原先只能靠 HTTP 集成测试间接覆盖的核心逻辑 // 全 |
| `tests/zhenti.test.mjs` | 7870 | // zhenti 真题搜集测试：双轨过滤（大厂技术真题 + 平台模拟卷）/ 入库去重 / 清单查询 import { test, befo |

## 六、口径与限制

- 引用关系为静态 import/require 解析（含相对路径与 #lib 别名）；动态拼接的路径（如模板字符串）可能漏检。
- 测试可达为传递闭包：从 tests 出发沿 import 图可达即算覆盖，非行覆盖率。
- 路由调用方按 UI/desktop/main/preload/mobile/scripts 文本命中统计；可能因拼接字符串出现误判，已在 §四 逐条人工分类。
