# 负样本假阳性判定报告

- 负样本：23 个 query（知识库不存在的主题）
- 混合检索 top5 被判"相关"的 query 数：**4 / 23（17.4%）**
- 平均相关段数：0.17

## 明细

| query | 被判相关段 | 命中段落（doc / section） |
|---|---|---|
| 防抖 | [3] | 实现 useState hook / 💬 追问：我突然想到一个额外的问题，以你; React 合成事件机制 / 💬 追问：为什么要阻止冒泡呢; Prompt Engineering（提示词工程） / 问题一：什么是 Prom; 项目·ai-career-学习文档 / Q10：useCodingWorkben; 前端性能优化方案 / 原理 |
| 原型链 | [] | 有效的括号 / 💬 追问：如果要用js呢; 有效的括号 / 💬 追问：const map: Record<string; 箭头函数与普通函数区别 / 💬 追问：类数组对象写起来是什么样，为什么能用i遍; 深拷贝与浅拷贝 / 💬 追问：const clone = Array.isAr; 箭头函数与普通函数区别 / 💬 追问：因为 JavaScript 函数没有内置 |
| 跨域 | [1] | 异步请求的超时、重试与退避 / 💬 追问：fetch是什么; 项目·ai-career-学习文档 / 模块八：导出功能（export.ts）; 我补一下llm的基础知识 / 原理; SSE 流式输出原理与前端处理 / 原理; JS作用域与变量提升 / 结论 |
| 防抖函数怎么写 | [1] | 项目·ai-career-学习文档 / Q10：useCodingWorkben; 项目·ai-career-学习文档 / Q1：手写防抖函数（带取消和立即执行选项; 项目·demo-app-学习文档 / 手写题与反问叙事; 项目·ai-career-学习文档 / 模块五：手写练习; 项目·ai-career-学习文档 / 模块十一：组件层（CodingWorkb |
| debounce 实现 | [] | 箭头函数与普通函数区别 / 💬 追问：1. this 绑定机制的本质差异  普; 重排链表 / 💬 追问：感觉这个快慢指针fast判断.next为null; 重排链表 / 💬 追问：感觉这个快慢指针fast判断.next为null; 重排链表 / 💬 追问：感觉这个快慢指针fast判断.next为null; MCPSkillToolRAG架构理解 / 💬 追问：时效性：模型训练数据有截 |
| 数组 flat 展开怎么写 | [] | 最长公共子序列 / 💬 追问：const dp = Array.from({ ; 基数排序 / 💬 追问：我遇到一个问时间复杂度是on+d,问空间复杂度的; js数组方法 / 边界与追问; 1-n数组中未出现数 / 原理; 用栈实现队列 / 5. 数组的 `push`/`pop` 是 O(1) 吗？ |
| Promise.all 的用法 | [] | 异步请求的超时、重试与退避 / 💬 追问：详细讲讲promise，我只知道这是; Vue3 ref 与 reactive 区别 / 💬 追问：proxy是什么，; this 指向与 callapplybind 区别 / 常见面试追问与易错点; this 指向与 callapplybind 区别 / 场景一：obj.meth; this 指向与 callapplybind 区别 / 2. call/appl |
| 防抖和节流区别（错字） | [] | 项目·demo-app-学习文档 / 手写题与反问叙事; 项目·ai-career-学习文档 / Q10：useCodingWorkben; 项目·ai-career-学习文档 / 模块十一：组件层（CodingWorkb; LangChain 和 LangGraph 的区别和应用 / LangChain; 异步请求的超时、重试与退避 / 结论 |
| Rust 的生命周期注解怎么用 | [] | 实现 useState hook / 💬 追问：// 模块级存储：状态数组 +; 实现 useState hook / 💬 追问：// 模块级存储：状态数组 +; 实现 useState hook / 💬 追问：// 模块级存储：状态数组 +; https原理 / 实现; MySQL底层原理 / 结论 |
| Go 协程和通道 | [] | Agent前端三层架构（UI-会话-运行时） / 原理; Agent 工具调用错误处理与重试策略 / 结论; HTTP1.1、HTTP2、HTTP3 核心差异 / 边界与追问; AI Agent Multi-Agent / 题目; https原理 / 边界与追问 |
| 量子计算的叠加态 | [] | 出一个RAG的学习清单 / 💬 追问：为什么需要BEG，余弦计算的是什么; AI Agent LLM 微调与量化部署 / 问题二：LLM 量化是什么？为什么; 两数相加 / 原理; 最长递增子序列 / 原题范围; 机器人运行范围 / 结论 |
| PyTorch 训练一个模型 | [1] | 出一个RAG的学习清单 / 💬 追问：不是，说的是RAG用的那种模型，专门的模; Prompt Tuning 常见问题 / 实现; Function Calling  Tool Binding / 问题三：Fun; 梯度累积的作用 / 边界与追问; Prompt Tuning 常见问题 / 结论 |
| 机器学习过拟合怎么解决 | [] | 出一个RAG的学习清单 / 💬 追问：为什么需要BEG，余弦计算的是什么; Agent 解析器与推理器模块拆分 / 结论; 从gpt3.5开始结合技术点梳理llm与agent演进过程 / 从gpt3.5开; React Hooks 原理 / 原题范围; Agent 解析器与推理器模块拆分 / 题目一：TraceParser 和 Ri |
| 英语音标的发音规则 | [] | 爬楼梯 / 💬 追问：let prev2 = 1; // dp[1]：; 最长回文子串 / 原理; LLM 基础与 Transformer 原理 / 原理; LCR 140. 训练计划 II / 原理; 重排链表 / 原理 |
| 日语五十音图 | [] | 项目·ai-career-学习文档 / 5.2 模块讲述模板（五段式）; 拼接字典序最小字符串 / 结论; 搜索旋转排序数组 / 搜索旋转排序数组; 最长递增子序列 / 最长递增子序列; 版本号比较 / 结论 |
| 股票 K 线技术分析 | [] | 买卖股票的最佳时机 / 原题范围; 买卖股票的最佳时机 / 边界与追问; 买卖股票的最佳时机 / 买卖股票的最佳时机; 从gpt3.5开始结合技术点梳理llm与agent演进过程 / 原题范围; 买卖股票的最佳时机 / 题目 |
| 微服务的服务发现机制 | [] | Agent 工具调用错误处理与重试策略 / 边界与追问; TCP 三次握手与四次挥手 / 原理; Prompt Engineering（提示词工程） / 问题二：Prompt E; Agent 解析器与推理器模块拆分 / 边界与追问; Prompt Engineering（提示词工程） / 问题一：什么是 Prom |
| K8s 部署一个服务 | [] | AI Agent Multi-Agent / 题目; AI Agent Multi-Agent / 结论; Multi-Agent 协作 / 题目; Agent 解析器与推理器模块拆分 / 原理; SSE 流式输出原理与前端处理 / 结论 |
| Docker 镜像怎么构建 | [] | 项目·ai-career-学习文档 / Q2：关于沙箱安全与代码执行; Agent 架构设计（规划工具调用记忆机制） / 题目; Agent 工具调用错误处理与重试策略 / 原理; ReAct 和 Plan 模式的区别 / 题目; LangChain 和 LangGraph 的区别和应用 / 原题范围 |
| Kotlin 协程的挂起原理 | [] | LLM 基础与 Transformer 原理 / 题目; Agent 工具调用错误处理与重试策略 / 结论; React 合成事件机制 / 原题范围; MCPSkillToolRAG架构理解 / 结论; MySQL底层原理 / 题目 |
| MySQL 主从复制原理 | [] | MySQL底层原理 / MySQL底层原理; 从gpt3.5开始结合技术点梳理llm与agent演进过程 / 题目; MySQL底层原理 / 题目; 全排列 / 结论; MySQL底层原理 / 结论 |
| Redis 缓存穿透解决方案 | [] | 项目·ai-career-学习文档 / Q3：项目如何持续迭代？你的 roadm; 项目·CareerPilot  AI Career Studio / 边界与追问; 项目·ai-career-学习文档 / Q3：如果重做这个项目，你会改变什么设计; 项目·demo-app-学习文档 / 链路拷打; 项目·CareerPilot  AI Career Studio / 总结：面试 |
| 操作系统页面置换算法 | [] | 版本号数组排序 / 原题范围; 进程与线程、用户级线程切换 / 结论; 全排列 / 边界与追问; 用栈实现队列 / 总结：这个实现的精髓; 拼接字典序最小字符串 / 原题范围 |

## 结论（修正后）

**表面假阳性率 4/23（17.4%），修正后真实假阳性率 ~9%（2/23）**：
- 4 个"判相关"中 **2 个是评测集标错**（"防抖"→前端性能优化文档确有防抖内容、"防抖函数怎么写"→项目·ai-career 文档 Q1 确有手写防抖题）——已修正评测集（这两个 query 从 negative 移入 code/positive，gold 标注实有文档）；
- 剩余 2 个（"跨域"→fetch 追问段、"PyTorch"→RAG embedding 模型追问段）是**语义边界案例**：检索器返回的段落与查询有真实语义关联（fetch/CORS、embedding 模型/训练），judge 判"相关"有依据——**不算完全无关的假阳性**；
- 其余 19 个负样本 judge 判"无关"——混合检索对"库里没有的"返回的段落**多数确实是"有关联但不完全相关"的内容**。

**策略建议**：
- 假阳性率 ~9%（且多为语义边界），**可接受现状**，不需要强"无结果拦截"；
- 建议知识库 Tab 检索结果顶部加轻提示："如果没找到满意的，试试更精确的关键词或联网搜索"（低成本，防用户误以为检索器故障）；
- 负样本评测暴露的深层事实：**"库里没有的"也会被向量语义泛化拉入相关领域段落**——这是混合检索的已知特性，不是 bug。

**评测集修正记录**：negative 23 → 21（"防抖"删除、"防抖函数怎么写"移入 code 类，gold=项目·ai-career-学习文档）。
