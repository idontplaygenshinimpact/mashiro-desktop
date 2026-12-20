# Mashiro 备考教练 · P0/P1/P2 交付清单

2026-12-10 · WorkBuddy 实施与自测 · 基线提交 `ae51c2d4e8f2f3ebd00d46907434ffece9b99f81`（阶段 1 代码 `0bc3866`）

## 一句话结论

用「目标全栈 JD + Mashiro 项目 + 离线同步考点」跑通了 P0 真实闭环，并补齐 P1 岗位候选题、P2 周回顾两项新能力。**跨端回流、项目追问、岗位推荐、三组候选题输入、完整复测链均有可复跑证据**；物理真机、真实面经抓取、一周自然观察、全量文档生成按环境限制标为待验，未预填。

## 阶段验收记录

| 阶段 | 记录 |
|---|---|
| P0 | [Mashiro-备考教练P0-验收记录.md](Mashiro-备考教练P0-验收记录.md) |
| P1 | [Mashiro-备考教练P1-验收记录.md](Mashiro-备考教练P1-验收记录.md) |
| P2 | [Mashiro-备考教练P2-验收记录.md](Mashiro-备考教练P2-验收记录.md) |

## 关键结果（真实执行）

| 能力 | 结果 | 证据 |
|---|---|---|
| 模型通道接入 | opencode go key 可用；补 provider 自定义头（x-opencode-session） | `tests/llm-provider-headers.test.mjs`；真实验证 4.7s |
| 按岗位推荐 | 同一学习记录，A 首选「防抖」/ B 首选「跨端组件」，各带 JD 原句 | `data/p0-acceptance/jd-switch-result.json` |
| 项目追问 | 三层追问 + 三条源码引用人工核对通过；漏点归并 1 条 | `data/p0-acceptance/deepdive-result.json` |
| 真实模型生成 | 单步生成 1943 字草稿（15.6s，4 文件），符号真实；**全量生成未完成** | `real-docgen-draft.md`、`logs/docgen*.log` |
| 跨端回流 | `verify:card-sync-e2e` 全过；Electron 端到端 **26/26** | `logs/card-sync-e2e.log`、`logs/phone-review-e2e-local2.log` |
| 岗位候选题 | 三组输入全过；采纳→作答→写回；记录 2 类判分误判 | `data/p0-acceptance/p1-candidates-result.json` |
| 连续复测 | 漏答→换问法→通过→已验证→掌握更新；三项指标 1/1 | `data/p0-acceptance/p2-continuity-result.json` |
| 多源 Agent | 四源真实回填 615 会话；并发隔离通过 | `data/p0-acceptance/agent-sources-result.json` |

## 工程门禁

干净环境（`env -u NODE_TLS_REJECT_UNAUTHORIZED`，宿主预置的该变量会让 2 项 TLS 测试假红）：

| 命令 | 结果 |
|---|---|
| `npm run lint` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npm run typecheck:desktop` | exit 0 |
| `npm test` | **1588 单元 + 40 集成全绿**，0 失败 / 0 跳过 |
| `npm run verify:card-sync-e2e` | exit 0，全链路通过 |
| `node scripts/verify-phone-review-e2e.mjs` | 26/26 |

日志：`data/p0-acceptance/logs/final-gates2.log`。本轮新增回归：llm-provider-headers 1、question-candidates 6、candidate-routes 2、weekly-review 4（合计 13 条），均做过反证或边界断言。

## 新增能力（代码）

- `config.mjs` / `lib/llm.ts`：provider 自定义请求头（过滤注入、关键头保护）
- `lib/db.ts` v14：`question_candidates` 表
- `lib/question-candidates.ts` + 契约 + 路由 + 就绪度面板候选题区块：岗位缺口→候选题→纳入练习→写回
- `lib/weekly-review.ts` + 契约 + 路由：三项有分母的周报指标
- `lib/retest.ts`：补「离线同步」预测题（两问法，P0 贯穿考点可复测）
- `desktop/renderer/panel-readiness.js`：候选题 UI（来源/原句/判据/待核对/纳入）

## 可复跑脚本

`scripts/verify-p0-jd-switch.mjs`、`scripts/verify-p0-deepdive.mjs`、`scripts/verify-p1-candidates.mjs`、`scripts/verify-p2-continuity.mjs`、`scripts/verify-agent-sources.mjs`

## 待验条目（明确未完成）

1. **物理真机**：无 adb / 无设备。飞行模式评分→强停重开→补传一次→桌面刷新；一题/三题末题判据与复测入口的真机画面。
2. **Electron GUI 双 JD 结果图**：生产链路数据已产出，GUI 截图未采集。
3. **真实面经抓取**：本轮用模拟采集结果（含真实链接/原句形状），未实际登录抓取。
4. **全量文档生成**：两个模型长链均超时（19min / 10min）已停止，仅单步真实生成留证。
5. **一周自然观察**：隔天换场景为 round 递增可控样例；需连续使用一周后复跑周回顾。

## 已修复（2026-12-20）

- **判分误判**：等价中英写法被误判 fail、关键词堆砌被误判 pass —— 已在 `lib/scoring-rubric.ts` 修复（通用兜底加同义词归一 + 关键词堆砌检测，人工判据路径不动）。复测 5 例全部符合预期，新增 5 条回归测试。详见 P1 验收记录与 `logs/final-gates3.log`。

## 变更与保留说明

- 首个提交 `d25b444`（52 文件）已包含 P0/P1/P2 主体；本次判分修复为增量提交。
- **`README.md` 的既有改动（+43/−19）与未跟踪的 `.workbuddy/` 全程未触碰。**
- key 仅经环境变量注入，未写入 `.env` 或任何入库文件；本轮（含判分修复）未再调用任何真实模型。
