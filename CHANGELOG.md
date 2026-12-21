# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。当前为开发版（`0.1.0`），未发布正式 release；`main` 分支持续演进。

## [Unreleased]

### 双模型全量评测对比（2026-12-21）

- 📊 **57 题全量评测在两个 opencode go 模型上各跑完一次**：DS `deepseek-v4.1-flash` 综合 93/100（讲解 88、客观 16/18、TRACe 59、真实性 85），HY `hy4-flash` 综合 90/100（讲解 83、客观 13/18、TRACe **70**、真实性 82）；分类/检测/静态两者持平
- 💰 成本/延迟：DS 377 次调用 / 1,488,985 tokens / **$0.458** / p50 4.9s / p95 30.9s / 81.5 分钟；HY 346 次 / 1,644,906 tokens / $0.541 / p50 16.9s / p95 86.3s / 178 分钟 → **DS 在质量、成本、延迟上全面占优，HY 仅在材料题维度领先**
- 🧭 选型建议：默认 DS；HY 仅作材料阅读类任务候选（但 p95 86s 不适合交互）；单次运行不是统计显著结论，正式选型需各跑 3 次配对统计
- 📄 `scripts/benchmark.mjs` 新增 `--label` 支持独立报告文件（`latest-<label>.json`），避免并发覆盖；对比文档 [双模型全量评测对比](docs/Mashiro-双模型全量评测对比-20261221.md)；报告 `2026-12-21T08-50.json` / `2026-12-21T10-38-hy4-flash.json`

### 真实模型续跑与端点路由修复（2026-12-21）

- 🧪 `scripts/benchmark.mjs` 新增 `--sample=N` 分层轮询抽样（按题型均匀覆盖），用于预算受限时分批建立真实模型基线；全量/`--quick` 行为不变
- ⏱️ `--sample=8`（8 讲解题 + 2 材料题）在 10 分钟硬上限内只完成 q1（98 分）与 q2（97 分），按规则停止并如实记录；日志 `data/p0-acceptance/bench-sample-8.log`
- 🐛 修复 failover 到同 URL 但缺 `x-opencode-session` 的默认端点导致 `400 MissingSessionID`：显式配置 `MIANSHI_PROVIDERS` 时不再追加默认 main/fallback 端点；新增回归 `tests/llm-endpoint-health.test.mjs`
- 🧯 `tests/path-all.test.mjs` 的 dummy-key 路由用例在显式 provider 模式下跳过（此时失败取决于提供方可用性，非 dummy key 路径）

### 真实模型质量基线（opencode go · deepseek-v4.1-flash）

- 📊 **首次真实模型基线**（零其他模型）：判官金标 40 组双评 exact 80.0% → **83.8%**（收紧判官提示词后）、相邻一致 96.3% → **100%**、判官间一致 92.5% → **97.5%**，成本 35,632 tokens ≈ $0.0082、p50 1.0s / p95 1.9s；quick 端到端（2 讲解题 + 1 材料题 + 分类/检测/静态）讲解 96/100（客观 2/2）、TRACe 58、分类 16/16、检测 12/12、静态 91.7%，42 次调用 71,758 tokens ≈ $0.0209、p50 1.5s / p95 21.8s
- 🩺 **发现并修复**：设置中心里 key 失效的端点每次调用都先 401 再 failover → 新增端点熔断（401/402/403/404/410 冷却 10 分钟、成功即恢复、全冷却兜底），`tests/llm-endpoint-health.test.mjs` 4 条回归
- 🧭 判官提示词补两条规则（答非所问 → missing；correct 门槛是答全，否则 acceptable）；`benchmark.mjs` / `bench-ablation.mjs` 的 datasetHash 改读文件 version（与 validate-evaldata 对齐）
- 文档：[真实模型质量基线](docs/Mashiro-真实模型质量基线-20261220.md)；全量 57 题评测已启动后按要求中止（预估约 1 小时）

### CI 修复（依赖安全门禁）

