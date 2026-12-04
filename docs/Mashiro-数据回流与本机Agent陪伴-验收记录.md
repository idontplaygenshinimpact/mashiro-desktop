# Mashiro 数据回流与本机 Agent 陪伴 · 执行与验收记录

2026-12-04 · WorkBuddy 执行 · 对应工单：[Mashiro 数据回流与本机 Agent 陪伴工单](Mashiro-数据回流与本机Agent陪伴工单.md)

口径：代码与自动化验证为**通过**；需要物理真机、真实外部 Agent 会话或两段连续录屏的项目按实际环境标为**受阻**。本记录不填未采集到的设备型号、录屏或会话内容。

## 〇、独立验收发现的四项缺陷（已修复并回归）

| # | 现象（独立验收实测） | 根因 | 修法 | 回归 |
| --- | --- | --- | --- | --- |
| 1 | 用项目现有证书，桌面 Node 默认不信任这套 CA；HTTPS 拉取失败 | 自签 CA 不在系统信任库；`NODE_EXTRA_CA_CERTS` **只在进程启动时读取**，运行时赋值无效 | 新增 `lib/card-sync-tls.ts`：主进程请求显式带 `ca`（仍做 SAN 校验）；桌面启动时为 widget 子进程注入 `NODE_EXTRA_CA_CERTS`；**环境已预置 CA bundle 时合并**（本机实测 `system-ca-bundle.pem`，直接"不覆盖"会导致子进程仍不信任）；证书不覆盖地址时直接给可执行提示 | `tests/card-sync-tls.test.mjs`（5 条，含真实 HTTPS 服务与合并 bundle） |
| 2 | 两次回流请求倒序返回，旧响应把已写到 3 的游标退回 2 | 游标写入是 `INSERT OR REPLACE`，谁后写谁生效 | `advanceCursor()` 与库中现值取较大者，游标只能前进；本地循环游标同样单调；旧版本页不改回卡片的到期时间 | `tests/card-sync-reflow.test.mjs`「并发倒序返回」 |
| 3 | 同一 Codex 会话文件两轮真实日志（两次 `task_complete`），只发第一次结束事件；第二轮有新回复但永远等不到「本轮结束」 | `finished` 一旦置 `true` 不再复位 | 引入轮次（`round`）：`task_started` / 新一轮活动都开新一轮并复位 `finished`；工具数与时长按轮计 | `tests/agent-watcher.test.mjs`「同一会话文件两轮 task_complete」 |
| 4 | 默认配置下两个会话相隔 1 秒各有新回复，只提醒第一个；勿扰与专注时的提示直接丢弃，恢复后没有汇总 | 60s 寂静期是**全局**的；poller 在抑制时 `continue` 且已把 ID 标记为已播 → 永久丢失 | 寂静期改为按会话计（同一会话仍限频）；poller 把被抑制的提示缓冲（按稳定 ID 去重），恢复后给一条 `digest:` 汇总气泡 | `tests/expression-reminder.test.mjs`（默认配置双会话 + 勿扰/专注恢复汇总） |

四项回归都做过"回退即失败"验证：分别把游标保护、轮次复位、按会话寂静期还原成旧语义后，对应用例均失败（`2 !== 3` / `1 !== 2`），确认不是空跑绿灯。

## 一、工单一：联机评分回到桌面今日

### 实现

- `lib/card-sync.ts` 的变更流新增 `entries`：`seq / kind(publish|review) / operationId / card`；旧 `cards` 数组保持不变，手机端契约零改动。发布与评分首次可显式区分。
- `lib/db.ts` v12 新增 `sync_consumed_reviews(card_id, version)` 唯一表，配合 `settings.sync_reflow_cursor`。**先落学习事件、评分与到期时间，再推进游标**；任一步失败整页回滚。
- `lib/card-sync-reflow.ts`：HTTPS/本机 HTTP + Bearer 增量拉取；只消费评分变更；按卡片 ID 或 `practice:<challengeId>` 关联原题；无法可靠匹配的旧卡只记“待关联”，不伪造学习事件。同步库没有给出的 FSRS 参数保持桌面原值，只投影 `due`。
- **游标只前进**：`advanceCursor()` 与库中现值取较大者写入；页内循环游标同样单调。乱序旧页只留评分证据，不改回卡片到期时间（以已消费的最高版本为准）。
- **HTTPS 信任自签 CA**：`lib/card-sync-tls.ts` 提供显式带 CA 的请求；桌面启动时为 widget 子进程注入 `NODE_EXTRA_CA_CERTS`；证书 SAN 不含目标地址时返回可执行提示而不是裸 TLS 错误。
- `plugins/job-hunter/routes/misc.ts`：`POST /api/sync/reflow`（触发消费）与 `GET /api/sync/reflow`（游标/消费统计）。
- 桌面首页今日条与就绪度首页进入时各触发一次消费（每次页面生命周期一次，失败不阻断渲染）。
- `lib/today-brief.ts` 输出 `syncedReviews`，今日文案写“手机已同步 N 张评分”；`lib/practice-next.ts` 把手机评分 Again/Hard 的关联题排到推荐前列并写明理由。
- `lib/retest.ts`：有效复测评分写入统一 `learning_events`（kind=`retest`）；`lib/readiness.ts` 读取复测证据，verified 才算掌握，due 且最近未过算薄弱；缺口缓存加入证据指纹，新证据当天生效。

