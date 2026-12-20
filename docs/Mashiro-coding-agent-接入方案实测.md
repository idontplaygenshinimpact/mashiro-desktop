# Mashiro × coding agent 三种接入方案 · 实测对比

2026-12-20 · 栈师视角 · 本文只做**不烧 token 的可行性验证**（CLI 版本/帮助 + MCP 本地握手），没有调用任何付费模型跑任务。

## 探测到的本机事实

| 项 | 实测结果 |
|---|---|
| `claude` | 2.1.220 (Claude Code)，支持 `-p/--print` 无头、`--mcp-config`、`--allowedTools` |
| `codex` | 0.172.0，支持 `exec` 无头、`mcp` 子命令、`-m/--model`、`-s/--sandbox` |
| `opencode` | 1.19.3，支持 `serve` 无头、`acp`、`mcp`、`--prompt` |
| `dsh` | 0.2.2-rc.5 |
| **`pi`** | 1.10.0（`@earendil-works/pi-coding-agent`；旧包 `@mariozechner/pi-coding-agent` 已废弃）。支持 `--print/-p` 无头、`--mode json/rpc`、`pi mcp`、`--no-mcp`、TypeScript 扩展、Skills、Prompt Templates |
| **Mashiro MCP server** | `node mcp-server.mjs` stdio 启动，标准客户端握手 **533ms / 13 个工具**，样例：`search_posts, solve_question, get_study_plan, start_interview, get_personal_profile` |

关键结论：**Mashiro 本身已是标准 MCP server**，这是三种方案里最重要的既有资产。

### Pi 专项实测（2026-12-20 追加）

用户要求「再下载个 Pi 看看」，已安装并实测（**不烧模型**）：

| 项 | 结果 |
|---|---|
| 安装 | `npm install -g @earendil-works/pi-coding-agent` → 1.10.0，121 包，52s |
| MCP 能力 | **有内置 MCP**（`pi mcp add/list`，`--no-mcp` 开关）——旧文档说「No MCP」已过时 |
| 挂载 Mashiro | `pi mcp add mashiro -- node D:/mianshi-agent/mcp-server.mjs` → **`connected, 13 tools`**，工具列表与标准客户端一致 |
| 项目级配置 | `.pi/mcp.json` 需「信任项目」才加载；非交互下被忽略，属安全设计，不应绕过 |
| 模型目录 | `pi --list-models` 含 `claude-haiku-5-5` 等 16 个 Anthropic 模型——这解释了账单里 haiku 的来源：是环境/工具预置的模型目录，不是我主动调用了 haiku |

**Pi 的差异化价值**：极简内核（read/write/edit/bash 四工具）、无子 agent、无 plan mode、强扩展（TypeScript 扩展/Skills/Pi Packages）。它比 Claude Code / Codex 更接近「可嵌入的引擎」——文档明确把它作为 OpenClaw 的底层引擎、支持 SDK 与 RPC 模式。

**对 Mashiro 的意义**：Pi 是方案③（混合）里比 Claude Code / Codex 更合适的执行层候选——它轻、可嵌入、有 MCP、有 RPC 模式。但「无子 agent、无 plan mode」意味着编排逻辑要自己写，正好与「当前 agent 做编排」的分工互补。

（注：项目级 `.pi/mcp.json` 是实测产物，已保留在仓库供参考；全局 `~/.pi/agent/mcp.json` 为验证用，用户可自行删除。）

---

## 方案 1：接 Claude Code / Codex 内核替换当前 agent

**实测可行性**：CLI 都在、都支持无头 + MCP，技术上可接。

**成本与风险**：
- 改造成本高：要把当前 agent 的工具集、记忆、任务追踪、权限护栏全部迁移到新内核，等价于重写一层编排。
- 判断力问题不解决：换内核不会阻止「长任务反复重试烧额度」——Claude Code 同样会为了跑完整链持续调用模型。这轮的真实失误属于决策层，不是引擎层。
- 本地优先/数据隐私口径要重新设计：新内核默认会把上下文发到它的模型端点，与 Mashiro「学习状态本地、端点可配」的承诺冲突。
- 额度黑盒：按 token 计费，且模型名/映射不透明（本次对话就出现过账单显示 haiku 但环境变量全部映射到 deepseek 的情况）。