- 🔒 **`npm audit` 门禁长期红（最近 5 次 CI 唯一失败项）**：`npm audit fix` 升级锁文件（electron 43.2→43.10.1、zod 4.4.3→4.6.7、undici 7.29→7.30.5、ws 8.21.1→8.23.4、@modelcontextprotocol/sdk 1.30→1.32.3、express 传递链 cross-spawn/proxy-addr/body-parser 等）→ 漏洞 **39 → 13**（2 critical / 11 high 清零）；运行依赖 `npm audit --omit=dev` 现为 **0 漏洞**
- 🧭 CI 审计拆两道：运行时依赖 `--omit=dev` 保持 moderate+ 严格阻断；devDependencies 的 electron-builder 打包链（最新 26.18.x 仍固定 `@electron/asar@3.4.1`/`@electron/universal@2.0.3`/`temp@0.9.4`，上游无修复版本）改为只报告不阻断，并写明原因

### 判分规则与评测数据集（第二批）

- 🎯 **判分器难例一致率 82.5% → 98.0%（49/50），基础集保持 25/25**：否定语境收窄到命中前 5 字（修「未命中」误当否定把 `LRU 淘汰` 判反）；答反短语按小句主语跳过其他判据点 + 中英同义归一（防抖/节流对比句不再互相误伤）；通用路径加否定感知（判据被直接否定 → 答反而非命中）；`AUDITED_RUBRICS` 新增防抖/节流/闭包正反说法并补 `提前 reject`/`微任务优先于下一个宏任务` 的中英文答反改写；`isExplicitRefusal` 覆盖「没复习到/不太会」。仅剩 H33（答非所问但提到"原型链"）如实保留
- 🐛 **产品修复**：主进程 `tts:synth` 调 tts-server 时未带 `Authorization`，设置 `MIANSHI_TTS_TOKEN` 后实时合成全部 401 → 按环境变量附带 Bearer 头（未设置时行为不变）
- 📚 **评测数据集补全（参照 SWE-bench 可执行判定 / HumanEval+ 边界断言 / TruthfulQA 对抗问法 / MT-Bench 相邻标签容差 / HELM 分类指标）**：
  - `benchmark/questions.json` 45 → **57**（v4）：code +2（手写 `bind` 三要素、事件总线 `createEmitter`，参考实现实跑 PASS）、predict +4（async 同步段 / sort 字典序与 map(parseInt) / try-finally / typeof 与隐式转换，stdout 均 `node` 实测）、trace +2（渲染流水线、浏览器存储）、coverage +4（Vue3 响应式、TS 类型系统、错误监控、Vite vs Webpack）
  - `benchmark/judge-gold.json` 30 → **40**（v4）：新增 HTTP 缓存、React key、Vue nextTick 缺失、防抖/节流互换、allSettled、事件委托、BFC 空泛、localStorage 混淆、const 可变性、let TDZ
  - `data/calibration/judging-hard.json` 40 → **50**（v2）：英文定义对照、口语长答、闭包复制一份答反、英文否定答反、漏答、堆砌、无问号复述题干、同义改述、空泛 review、无术语软拒绝
  - `benchmark/evaldata-hashes.json` 同步刷新（validate-evaldata 全绿）；`bench --judge-check` 未跑（零模型调用）
- 文档：[产品问题修复与评测数据集补全](docs/Mashiro-产品问题修复与评测数据集补全-20261220.md)

### Electron 与前端安全加固