### 可复跑证据

```bash
npm run verify:card-sync-e2e
node --import ./tests/protocol-guard.mjs --experimental-strip-types --experimental-test-module-mocks --test tests/card-sync-reflow.test.mjs
node --import ./tests/protocol-guard.mjs --experimental-strip-types --experimental-test-module-mocks --test tests/card-sync-tls.test.mjs
```

`tests/card-sync-tls.test.mjs` 用 openssl 现签一套临时 CA + 服务器证书，实测四件事：默认 `fetch` 不信任自签 CA；显式带 CA 能拉到 200；带 CA 仍做主机名校验（换 `localhost` 必须被拒）；`NODE_EXTRA_CA_CERTS` 在子进程启动时注入才生效、运行时赋值无效。

本轮另在真实环境实测了一次启动注入（证书为项目 `data/card-sync-cert`，本机已预置 `NODE_EXTRA_CA_CERTS=C:\Users\wrx\.workbuddy\system-ca-bundle.pem`）：

```text
原有 NODE_EXTRA_CA_CERTS: C:\Users\wrx\.workbuddy\system-ca-bundle.pem
注入结果: true  已把本项目 CA 合并进现有 CA bundle（子进程生效）
新值: D:\mianshi-agent\data\card-sync-cert\ca-bundle.merged.pem
子进程 fetch https://172.16.12.137:8934/ → CHILD_OK 200
```

