# Mashiro 全仓排查 · 按产品功能定位（2026-12-20）

定位基准：本地优先的 AI 备考教练 —— **目标岗位 → 考点缺口 → 推荐练习 → 项目追问 → 手机补练/跨域回流 → 定点复测 → 掌握状态 → 周回顾**。
方法：静态扫描路由/UI 入口/数据表/文档声称，不调用模型。结论均给出证据位置。

> **修复状态（2026-12-20 全量修复，已落地并重跑审计）**
> - 高优断点已全部接线：周回顾 → 驾驶舱区块（`dashboard-weekly`）；候选题 → 就绪度面板「从岗位缺口生成候选题」+ 做题回流自动写回原考点（`generate-from-gaps` / `applyChallengeFeedback → writeBackByChallenge`）。
> - 其余原无 UI 入口：知识库精排检索/段落索引统计/追问转复习卡、复测作答记录/关闭任务/回看原追问、今日专注统计、抓取岗位详情均已接入对应面板。
> - 死代码与重复路由已清理：删除 `lib/contracts/common.*`；移除 `/api/knowledge/search`、`/api/agent/sessions`、`/api/expression/actions`、`/api/retest/learn`、`/api/candidates/upsert`（功能由既有内部函数/等价路由保留）。
> - 对话多会话修复：原生面板启动恢复上次/最近会话并载入消息；React/Vue 的「新会话」假选项改为真实新建 `s-` 会话 id，发送不再落回 `default`。
> - 复跑审计：路由 164→160，无 UI 调用方路由 22→7（均为内部/自动化/框架/集成调用，无 DEAD 缺口）；无 UI 调用方功能断点 0。最新明细见 `docs/Mashiro-全仓文件审计报告.md`。以下原始排查内容保留作历史对照。

---

## 一、结论摘要

| # | 发现 | 严重度 | 说明 |
|---|---|---|---|
| 1 | **周回顾（P2）后端有路由，前端 0 入口** | 高 | `/api/weekly/review` 有 lib/契约/路由/测试，但 `desktop/`、`mobile/` 全文无引用 → 用户无法看到周回顾 |
| 2 | **候选题「生成」无 UI 触发、写回无调用方** | 高 | UI 只调 `/api/candidates/list` 和 `/adopt`；`/api/candidates/generate`、`/upsert`、`/write-back` 只有测试调用 → 「缺口→生成→写回」三条链路用户点不到 |
| 3 | ~~README 声称 MCP 用 `data-detect.ts`，实际未引用~~ **已更正** | — | 复检发现 `lib/data-detect.ts` 被 `bin/mashiro-mcp.mjs`（npm bin 入口）引用并设置 `MIANSHI_DATA_DIR`，随后 `import("../mcp-server.mjs")`。此前漏扫 `bin/` 导致误判；README 实质成立 |
| 4 | **`tts-gpt-sovits.ts` 仅测试引用** | 低 | 客户端存在未接入；`contracts/common.ts` 是真死代码（无任何引用） |
| 5 | **22 条路由无 UI 调用方**（9 DEAD / 5 TEST-ONLY / 2 SCRIPT-ONLY / 4 CALLED / 2 拼接） | 低-中 | 见 §四；逐条分类见 `route-noUI-classified.json` |
| 6 | 其余核对 | — | 数据表无「只写不读」；演示模式用独立 `retest-demo.db`，不污染真实库；`retest/learn` 为服务端内部调用，非缺口 |

---

## 二、按产品闭环逐段核对

| 闭环环节 | 后端 | UI 入口 | 测试 | 判定 |
|---|---|---|---|---|
| 目标岗位 → JD 考点抽取 | ✅ `readiness` | ✅ 就绪度面板 | ✅ 9 个测试文件 | 通 |
| 岗位推荐 / 今日行动 | ✅ | ✅ 就绪度面板（hero） | ✅ | 通 |
| 项目追问（三层） | ✅ `deepdive` | ✅ `panel-study.js` 调 start/answer/review/retest/docs | ✅ | 通 |
| 候选题（列表/采纳） | ✅ | ✅ 就绪度面板「💡 岗位候选题」 | ✅ | 通 |
| 候选题（**生成/写回**） | ✅ | ❌ 无 UI 触发 | ✅ 仅测试 | **断点** |
| 手机补练 / 离线评分回流 | ✅ card-sync 服务 | ✅ mobile/www | ✅ 6 个测试文件 | 通 |
| 定点复测 | ✅ `retest` | ✅ 就绪度面板 / 短面试末题 | ✅ | 通 |
| 掌握状态更新 | ✅ readiness/writeBack | ✅（经做题链路） | ✅ | 通 |
| 今日简报 | ✅ today-brief | ✅ `panel-jobs.js` 拉 `/api/today-brief` | ✅ | 通 |
| 多源 Agent 感知 | ✅ agent-timeline | ✅ `panel-jobs.js`（dsh/opencode/codex/claude-code 图标） | ✅ | 通 |
| **周回顾（P2 三项指标）** | ✅ `weekly-review` + 路由 | ❌ **0 入口** | ✅ 仅测试/脚本 | **断点** |