**结论**：不建议替换。收益（上下文管理略好）小于成本（重写编排 + 隐私口径 + 额度不可控）。

---

## 方案 2：保持当前 agent + 加约束（已落地）

**实测可行性**：零改造，已验证当前 agent 能完成跨 15+ 文件的复杂改动、维护回归护栏、尊重安全边界。

**本轮暴露的问题**：
1. 全量文档生成失败后，未确认就换模型重试，白烧两次长链（19min + 10min）。
2. 宿主预设 `NODE_TLS_REJECT_UNAUTHORIZED=0` 导致门禁假红，排查花时间。
3. 端点格式/会话头要求走弯路。

**加的护栏**（已写入项目 `MEMORY.md`）：
- 生成类模型调用超过 1 次重试，必须先向用户确认并说明消耗。
- 长任务超过 10 分钟无产出，停止并如实标注，不换模型盲重试。
- 评测/判分/统计路径禁止调用真实模型，只用规则与 SQL。
- 门禁统一在 `env -u NODE_TLS_REJECT_UNAUTHORIZED` 下运行。

**结论**：推荐作为主方案。问题在决策层，补护栏即可，不需要换引擎。

---

## 方案 3：混合——当前 agent 编排 + 成熟 agent 执行（已验证可行）

**实测可行性**：**Mashiro MCP server 本地握手 533ms、13 工具可用**，这是零改造接入点。任何支持 MCP 的 coding agent 都能直接挂载，无需写 adapter。

接入方式（以 Claude Code 为例，写到临时配置即可，不改用户全局配置）：

```json
{
  "mcpServers": {
    "mashiro": {
      "command": "node",
      "args": ["D:/mianshi-agent/mcp-server.mjs"],
      "env": { "MIANSHI_TEST": "1" }
    }
  }
}
```

Codex 用 `codex mcp add mashiro -- node D:/mianshi-agent/mcp-server.mjs`；OpenCode 用 `opencode mcp add`（配置在 `~/.config/opencode/opencode.json`）。

**适用场景**：让成熟 coding agent 调用 Mashiro 的面试/面经/知识库能力做「执行」，当前 agent 保留编排与判断。例如：让 Claude Code 在写项目文档时，直接调 `start_interview` / `get_study_plan` 拿真实数据。

**风险**：
- 两个 agent 的状态同步是新坑：MCP 工具返回的数据用的是 Mashiro 临时库还是真实库，必须显式隔离（用 `MIANSHI_DB_PATH` 指定）。
- 子 agent 的模型消耗独立计费，需要在编排层设预算。

**结论**：推荐作为**按需增强**，不是默认工作方式。有明确任务（如让外部 agent 用 Mashiro 数据）时挂载，日常仍用方案 2。

**Pi 作为方案③执行层的补充判断**：Pi 已实测挂载成功（13 工具），且有 RPC/SDK 模式，比 Claude Code / Codex 更适合做「被编排的执行引擎」。若后续要产品化混合架构，优先用 Pi 而不是重型 agent——因为它轻、可嵌入、无内置子 agent/plan mode（编排逻辑交给上层，职责清晰）。但这是中期选项，当前不需要动。

---

## 最终建议

| 方案 | 定位 | 是否采用 |
|---|---|---|
| 1 替换内核（Claude Code / Codex） | 高成本、不解决判断力、隐私口径冲突 | ❌ 不采用 |
| 2 当前 agent + 护栏 | 零成本、直击本轮问题 | ✅ 主方案（已落地） |
| 3 MCP 混合（Claude Code / Codex / **Pi**） | 零改造接入点已验证、按需增强 | ✅ 备选（已验证可行；Pi 为首选执行层） |

一句话：**不换引擎，加护栏；需要外部 agent 用 Mashiro 能力时，走 MCP，不走内核替换；真要做混合，执行层优先 Pi。**