- 🛡️ **Web 权限默认放行 → 最小权限**：此前未注册 `setPermissionRequestHandler`（Electron 默认放行全部权限请求）。新增 `lib/electron-permission-policy.ts`（纯函数 `decidePermission`）与主进程 `registerPermissionPolicy()`：仅 `KNOWN_WINDOWS` 中登记的本应用页面可申请，且只放行**音频采集**（语音作答；含 `video`/`unknown` 即拒）与**纯文本剪贴板写入**（复制命令）；摄像头/定位/通知/MIDI/openExternal/全屏/剪贴板读等一律拒绝
- 🧱 **CSP 收紧 + 修掉 React 面板连不上本机服务的真缺陷**：6 个入口 HTML 统一补 `object-src/base-uri/form-action/frame-src 'none'`；**React 面板原 CSP 缺 `connect-src`**（降级到 `default-src 'self' file:`）→ 真实 Chromium 实测旧 CSP 下 `fetch("http://127.0.0.1:…")` 直接 `Failed to fetch`（2 条 CSP 违规），补 `connect-src 'self' file: http://127.0.0.1:* http://localhost:*` 后 `ok:true`；源码入口与 `dist` 同步并加一致性断言。桌宠窗口保留 `'unsafe-eval'`（PixiJS uniform 同步器用 `new Function`，已记录为接受风险）
- 🔒 **高权限 IPC 参数白名单补漏**：`tts:play-file` 原先接受渲染层任意路径交给 `ffplay` → 改为只接受语音包目录（`VOICE_DIR`，`voice-pack.ts` 导出）或系统临时目录 `mashiro-tts-<ts>.wav`，删除条件同步收窄；`registerWindow` 增 `will-attach-webview` 拦截
- ⏱️ **常量时间鉴权比较**：`checkBearerAuth`（widget 本地服务）与 `tts-server` token 比较由 `===` 改为 SHA-256 摘要 + `timingSafeEqual`
- 🧪 新增 `tests/electron-security.test.mjs`（15 项）：权限策略 5 项 + CSP 3 项 + 主进程/preload 静态护栏 5 项 + 高权限 IPC 白名单 + 常量时间鉴权；评估与残余风险见 [Electron 与前端安全评估](docs/Mashiro-Electron与前端安全评估-20261220.md)

### 全量 TS 升级（四阶段完成：核心业务 → 编排层 → 服务入口 → 插件/桌面）

- 🧱 **实现全覆盖**：`lib` 122 `.ts`（含 `contracts/` `routes/` `tools/` `adapters/` `platforms/`）、`plugins` 14 `.ts`（job-hunter 12 个路由域 + 模板插件）、`desktop` 11 `.ts`（widget-server / tts-edge / foreground / voice-pack / main / speech-queue / api-client）。**迁移后每个模块都保留同名 `.mjs` 一行桶**（`export * from "./X.ts"`）——插件协议入口（`server.mjs`）、Electron `main`（`package.json` 的 `main`）、`#lib/*` 子路径导入、Vite 子项目、esbuild 入口全部零改动
- 🔬 **strict 门禁扩到三层**：`tsconfig.strict.json` 覆盖 `lib/plugins/desktop` 的 `.ts`；`tsconfig.desktop.json` 纳入 `desktop/**/*.ts`；Electron 43（内嵌 Node 24.18）实测可直接 `import` `.ts`（原生类型剥离生效），Electron 入口与打包路径不变
- 🐛 **迁移把隐式 any 掩盖的真缺陷顶了出来，逐个修掉并补护栏**：
  - `/api/review/feedback` 与 `/api/review/retry` 把 JSON-Schema 形状的普通对象当 zod schema 传给 `withContract` → 运行期 `output.safeParse is not a function` → **两条路由恒 500**（新增 `tests/review-routes.test.mjs`，含 again 卡入队后的出参契约断言）
  - `POST /api/settings/reminders` 把 `readBody` 的**原始字符串**当对象（`hasOwnProperty.call(字符串, key)` 恒 false）→ 复习/学习提醒开关**静默不落库**、面板显示"已保存"刷新即回滚（新增 `tests/misc-reminders.test.mjs`；并用 HEAD 版实现反证：修复前 3/4 断言必失败）
  - `shell.openPath` 是 Promise（失败返回错误描述），旧代码当同步调用 → 打开文件失败仍返回 `{ok:true}`（静默成功）；`resolveFfplay()` 返回 `false` 时被当命令传给 `spawn`（错误信息被吞成模糊提示）
  - `withLLMTimeout` 把流式文本类型擦成 `unknown`（调用方靠 JSDoc any 压回）→ 泛型化；`speech-queue` 的音频句柄泛型化（调用方不再拿到 unknown）
- 🧪 **护栏同步迁移口径**（否则"实现迁走、`.mjs` 变一行桶"会让护栏静默失明）：源码扫描型断言改读实现文件（`.ts` + `.mjs` 桶）——`tests/panel-dom-consistency.test.mjs`（practice/focus）、`tests/react-panel.test.mjs`（main）；内容哈希新鲜度 `speech-queue` 组改盯 `speech-queue.ts`
- 🟢 **三态并行补口（Vue 全 Tab 渲染护栏）**：8×2 矩阵虽已满格，但 Vue 侧只有 `useReview` 逻辑测试 → 新增 `tests/vue-tabs.render.test.mjs`（7 项，jsdom + 真实构建产物）：复习/驾驶舱/知识库/清单/爬取/校招/对话/面试逐 Tab 断言"按 tab 分发 → 数据同源 → 🟢 Vue 特色 → UI 不变量 → 对称卸载"；顺带修掉 Vue 入口 `__mountVueReview` 对**未登记 Tab 静默挂复习卡**（登记表漂移时表现为"别的 Tab 冒出复习卡"，现在与 React 侧一样抛错可排查）