---

## 三、关键断点详述

### 1. 周回顾无入口（高）
- 后端：`lib/weekly-review.ts` + `lib/contracts/weekly.ts` + `plugins/job-hunter/routes/weekly.ts`（1 条路由 `/api/weekly/review`），已注册进 `server.ts`。
- 前端：`desktop/`、`mobile/` 全文检索 `weekly` / `周回顾` → **0 命中**（仅 `scripts/verify-p2-continuity.mjs` 与测试引用）。
- 影响：P2 的「周回顾展示已练/仍漏答/已验证及三项指标」用户界面不可达，只能调接口/跑脚本。
- 建议：在 `panel-jobs.js` 驾驶舱（已有 `/api/dashboard` 周报区块）或就绪度面板增加「📅 周回顾」卡片，渲染 `metrics` 三项 + `records`（`practiced/stillMissing/verified`），带 `basis` 口径说明。

### 2. 候选题生成与写回无 UI（高）
- 前端只调：`/api/candidates/list`（1090/1114 附近）、`/api/candidates/adopt`（508）。
- 无调用方：`/api/candidates/generate`、`/api/candidates/upsert`、`/api/candidates/write-back`（仅 `tests/candidate-routes.test.mjs` 调用）。
- 影响：「岗位缺口 → 生成候选题」需要外部脚本；「练习结果写回原考点」也未接入做题完成回调（`writeBackToGap` 只被路由/脚本/测试调用）。
- 建议：候选题卡片加「生成候选题」（调 generate，把 readiness gaps 转 items）；采纳后的做题完成回调里接入 `write-back`（或由 `practice` 提交链路按 `adoptedChallengeId` 反查候选并写回）。

### 3. data-detect 误判更正（2026-12-20 复检）
- 初次排查漏扫了 `bin/`：`lib/data-detect.ts` 实际被 `bin/mashiro-mcp.mjs` 引用（`resolveDataDir()` → 设置 `MIANSHI_DATA_DIR`），随后 `await import("../mcp-server.mjs")`。
- 因此「README 声称与实现不一致」**不成立** → 撤回该条。README 的写法可更准确（入口是 `bin/mashiro-mcp.mjs`）。

### 4. tts-gpt-sovits 孤岛（低）
- 仅 `tests/tts-client.test.mjs` 引用；README 已写「实时 TTS 待复验/暂缓」。
- 建议：保留则可，但文档需说明「客户端存在、未接入」。

---

## 四、22 条无 UI 调用方的后端路由（含分类）

`/api/candidates/upsert`、`/api/candidates/generate`、`/api/candidates/write-back`、`/api/deepdive/back`、`/api/focus/stats`、`/api/jobs/fetch-details`、`/api/knowledge/search`、`/api/knowledge/paragraphs/stats`、`/api/knowledge/paragraphs/search-reranked`、`/api/knowledge/followups-to-cards`、`/api/platforms/search`、`/api/platforms/apply`、`/api/expression/actions`、`/api/agent/sessions`、`/api/retest/learn`、`/api/retest/close`、`/api/weekly/review`

分类：
- **产品功能缺口（需接）**：`candidates/generate|upsert|write-back`、`weekly/review`
- **服务端内部已调用（非缺口）**：`retest/learn`（`lib/review.ts:478`、`lib/study-plan.ts:364` 内部直接调 `markLearned`）
- **疑似预留/外部集成/死路由**：其余（用 UI 可能走 preload/IPC，需逐个确认；本轮只列清单不擅自删）

---

## 五、健康项（核对通过）

- **数据表**：32 张表均有读写引用，无「只写不读」表。
- **演示隔离**：`MIANSHI_DEMO_MODE=1` → 独立 `retest-demo.db`，不写真实库（`lib/db.ts:13-17`）。
- **lib 传递覆盖**（`scripts/audit-coverage.mjs`）：144 个 lib ts 中 137 个测试可达；7 个无测试；`contracts/common.ts` 为真死代码；`tts-gpt-sovits.ts` 仅测试；`data-detect.ts` 经 `bin/mashiro-mcp.mjs` 可达（非孤岛）。
- **测试门禁**：全量 1596 单元 + 40 集成全绿；lint/typecheck 0。
- **路由规模**：17 个路由文件、164 条 API（22 条无 UI 调用方，见 §四）。

---

## 六、建议处理顺序

1. **补周回顾 UI 入口**（P2 交付可见化）
2. **候选题生成 + 写回接入正常页面/做题回调**（P1 闭环）
3. ~~修正 README 的 data-detect 声称~~（已撤回：实际被 bin/mashiro-mcp.mjs 引用）
4. 清理/确认 22 条无 UI 路由：其中 9 条 DEAD、5 条 TEST-ONLY、2 条 SCRIPT-ONLY 见全仓审计报告 `docs/Mashiro-全仓文件审计报告.md`

> 本次仅排查，未改动上述代码（除已单独提交的 `4133baa`：端点去重 + headers 白名单修复）。
