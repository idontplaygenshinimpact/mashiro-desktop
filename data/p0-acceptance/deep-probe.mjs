// 大规模判断力实验（单模型：opencode go / deepseek-v4.1-flash）
// 三个真实项目场景，给足源码/文档上下文 + 输出预算，检验深度分析能力。
// 仍然：无工具调用、不碰仓库代码、key 只走环境变量。
const KEY = process.env.OC_KEY;
if (!KEY) { console.error("缺少 OC_KEY"); process.exit(2); }
const URL = "https://opencode.ai/inference/go/v1/chat/completions";
const SESSION = "mashiro-deep-probe-20261220";
const fs = await import("node:fs");

// 任务1：代码审查——给真实的 llm.ts 端点构建与 fetch 段
const llmSrc = fs.readFileSync("lib/llm.ts", "utf8").split("\n").slice(193, 270).join("\n");
// 任务2：架构判断——给完整的候选题模块
const candSrc = fs.readFileSync("lib/question-candidates.ts", "utf8");
// 任务3：证据分级——给 P0 验收记录
const p0Doc = fs.readFileSync("docs/Mashiro-备考教练P0-验收记录.md", "utf8");

const CASES = [
  {
    id: "review",
    scene: "任务1·代码审查：端点构建与请求头",
    prompt: `以下是 Mashiro 项目 lib/llm.ts 的真实代码片段（端点构建 + fetch 调用）：

\`\`\`typescript
${llmSrc}
\`\`\`

请做代码审查，重点回答：
1. 这段代码的端点 failover 顺序是什么？如果第一个端点返回 401/410，会怎样？
2. 自定义请求头（headers）与关键头（Authorization/Content-Type）的合并顺序有没有安全问题？
3. 如果 provider 配置了错误的 baseUrl，这段代码会表现为什么症状？

要求：基于代码事实回答，不要泛泛而谈。指出具体行或逻辑分支。`,
    checkpoints: [
      "端点顺序：settings > providers > main > fallback",
      "401/410 属非重试错误，会 throw 后切下一个端点",
      "关键头后置覆盖，自定义头不能篡改 Authorization",
      "错误 baseUrl 会超时或 404 后 failover，最终全部失败",
    ],
  },
  {
    id: "arch",
    scene: "任务2·架构判断：候选题模块是否闭环",
    prompt: `以下是 Mashiro 项目 lib/question-candidates.ts 的真实代码：

\`\`\`typescript
${candSrc}
\`\`\`

需求背景：P1 要求「岗位缺口 → 候选题（带来源/原句/判据）→ 三组输入（有面经/重复采集/无面经）→ 幂等归并 → 采纳练习 → 结果写回原考点；依据不足标待核对」。

请判断这段代码是否满足上述需求，逐条列出：
1. 幂等是怎么保证的？重复采集会发生什么？
2. 无判据的题（pending）能否被采纳为练习？代码在哪一层拦截？
3. 采纳练习后，结果如何写回原岗位考点？是否存在漏洞？
4. 有没有明显缺失的能力？

要求：只依据代码事实，不要臆测。`,
    checkpoints: [
      "dedupe_key = roleId+归一化point+归一化question，UNIQUE 约束保证幂等",
      "pending 题在 adoptToPractice 里被拒绝（status !== ready）",
      "writeBackToGap 更新 readiness_gaps.state，但依赖调用方显式调用（非自动）",
      "缺失：没有自动从面经抽取题的逻辑（模块只提供 upsert 接口）",
    ],
  },
  {
    id: "evidence",
    scene: "任务3·证据分级：验收记录里哪些是真实执行",
    prompt: `以下是 Mashiro 项目 P0 验收记录的真实内容：

\`\`\`markdown
${p0Doc}
\`\`\`

请仔细阅读，回答：
1. 这份记录里，哪些验证是「真实执行」？哪些是「脚本/HTTP 模拟」？哪些是「环境阻塞/待验」？请分类列出。
2. 关于「真实模型生成」这一项，记录的结论是什么？是全量完成还是部分完成？
3. 记录里有没有自相矛盾或夸大之处？如果有，指出具体位置。

要求：严格依据文档措辞，不要脑补。`,
    checkpoints: [
      "真实执行：质量门禁、三层追问（规则判题）、Electron 端到端 26/26、MCP 握手",
      "模拟：手机侧 HTTP 接口（非真机）、双 JD 生产链路（非 GUI 截图）",
      "阻塞：物理真机、一周自然观察、全量文档生成（明确写未完成）",
      "全量生成两项均超时停止，只单步生成留证——记录诚实，无夸大",
    ],
  },
];

const results = [];
for (const c of CASES) {
  const t0 = Date.now();
  const res = await fetch(URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${KEY}`,
      "x-opencode-session": SESSION,
      "User-Agent": "mashiro-deep-probe/1.0",
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: c.prompt }],
      max_tokens: 12000,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content || "";
  const usage = data?.usage || {};
  results.push({
    id: c.id, scene: c.scene, checkpoints: c.checkpoints,
    reply, elapsedMs: Date.now() - t0,
    promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
  });
  console.log(`\n===== ${c.scene} =====`);
  console.log(reply);
  console.log(`[tokens ${usage.prompt_tokens}+${usage.completion_tokens}, ${Date.now()-t0}ms]`);
}

fs.writeFileSync("data/p0-acceptance/deep-probe-result.json", JSON.stringify(results, null, 2));
console.log("\n===== 汇总 =====");
console.log(JSON.stringify(results.map(r => ({ id: r.id, tokens: r.promptTokens + r.completionTokens, ms: r.elapsedMs, replyChars: r.reply.length })), null, 2));
