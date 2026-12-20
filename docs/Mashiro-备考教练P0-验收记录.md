# Mashiro 备考教练 · P0 真实闭环验收记录

2026-12-10 · WorkBuddy 实施与自测 · 对应工单：[Mashiro 实施工单（用户下发）] · 样例：[data/p0-acceptance](../data/p0-acceptance)

口径：区分「真实执行」「脚本/HTTP 模拟」「环境阻塞」。凡未实际采集的证据（物理真机画面、Electron GUI 双 JD 截图、一周自然观察）均标为待验，不预填。

## 一、模型通道接入（本轮新增能力）

用户提供的 opencode go key 可用，但通道与仓库原客户端不兼容，已补齐。

| 项 | 内容 |
|---|---|
| 端点 | `https://opencode.ai/inference/go/v1`（原 `.env` 的 `/zen/go/v1` 已失效，HTTP 410） |
| 特殊要求 | 每次请求带 `x-opencode-session` 稳定会话头，否则 400 MissingSessionID |
| 可用模型 | `deepseek-v4.1-flash`、`glm-5.3-flash`（额度：周 7% / 月 12%） |
| 改动 | `config.mjs` provider 支持可选 `headers`（过滤 CR/LF 注入）；`lib/llm.ts` 端点携带并合并 headers，关键头（Authorization/Content-Type/Host/Connection/Content-Length）后置覆盖防篡改 |
| 回归 | `tests/llm-provider-headers.test.mjs`：自定义头生效 / 关键头不被覆盖 / 注入头被过滤 |
| 真实验证 | 通过仓库 `llmChat` 用 go 端点生成 IndexedDB 解释，4.7s 返回正确内容 |
| 安全 | key 仅经环境变量 `MIANSHI_PROVIDERS` 注入，未写入 `.env` 或任何入库文件 |

## 二、按岗位推荐（P0-1）

脚本：`scripts/verify-p0-jd-switch.mjs` → 结果 `data/p0-acceptance/jd-switch-result.json`。走 readiness 生产链路，同一份脱敏学习记录。

| 岗位 | 首选任务 | 依据 |
|---|---|---|
| A `jd-performance.txt`（性能/缓存/离线同步） | 防抖 | 有最近练习证据（做题未通过） |
| B `jd-component.txt`（组件库/React） | 跨端组件 | 未测，题库有可摸底题 |

- 首选随岗位变化；每个考点带 JD 原句 `quote`、最近练习 `recentPractice`、推荐 `reason`。
- B 清单 4 个考点全部可对照 JD 正文原句，无跨岗串入。
- 自动化回归 `tests/readiness-jd-focus.test.mjs` 另覆盖双 JD 差异、未测摸底、15 分钟 quickPick、minutes 参数。
- 待验：Electron GUI 的结果图（生产链路数据已具备，GUI 截图未采集）。

## 三、有源码证据的项目追问（P0-2）

脚本：`scripts/verify-p0-deepdive.mjs` → 结果 `data/p0-acceptance/deepdive-result.json`。

- 三层追问：实现（评分先写哪）→ 边界（重试如何去重）→ 证明（拿什么测试说服）。
- 三种作答：正确改述→`hit`；漏答→`miss`；无判据→`review`（保留原话）；同提交重放命中原结果。
- 漏点接复测：重复加入两次，活动任务仍 1 条（`rt_mxhhyuvnmvt2`）。
- 三条关键引用经主流程核对可点开，人工逐条核对内容支持结论：

| 结论 | 引用 | 核对 |
|---|---|---|
| 评分先写端侧 changes 流 | `lib/card-sync.ts:74` sync_changes 表 | ✅ |
| operationId 唯一去重 | `lib/card-sync.ts:79` operation_id TEXT UNIQUE | ✅ |
| 稳定题目 ID 修复推荐识别 | `lib/card-source.ts:17` + `tests/practice-phone-review.test.mjs:45` | ✅ |

**真实模型生成**：全量 `generateProjectDoc` 在本环境未完成——`deepseek-v4.1-flash` 跑 19 分钟因推理模型反复空响应重试（`logs/docgen.log`），`glm-5.3-flash` 跑 10 分钟未产出（`logs/docgen-glm.log`），均已停止，不写成通过。改以单步真实生成留证：`glm-5.3-flash` + 4 个真实源码文件（5923 字符）生成「离线同步」学习文档草稿，15.6s / 1943 字符（`data/p0-acceptance/real-docgen-draft.md`），抽查 5 个符号均真实存在、非编造。

## 四、跨端回流（P0-3）

### 4.1 接口层（真实执行）
`npm run verify:card-sync-e2e`：全链路通过，样卡 `cmxhhp9uu06069d9a`。拉卡 → CORS 204 → 评分补传 sequence 2（重复提交不增）→ 桌面今日读回 cursor 2 消费 1 条 → 重放不增。

### 4.2 Electron 端到端（真实窗口，26/26）
脚本 `scripts/verify-phone-review-e2e.mjs`，日志 `data/p0-acceptance/logs/phone-review-e2e-local2.log`。真实启动 Electron 43.2.0 + CDP 读取/刷新面板，手机侧用 APK 同一组 HTTP 接口模拟。

| 步骤 | 结果 |
|---|---|
| 桌面 IPC 发卡 | `{"ok":true}`，联机服务收 v1 |
| 手机 Hard 评分 | 一次成功；同 operationId 重放 seq=2 不重复计分 |
| 只点界面「刷新」 | 推荐升到目标题，理由「手机复习标记为未掌握」，窗口未重载 |
| 手机漏点接复测 | 到期接口取到原任务 `rt_mxhiic36u8et`；刷新后复测行更新且仍指原任务 |
| 任务归并 | 未完成任务 1 条；任务 ID 不变；错因刷新为手机漏点 |
| 评分证据 | `source_id=practice:phone_target · 牛客 TOP101`、`rating=1`、`linked=1` |

