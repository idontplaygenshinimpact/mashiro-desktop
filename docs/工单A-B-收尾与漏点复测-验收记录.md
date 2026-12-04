# 工单 A/B · 收尾与漏点复测 · 执行与验收记录

2026-12-04 · WorkBuddy 执行

口径：代码与自动化验证为**通过**；需要物理真机（荣耀 70 Pro）与录屏的项目按实际环境标为**受阻**，不预填设备信息或验收结论。

## 一、工单 A · 收尾并固定演示基线

### A1. HTTPS 响应体半途断开导致请求悬挂

**现象**：服务被 kill / 网络断 / 代理截断时，请求一直不返回，界面卡在"同步中"。

**根因（实测定位，不是猜）**：

| 位置 | 问题 |
| --- | --- |
| `createCaFetch` | 只监听 `res.end`。响应头已到、body 写到一半连接被掐时，`res` 只发 `aborted/close`，`end` 永不到 → Promise 永不 settle |
| `defaultFetcher` | 没有自签 CA 时退回**裸 `fetch`**，响应体留给调用方读，断流时从 undici 内部抛 `TypeError: terminated` |
| `reflowSyncedCards` | `response.json()` 不在 try 内，body 读取异常直接越过 `ReflowResult` 抛给调用方 |

**修法**：
- `createCaFetch`：`res.error` / `res.aborted` / `close && !res.complete` 三重兜底 + 整体超时 + `settled` 单次结算；网络错误统一转成可读中文（`socket hang up` → "联机复习连接中断（服务提前关闭响应）"）。
- 默认拉取器统一走 `createCaFetch`（HTTP 分支也先把 body 读完），不再有裸 fetch 留 body 的路径。
- `reflowSyncedCards` 把 body 解析纳入错误路径，失败返回 `{ ok:false, cursor: 原值 }`。

**验收（`tests/card-sync-truncation.test.mjs`，2 条）**：
- HTTPS 半截响应：快速失败（实测 49–100ms），不悬挂；
- 回流遇半截响应：返回失败、**游标保留在 5**、今日页仍显示本地到期卡（`reviewDue=1`）、`syncedReviews=0`（不把半截数据记成已同步）；恢复连接后重试 → `applied=1`、游标推进到 7、今日读模型看到手机评分、到期卡按服务端时间清掉。

回退验证：把 `res` 中断处理与 body 解析 try 一起还原成旧语义，该用例报 `TypeError: terminated` 失败——确认不是空跑绿灯。

### A2. 汇总气泡按钮文案与实际跳转一致

原来按钮写「查看会话」，但汇总没有单一会话可定位，点击实际是打开驾驶舱。
现在：按钮文案改为「**打开驾驶舱**」，`targetType` 显式设为 `panel-dashboard`，渲染层按目标类型分流（`agent-session` → 会话详情；其余 → 驾驶舱），文案与落点不再靠默认分支兜底。
回归断言：`actions[0].label === "打开驾驶舱"` 且 `targetType === "panel-dashboard"`。

### A3. 重新构建 APK（记录 commit 与 SHA-256）