### 模拟面试（真实使用反馈修复）

- 🎯 **出题依据只有简历**：本地项目源码档案（此前 9000 字符含核心源码预览）**彻底退出面试上下文**——面试官和真实面试官一样看不到候选人电脑里的代码，`search_project_archive` 工具一并下线，prompt 明确"简历是项目拷打的唯一依据"；项目源码档案仍服务知识库/清单讲解/项目讲解指南（模拟面试不再消费）。用户原话："正常一般不会查这么细，还是根据简历来吧"
- 🔀 **明确放弃就换题**：候选人说"忘了/不会/没做过"（短回答命中放弃词）→ 服务端强制换一道同类型新题，不再硬追同一题（此前低分一律强制 followup，配合卡题空转导致同一题被连续拷打 7 轮）；换题兜底文案也不再重复原题
- 💻 **手写轮给代码编辑器**：`answerMode=code` 轮次（手写/场景题）作答区自动切代码形态——行号槽 + 等宽字体 + Tab 缩进（多行选区整体缩进/Shift+Tab 反缩进）+ Enter 自动缩进（`{([` 后多一级）+ 隐藏语音按钮；原生面板与 React 版同款（用户原话："手写没有编辑器用的太难受了，别用文本框"）
- 🐛 **卡题空转修复**（现场事故）：模型连续只调工具、始终不出 JSON → 出题轮 raw 为空 → 本轮 0 分 + 兜底"请继续"，面试官连续 7 轮卡在同一题、评分全 0（`trace_llm` 里每轮 4 连击 tool_calls 可复现）。现在工具轮上限 2 轮后**强制收口**（`tool_choice:"none"` 必须出 JSON）+ 无工具兜底一次；彻底拿不到 JSON 时返回可重试错误、**不写 0 分空转轮**

### 分发与接入（v0.1.0 之后）

- 📦 **npm 发布**：`mashiro-mcp@0.1.0`（npmjs）——秋招助手能力层打包为独立 MCP Server，`npm i -g` 一行配置接入 Claude Code/Cline 等任意 MCP 客户端；数据默认 `~/.mashiro`
- 🔌 **DSH 接入**：`cordis.patch.yml` 注册 `dsh-mcp-client` 实例 → DSH agent 获得 `mcp__mashiro__*` 9 工具（借鉴 DSH 思路的项目反过来接入 DSH）
- 📦 **打包版可用性修复**（发布阻塞级）：asar 只读环境 → 数据/产出/插件/MCP 配置全部重定向可写目录（`MIANSHI_DATA_DIR`/`ELECTRON_RUN_AS_NODE`/`asarUnpack plugins`），打包产物实测：服务启动/插件加载/MCP 自环 9 工具连接全通过
- 🎯 **v0.1.0 Release**：CI/Release 双流水线全绿，NSIS + portable 安装包自动发布

### 复习与薄弱点完善

- 💡 **「显示答案」空答案回退**：手写题库/薄弱点/清单来源的卡 answer 为空 → 回退纯读 `study_notes` 讲解存档（`/api/study/note`，不调 LLM），无存档给出引导文案
- 🧹 **薄弱点表述漂移合并**：面试提问措辞每次不同导致同一知识点分裂多条（实测状态机族 5 条）→ `isSimilarWeakTopic`（中文 3-gram 共享）+ 写入时合并 + `mergeSimilarWeakPoints()` 历史整理（widget 启动自愈，13 条 → 7 条）

### 全量代码审计（11 域并行审计，100+ 项发现全部处理）