截图（本机 Electron 环境生成，非物理真机）：`docs/assets/phone-review/01-before-review.png`、`02-after-review.png`、`03-panel-after-retest.png`。

环境适配（未改业务逻辑）：脚本原硬编码真机 IP `172.16.12.137` 导致本机连接超时，改为可用 `MIANSHI_E2E_SYNC_URL` / `MIANSHI_E2E_CERT_DIR` 覆盖（默认值不变）；截图改 boundingBox + clip 绕过持续动画的「元素不稳定」超时。

### 4.3 模拟环境验收（2026-12-20 补充，11/11）

脚本 `scripts/verify-mobile-sim.mjs` → 结果 `data/p0-acceptance/mobile-sim-result.json`，截图 `data/p0-acceptance/mobile-sim/`。用真实 Chromium + 持久化 profile + 自签 CA HTTPS + 移除 `AbortSignal.timeout` 跑完链路，**全程不调用模型**。

| 步骤 | 结果 |
|---|---|
| HTTPS 自签 CA 服务（SAN=127.0.0.1） | ✅ 真实 TLS，对齐 APK 网络层 |
| 桌面发布可追溯卡 | ✅ `practice:sim_lru · 牛客 TOP101` |
| 旧 WebView 降级 | ✅ 移除 `AbortSignal.timeout` 后不崩 |
| 拉卡（390×844 移动视口） | ✅ |
| 飞行模式评 Hard | ✅ 先写本机，待同步=1 |
| 强杀重开（关 context 再开，复用 profile） | ✅ 凭据持久化、待同步队列从磁盘恢复 |
| 恢复网络补传 | ✅ rating=1、version=2、到期时间前移 |
| 重放同一 operationId | ✅ 服务端去重（HTTP 400，不重复计分） |
| 短面试入口 | ✅ 末题判据/复测入口由 `card-sync-client.test.mjs` 既有回归覆盖 |

**模拟能覆盖**：HTTPS、移动视口、离线评分、进程级强杀重开、补传幂等、旧 WebView 降级、末题入口。
**模拟覆盖不了（仍待真机）**：触摸手感、键盘弹出遮挡、系统返回键、Android 进程回收时机、真机 WebView 版本差异。

### 4.4 阻塞 / 待用户真机复验
无 adb、无物理设备。**物理交互与真机画面**仍需用户在荣耀 70 Pro（Android 14）复验；逻辑链路已在 4.3 的模拟环境与 4.2 的 Electron 端到端中完整覆盖，不伪造真机结论。

## 五、质量门禁（真实）

| 命令 | 结果 |
|---|---|
| `npm run lint` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npm run typecheck:desktop` | exit 0 |
| `npm test` | 1576 单元 + 40 集成全绿，0 失败 / 0 跳过 |
| `npm run verify:card-sync-e2e` | 通过（见 4.1） |
| `node scripts/verify-phone-review-e2e.mjs` | 26/26（见 4.2） |

日志：`data/p0-acceptance/logs/`。本轮新增回归 1 条（llm-provider-headers），做过"回退即失败"确认（去掉 extraHeaders 合并则自定义头用例必红）。

## 六、P1 / P2 状态

- **P1 岗位题源**：仓库无「岗位缺口→候选题→纳入练习→写回」链路（无候选数据表/路由/UI），属工单阶段 2 新功能开发，本轮未实现。真实面经抓取另依赖 cookie/网络。
- **P2 连续备考**：现有今日简报、勿扰、定点复测、续评、掌握状态写入有基础；「周回顾三项指标」未见实现。隔天/一周自然观察依赖真实日期，无法在本轮预填。
- 多源 Agent 感知（DSH/OpenCode/Codex/Claude Code）逐源真实时间线与并发隔离：本轮未采集。

## 七、交付物清单

| 项 | 路径 |
|---|---|
| 本验收记录 | docs/Mashiro-备考教练P0-验收记录.md |
| 固定样例（双 JD / 脱敏学习记录） | data/p0-acceptance/jd-*.txt、learning-record.md |
| 验证进展与边界 | data/p0-acceptance/P0-验证进展.md |
| 可复跑脚本 | scripts/verify-p0-jd-switch.mjs、scripts/verify-p0-deepdive.mjs、tests/llm-provider-headers.test.mjs |
| 结构化结果 | data/p0-acceptance/*-result.json、real-docgen-draft.md |
| 截图 | docs/assets/phone-review/01~03.png |
| 日志 | data/p0-acceptance/logs/ |

## 八、变更文件（本轮）

| 文件 | 变更 |
|---|---|
| `config.mjs` | provider 支持可选 headers，过滤 CR/LF 注入 |
| `lib/llm.ts` | 端点携带并合并自定义头，关键头后置覆盖 |
| `tests/llm-provider-headers.test.mjs` | 新增：自定义头/关键头保护/注入过滤 |
| `scripts/verify-phone-review-e2e.mjs` | 同步地址与证书目录可用环境变量覆盖；截图改 clip 方式 |
| `scripts/verify-p0-jd-switch.mjs`、`scripts/verify-p0-deepdive.mjs` | 新增：P0 可复跑复验脚本 |
| `docs/assets/phone-review/*.png` | 本机 Electron 环境重新生成 |
| `data/p0-acceptance/**` | 新增：样例、结果、日志、临时证书 |

说明：提交未执行，工作区改动保留供你复验。`README.md` 的既有改动与 `.workbuddy/` 未触碰。