这条实测纠正了第一版的错误假设：直接"已有设置就不覆盖"会让子进程继续不信任本项目 CA（合并前实测为 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`），必须合并而不是跳过。

本轮实跑输出（隔离库，未碰真实备考数据）：

| 项 | 实测值 |
| --- | --- |
| 样卡 ID | `cmx8yvv1rbffa9b7f`（最后一次复跑；ID 每次隔离库会变） |
| 来源 | `practice:ch_demo`（桌面实际判错建卡后发布） |
| 评分操作 | `e2e_op_1`，补传 sequence=2；同一操作重发 sequence 不变 |
| 同步快照 | version=2、rating=2、nextDueAt=`1796388350237` |
| 桌面消费 | cursor=2，已消费 1 条评分；同游标重放 applied=0 |
| 今日读模型 | `/api/today-brief` 文本含“手机已同步 1 张评分” |
| 推荐理由前后 | 回流前：通用“从一道可自动判题的题开始”；回流后（rating=1 的回归夹具）：`手机复习标记为未掌握，建议先重练这题` |

`tests/card-sync-reflow.test.mjs` 另覆盖“未关联旧卡只留待关联证据、不写学习事件”，以及“两次回流请求倒序返回时游标不退回、评分仍只入账一次”。

### 边界

- 这里的“桌面读回”是**今日读模型 `/api/today-brief` 与推荐接口**，不是桌面 UI 截图；面板已接线，但未做 Electron 实机截图。
- 物理真机强制停止重开、真实飞行模式仍未在本环境执行；上述 e2e 用同一服务、同一 operationId 重放模拟补传。
- HTTPS 只在本机用自签证书验证（`127.0.0.1` + 真实 HTTPS 服务）；跨机器/换网络的实网链路未验证。

## 二、工单二：本机 Agent 会话与时间线

### 实现

- `lib/adapters/agent-watcher.ts`：Codex 的 `task_complete` 标为 `endReason:"explicit"`，闲置兜底标为 `idle`。其余三源仍只有闲置推断，不伪造明确结束。
- **Codex 多轮**：按 `round` 跟踪。同一 rollout 文件里 `task_started` 或结束后的新活动都会开新一轮并复位 `finished`，每轮各自发 `session_finished`；工具数与时长按轮计，第二轮不再被吞。
- `lib/agent-timeline.ts`：新增可解释状态字段、结束原因、等待原因、采集错误，以及 `agent_session_actions` 表。状态按证据区分 `active / idle / awaiting / ended / unavailable`；`sawGrowth` 首扫抑制等既有防误报逻辑保持不变。
- 当前四源都没有“待用户输入/待批准”信号，因此“等待处理”只在来源明确给出 `agent:needs_input` 时显示；缺省显示最近活动，不冒充等待。
- 新增 `GET /api/agent/sessions`、`GET /api/agent/session?id=…`、`POST /api/agent/session/action`，面板最近会话可点开详情，显示状态依据、工具时间线、处理记录，并支持已查看/稍后/关闭/手动关联任务 ID。
- 新增 IPC `agent:open-session`：从真白气泡按会话 ID 打开驾驶舱并定位到同一条记录，沿用既有安全窗口与 IPC 来源校验。

### 可复跑证据

```bash
node --import ./tests/protocol-guard.mjs --experimental-strip-types --experimental-test-module-mocks --test tests/agent-session-status.test.mjs tests/agent-watcher.test.mjs tests/agent-timeline.test.mjs
```

`tests/agent-session-status.test.mjs` 固定覆盖：五类状态分叉、明确结束后恢复活动、两个并行会话不串、无待用户信号不误报、稍后与关联动作读回。四源基本识别沿用 `tests/agent-watcher.test.mjs`（含 Claude Code 源）。

### 边界

- **合成事件通过，真实来源未逐源验收**：本环境没有可复现的真实 Codex/Claude Code/OpenCode/DSH 会话跳转录屏，设备与会话 ID 未采集，未按“实际安装的来源”宣称通过。
- “从任务找回会话或产出”目前是用户手动关联任务 ID 并落库；没有自动读取外部 Agent 的产出文件。

## 三、工单三：真白主动陪练与交互

### 实现

- `lib/events.ts`：表达事件增加稳定 `id`、`targetType/targetId`、`actions`；同 ID 入队去重，ID 由 widget 落 `settings.pet_expression_ids`（保留 200 条），桌宠重启后仍能去重。
- `lib/autonomy.ts`：文案改为“来源 + 项目 + 变化”，不再说“出结果了，去看看”；防抖键加入会话 ID；**寂静期改为按会话计**（同一会话 60s 内不重复打扰，不同会话互不吞提醒）；`MIANSHI_AGENT_NOTIFY=0` 可独立关闭外部 Agent 播报（`MIANSHI_AUTONOMY=off` 仍可全关）。
- `desktop/lib/companion-poller.ts`：按 ID 去重；支持勿扰时段 `MIANSHI_QUIET_HOURS=23-7`；**勿扰/专注/作答/全屏期间不再丢弃提示**——按稳定 ID 缓冲（上限 50 条），恢复后给一条 `digest:` 汇总气泡（带「查看会话 / 稍后」）；并把完整事件交给主进程。
- `desktop/main.ts` + `desktop/preload.js` + `desktop/renderer/app.js`：气泡现在带「查看会话 / 稍后」按钮；查看走安全 IPC 打开驾驶舱定位，稍后/关闭/业务完成通过 `POST /api/expression/action` 持久化。语音静音沿用 `voiceOn`；学习提醒开关沿用 widget 的既有设置。
- `desktop/renderer/panel-jobs.js`：会话行显示状态与三个入口，详情面板承载时间线与处理动作。

### 可复跑证据

```bash
node --import ./tests/protocol-guard.mjs --experimental-strip-types --experimental-test-module-mocks --test tests/expression-reminder.test.mjs tests/autonomy.test.mjs tests/events.test.mjs
```

`tests/expression-reminder.test.mjs` 覆盖：稳定 ID 重放与重启去重、动作目标指向会话、**默认配置下（不关寂静期）两个会话相隔 1 秒各自的新回复都播报**、同一会话仍在寂静期内不重复打扰、勿扰与专注期间缓冲并在恢复后只给一条汇总（不逐条补播、不重复汇总）。

### 边界

- 两段操作录屏（到期建议→点击→完成→提示更新；外部会话变化→查看详情→关联任务）**未录制**，本环境没有可用的录屏与真人操作流程，按工单要求标为受阻。
- 语音场景白名单尚未为 `agent-start / agent-reply / agent-done / daily-brief` 补专属音频；当前仍回落通用 `ack`，未宣称场景语音覆盖完成。

## 四、独立验收对照

| 工单验收场景 | 状态 | 说明 |
| --- | --- | --- |
| 手机到桌面 | 接口/读模型通过，真机受阻 | 同一 operationId 只写一次；桌面今日读模型已变；物理真机强杀重开未跑 |
| 同一考点前后变化 | 通过（自动化） | 复习评分改排期；retest 有效结果改掌握；无目标岗位时到期卡仍可出现 |
| 一次外部会话的完整处理 | 合成通过，真实来源受阻 | 状态分叉、跳转 IPC、关联动作都有测试；真实会话与录屏未采集 |
| 两个同时活动的会话 | 通过（自动化） | 会话状态不串、防抖键带会话 ID、提醒不互吞 |
| 陪伴体验 | 部分通过 | 开关、勿扰、忙碌合并、点击定位有测试；两段录屏与设置界面逐项手测未做 |

## 五、测试与检查

- 全量测试：`npm test` → **1530 单元 + 40 集成全绿**，无跳过、无失败（本轮新增 9 条：TLS 5、回流并发 1、Codex 多轮 1、提醒 2）。
- 静态检查：`npm run lint`、`npm run typecheck`、`npm run typecheck:desktop` 通过。
- 产物一致性：`npm run build:renderer && npm run build:speech-queue && npm run gen:sizes` 已重跑，`renderer-bundle-fresh` / `renderer-sizes` 通过。
- 跨端脚本：`npm run verify:card-sync-e2e` 通过（判错→发布→预检→拉卡→补传→桌面今日读模型→重放不增）。
- 所有新增代码均在隔离临时库/内存中测试；未改动真实 `data/mianshi.db`。