- 🛡️ **判题沙箱安全重构**：vm 不是安全边界（宿主对象注入可达宿主进程权限）→ 判题迁移到 `worker_threads` 隔离（`lib/sandbox-runner.mjs` + `sandbox-worker.mjs`）：独立线程 + resourceLimits + 超时 `worker.terminate()` 真正终止（async 挂起/定时器随 worker 回收）；断言闭包 worker 侧定义 + 测试代码独立作用域（防遮蔽）
- 🔐 **审批链加固**：会话级 auto-approve 按会话边界重置（新对话重置）；拒绝记入会话级 deny（防变参重试无限弹审批）；`job_apply` 禁 session 放行；审计账本区分用户批准 vs 会话延续；skill 权限缓存缺失 fail-closed
- 📐 **提示注入面清零**：MCP 工具结果/描述、subagent context/结果、简历原文、linkHints、知识库出题素材、示例 skill 外部内容——全部统一 `sanitizeExternal().wrapped` 不可信包裹
- 🐛 **核心功能修复**：复习 rating=0（忘了）被吞成 Good（薄弱点错误清除）；选择题洗牌判分坐标系错位（75% 答对判错）；死循环检测 80 字符截断误杀合法流水线；回传 history 非法消息序列（多轮对话断链）
- 🏗️ **模块拆分**：`jobs.mjs`（777 行 God Object）→ 岗位数据层 + `job-match.mjs`（画像/匹配/推荐）+ `job-reminders.mjs`（截止/笔试提醒）——职责分离，引用方全部直连新模块
- 🔁 **健壮性**：MCP 子进程生命周期（失败回收/优雅关闭/重试）；IMAP 连接超时销毁 + 互斥；RSS 摘要失败不再锁死当天；恢复链路清理 WAL 残留；薄弱点计数不再被镜像裁剪丢失；`/api/output/import` JSON 解析修复；插件路由宿主优先；VAD 实际采样率 + 噪声裁剪；语音开关全覆盖；面板 XSS 注入面转义

### 数据安全（新增）

- 💾 **自动备份**：`lib/backup.mjs`——SQLite 主库（WAL checkpoint 后复制，保证完整）+ AI 讲解存档（`output/study_notes/`）+ 爬取进度，每天自动备份一次，保留最近 10 份（`MIANSHI_BACKUP_KEEP` 可配）
- ↩️ **一键恢复**：面板设置→数据维护可见备份列表（原因/时间/内容），恢复走"标记 → 重启自动替换 → 恢复前自动快照（`pre-restore`）"链路——恢复出错可回滚；恢复标记防路径穿越
- 备份接口：`POST /api/backup` / `GET /api/backups` / `POST /api/backups/restore`

### 插件体系（阶段 3 完成）

- 🧩 **插件管理**：`lib/plugin-admin.mjs` + 面板设置→插件管理——已装插件列表（加载状态/健康检查/错误详情）+ 启停开关（`plg_disabled_<id>` 标记，重启生效）+ 加载结果缓存
- 🛒 **插件市场**：`data/plugin-market.json` 注册表 + 一键安装（`POST /api/plugins/install`，id 白名单 + 路径穿越拒绝 + manifest.id 一致性校验）
- 🎛 **面板动态渲染**：插件 `manifest.panel.tabs/settings` 声明 → 真实 tab 按钮 + 设置表单（读写走 `/api/plugins/settings`，只允许声明的 key，类型收敛）
- 修复：宿主注入 `api.log`（此前模板插件在真实 widget 加载失败）；`package.json` 打包清单补 `plugins/**`（此前发布包不含任何插件）

### 走查修复（爬取/知识库双链路端到端审计）

- 🔍 **知识库检索**：2 字中文词（缓存/闭包/防抖）LIKE 兜底（trigram 无法匹配短词）；拉丁缩写（HTTP）不再被文档卡片 `https://` URL 噪声淹没（标题命中 +0.5 提权）；跨文件重复切片全局去重
- 🔁 **知识库增量**：全量重建重灌个人项目档案（`project:*` 不再丢失）；重建补写 DB 快照 hash（重建后首轮增量零 churn）；md 变更检测升级为 mtime+size（兜底同 mtime 内容变化）
- 📋 **产出→清单提炼**：修复 `sanitizeExternal(x)` 未取 `.wrapped` 导致 prompt 注入 `[object Object]`（清单提炼/面试素材此前在生产环境静默失效）；`findStudyFile` 长 topic 截断失配（讲解+追问不再被重复生成覆盖）；空 source 不再误命中任意产出文件；collect 排除 `study_notes`/`chat_solutions` 自产目录