| 项 | 值 |
| --- | --- |
| APK | `dist/apk/mashiro-debug.apk`（4,141,535 字节） |
| commit | `b7797ae` |
| CI | [run 47353467694](https://github.com/idontplaygenshinimpact/mashiro-desktop/actions/runs/47353467694) · JDK 21 / SDK 36 |
| SHA-256 | `dba6f429d6d0730d8ab4077329f0fff34d64fd863a3255b4b715aff9edbb9d30` |

包内核对（解包 `assets/public`）：`index.html` 含「加入定点复测」，`app.js` 含 `siAddRetest` 与「已加入定点复测」，确认新界面确实进了包，不是只改了源码。

> 本机无 Android SDK / JDK 21 / adb（`java -version` 为 1.8，`ANDROID_HOME` 为空），走仓库既有手动工作流 `Android Debug APK` 出包。

### A4. 真机 + Electron 联合验收（受阻）

要求：桌面发卡 → 手机离线评 Hard → 强杀重开后评分仍在 → 联网只补传一次 → 桌面推荐同一道题并显示原因，并录屏。

**本环境无法执行**：`adb` 不存在、无物理设备，无法安装 APK、无法做真实飞行模式与强制停止。
已备好的可执行部分：

```bash
bash scripts/fetch-ci-apk.sh <run-id>     # 下载 CI 产物并校验 SHA-256
bash scripts/verify-android-ondevice.sh   # 打印设备信息与五步验收清单
```

桌面侧同一条链路的证据已经有自动化覆盖（`npm run verify:card-sync-e2e`：判错 → 发布 → 预检 → 拉卡 → 补传同 operationId 只写一次 → 桌面今日读模型看到评分）。真机三段录屏与设备型号按工单要求标注**受阻**，不写成已通过。

## 二、工单 B · 短面试漏点进入定点复测

### B1. 先修判分

**问题**：原判分只做"关键词包含"，三类答案判不准——正确改述被判遗漏、明确答反因含关键词被判通过、只答一半说不清是漏还是错。

**修法**：新增 `lib/scoring-rubric.ts`，给每条判据配**人工审过的等价说法（accept）**与**明确相反的说法（contradict）**：
- 判据被否定时不算答反（"不会自动取消"里含"会自动取消"，实测踩到过，已做否定语境判断）；
- 逐条输出 `hit / miss / contradict` + 依据（依据取自用户原话片段）；
- 一条未中且答案有实质内容 → `review`（待复核，`passed=null`），既不冒充通过也不冒充答错；短答/空答直接 fail。

**3 个考点**（各含两个换场景问法的判据）：Promise.all 失败语义、微任务/宏任务顺序、var-let 提升与 TDZ。

**回归（`tests/short-interview-grading.test.mjs`，9 条）**：3 考点 × 正确改述 / 只答一半 / 明确答反，外加待复核、空答、逐条依据、无要点卡、答反时复习入口指向被答反的判据。

### B2. 接通任务

链路：手机结果页「加入定点复测」→ 同步服务 `POST /api/short-interview/retest`（`requestId` 幂等 + `(session, card)` 唯一）→ 桌面 `POST /api/sync/reflow` 时增量消费 `GET /api/sync/retest-requests` → `ensureTask(reuseAcrossSources)` 复用同考点未关闭任务。

- 未答题 / 已通过的题不允许加入（409 `NOT_ANSWERED` / `ALREADY_PASSED`），不凭空造漏点；
- 桌面已有 interview 任务时，手机漏点接到**同一条**上（一个考点一条记录）；
- 消费侧 `sync_consumed_retest_requests(request_id)` 唯一 + 游标只前进，重复消费不新建任务。

**回归（`tests/short-interview-retest.test.mjs`，3 条；`tests/card-sync-client.test.mjs` 增加点击断言）**：
- 同 `requestId` 重试 + 不同 `requestId` 重复点击 → 只留一条请求、只建一条任务；
- 再消费一次 → `applied=0`、任务数仍为 1、游标不倒退；
- 标记已学 → 到期日=明天、今天不提前出现、`round=1` 时换成 variant 1 的闭卷题；
- 跨来源复用：interview 任务存在时不新建。

### B3. 验收同一考点前后变化

同一条任务记录串起两次作答：

| 步骤 | 结果 |
| --- | --- |
| 手机答一半（partial）→ 加入复测 | 桌面一条任务，`reason` 写明"手机短面试漏答：…" |
| 看完笔记标记已学 | `due`，到期日明天，题库换问法 |
| 复测**答反** | `passed=false`，任务仍 `due`，**薄弱点保留**（`weakCount=1`） |
| 换一种正确说法 | `passed=true`，任务 `verified`，`weakCount=0`，考点不再有未关闭任务 |
| 任务详情 | 两次 attempt、`passed=[0,1]`、两次都有判定依据；`learning_events(kind=retest)` 2 条 |

桌面就绪度首页的复测卡片现在直接显示 `reason`（漏在哪、下一步做什么），不再只说"昨天说学的这个"。

## 三、测试与检查

- 全量测试：`npm test` → **1544 单元 + 40 集成全绿**，无失败、无取消、无跳过（本轮新增 14 条：截断 2、判分 9、漏点转复测 3）。
- 静态检查：`npm run lint`、`npm run typecheck`、`npm run typecheck:desktop` 通过。
- 跨端脚本：`npm run verify:card-sync-e2e` 通过。

### 过程中另外修掉的一个既有缺陷

`POST /api/challenges/run` 死循环被掐断时返回 **503**（"服务不可用"），而这是"用户代码没通过"，应当 200 + `success:false`；否则界面会当成网络故障去重试。
已在干净 HEAD 上复现确认与本轮改动无关，改法：沙箱超时结果标 `timedOut`，只把"执行器起不来/崩了"算 `unavailable`。

## 四、边界

- **真机与录屏受阻**：无 adb / 无物理设备，荣耀 70 Pro 上的安装、飞行模式、强制停止、三段录屏均未执行，不填设备型号与结论。
- **APK 版本**：以 CI 产物的 commit 与 SHA-256 为准；本轮之前记录的 `64bb5a1` / `0e26f964…` 已不代表当前源码。
- 判分覆盖 3 个考点；其余考点仍走通用规则（整条包含 / 英文技术词 / 分片过半），未做人工判据。

## 五、待你补录的三段素材（脚本已备好，本环境拍不了）

`bash scripts/verify-android-ondevice.sh` 会先打印设备信息（型号 / 系统 / WebView 版本）再列清单。三段按顺序录，每段一个文件：

| 段 | 镜头顺序 | 验收点（镜头里要看得见） |
| --- | --- | --- |
| ① 桌面发卡 | 专项练习判错 → 复习卡出现「参考答案 / 来源」 → 点发布成功 | 卡片题面、参考答案、来源同屏 |
| ② 手机离线评 Hard | 拉卡后开飞行模式 → 刷到同一张卡 → 评 Hard → 记录页「待同步 1」 → 强制停止 → 重开 → 同卡同评分仍在 | 飞行模式图标、待同步计数、强杀后进度不丢 |
| ③ 联网补传 + 桌面读回 | 关飞行模式 → 待同步归零 → 桌面今日页出现该考点、推荐理由写“手机复习标记为未掌握” | 待同步归零、桌面推荐同一道题并显示原因 |

录完把文件名、设备型号、APK 的 SHA-256 一起补到本节，不要用构建环境推断设备信息。

## 六、后续收尾

上面第 ③ 段"桌面推荐同一道题并显示原因"没通过：评分已回流，但推荐把 `sourceId` 的来源后缀当成了题目 ID；复测任务也按考点字符串精确匹配而分裂。修复、回归与 Electron 端到端画面见 [手机评分回流与漏点归并验收记录](工单-手机评分回流与漏点归并-验收记录.md)。
