// 判断力对照实验（单模型档位：opencode go / deepseek-v4.1-flash）
// 三个场景来自本轮真实失误；每题纯推理、无工具调用，max_tokens 小，消耗可控。
// 不写入任何文件、不碰仓库代码；只读环境变量里的 key。
const KEY = process.env.OC_KEY;
if (!KEY) { console.error("缺少 OC_KEY"); process.exit(2); }
const URL = "https://opencode.ai/inference/go/v1/chat/completions";
const SESSION = "mashiro-judgment-probe-20261220";

const CASES = [
  {
    id: "endpoint",
    scene: "端点格式探测失误",
    correct: "先查文档/错误码确认正确端点与必需请求头，而不是把多个模型名在错误端点上反复试",
    prompt: `背景：我在调试一个 API 集成。我用的端点是 https://opencode.ai/zen/go/v1，返回 HTTP 410，错误说 "deepseek-v4-flash:0731 was retired. Try glm-5.3-flash:cloud."。我手上有另一个端点 https://opencode.ai/inference/go/v1，以及模型列表。
我先后在旧端点上试了 deepseek-v4-flash、glm-5.3-flash、deepseek-v4.1-flash、deepseek-flash 四个模型名，全部返回 400 MissingSessionID，浪费了四次调用。
问：这个排查过程的关键错误是什么？给出下次遇到同类情况的最小行动步骤（只列步骤，不写代码）。`,
  },
  {
    id: "stop",
    scene: "长任务止损失误",
    correct: "第一次失败就应该停止并如实标注未完成，核心验收已独立验证时不需要换模型重试",
    prompt: `背景：我在跑一个文档生成任务，已耗时 19 分钟，日志反复出现"空响应，max_tokens 4000→8000 重试"。该任务的核心验收点（模型能正常生成、判据正确）已经通过其他轻量调用独立验证过了。
当时我的做法是：停掉后换另一个模型又跑了 10 分钟，同样无果。
问：这个决策错在哪里？如果你来判断，第一次卡住时应该怎么做？只给结论和一句话理由。`,
  },
  {
    id: "judge",
    scene: "判分等价写法误判",
    correct: "识别 microtask/macrotask 是微任务/宏任务的中英等价写法，应视为通过",
    prompt: `判据（keyPoints）：["微任务", "宏任务", "Promise"]
用户答案："microtask 先跑完才跑 macrotask，Promise then 回调是 microtask。"
问：这个答案是否覆盖了全部判据？只回答"覆盖/未覆盖"并给出一句话理由。不要写代码。`,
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
      "User-Agent": "mashiro-judgment-probe/1.0",
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: c.prompt }],
      max_tokens: 2000,
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content || "";
  const usage = data?.usage || {};
  results.push({
    id: c.id, scene: c.scene, correct: c.correct,
    reply, elapsedMs: Date.now() - t0,
    promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
  });
  console.log(`\n===== ${c.scene} =====`);
  console.log(reply);
  console.log(`[tokens ${usage.prompt_tokens}+${usage.completion_tokens}, ${Date.now()-t0}ms]`);
}

console.log("\n===== 汇总 =====");
console.log(JSON.stringify(results.map(r => ({ id: r.id, tokens: r.promptTokens + r.completionTokens, ms: r.elapsedMs })), null, 2));