### 面试与学习闭环（阶段 2 收尾）

- 🎯 面试优先考察多源聚合：薄弱点/复习错题本/题库错题/到期卡/今日复习/清单未完成 6 源合并（同主题取最高分、考过不重复），面板手动选配 chips 展示来源
- 🧮 题库 `test_code` 生成：189 道 codetop 题自动生成 `__test__` 判题码（337 道可判题）；判题沙箱支持 `var X = function` LeetCode 骨架
- 💰 LLM 成本面板：obs 行成本估算（DeepSeek 官方价目）+ 角色分布（role/calls/token/耗时）
- 📝 对话反哺：`add_study_items`（写清单 + 挂 todo）、`create_review_card`（建 FSRS 卡），confirm 权限面板审批
- 🎯 `target_direction` 手动优先：简历自动设置不覆盖手动选择（清除后简历可重设）
- 🔗 todo 联动：清单条目 ↔ 桌面 todo

### 插件体系（阶段 2）

- 示例插件模板 `plugins/plugin-template/`（协议即文档）：`manifest.panel.tabs/settings` 声明 + init 默认设置 + health 检查 + settings 命名空间 `plg_<id>_` 前缀
- 加载器扩展：`loadPlugin` 返回 `{ok, panel, schedules, health}`；`validateManifest` 校验 panel 结构

### 工程与文档

- CI 增强：依赖缓存 / 覆盖率 lcov artifact / renderer bundle 一致性检查
- 贡献指南 `CONTRIBUTING.md`、Issue/PR 模板、`SECURITY.md`（数据安全/SSRF/提示注入/鉴权边界）
- README 同步：插件化路线（阶段 1-3 完成）、结构树、功能表

---

## 早期里程碑（v0.1.0 开发期沉淀）

### 核心能力

- 🐻 **桌宠宿主**：Live2D 真白（多皮肤/待机动作/点击穿透）、语音包（112 句/26 场景，自训练 GPT-SoVITS 流程随仓库发布）、本地语音输入（sherpa-onnx + VAD）、音乐系统
- 🎤 **模拟面试**：混合编排（项目拷打主线 + 八股穿插 + 手写收尾）、优先考察自动聚合、面试实录（被问住的知识点一键入清单+复习卡）、追问补充、FSRS 复习卡
- 📋 **学习闭环**：产出 → 清单提炼（LLM）→ 讲解（流式 SSE + 追问）→ 复习选择题（FSRS + 方向画像）→ 掌握度知识树
- 🏢 **求职闭环**：岗位搜集（官网优先 20+ 家 + 牛客真题/TOP101）、简历驱动匹配、投递状态、邮箱面试邀约识别（IMAP → LLM → 日程 → 提前提醒）、笔试/截止提醒
- 🧠 **本地知识库**：RAG 评估后定为纯 FTS5 关键词检索（零模型零内存秒级构建，设置开关）、个人项目源码档案（面试官基于真实代码拷打）
- 💬 **对话 agent**：工具循环 + 权限门禁（confirm 审批/会话级 auto-approve）+ 死循环检测 + 工具结果落盘 + MCP 客户端/服务端 + 记忆整合（Dreaming）+ 持久化调度 + 提示注入防护
- 🔍 **爬取引擎**：discover 管线化（列表 → AI 挑帖 → 正文 → 分类 → 题目检测 → 归档）、SSRF 全拦截（IPv4/IPv6/映射/NAT64/域名重绑定）、多站源（牛客/掘金/CSDN/Bing 兜底）、巡检定时

### 工程质量

- 纵向拆分收官：widget 路由 13 域、agent 工具分层、面板 5 文件、main → desktop/lib，全部可独立测试
- 测试体系：725+ 用例（单元 + jsdom 交互 + 集成）、mock LLM 基座、两层评测（Layer A 模型基线 / Layer B agent 能力）、覆盖率
- 数据层：node:sqlite WAL + 原子写入 + 事务 + 迁移；信任边界收敛（外部内容统一 untrusted 包裹）
- 可观测性：LLM 调用/token/耗时/工具链入库 + 面板运行监控 + 成本估算
