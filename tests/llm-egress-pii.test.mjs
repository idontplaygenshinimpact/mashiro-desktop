// LLM 出站控制回归：出境策略阻断（不发 fetch + 记安全事件）；MIANSHI_MASK_PII=1 时请求体脱敏
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dir = setupTempDb("llm-egress-pii", { isolateDataDir: true });
// 全部端点指向境外测试域名，配置在 import llm.ts（会加载 config.mjs）之前确定
process.env.MIANSHI_PROVIDERS = JSON.stringify([
  { name: "overseas-test", baseUrl: "https://api.openai.com/v1", apiKey: "test-key", model: "test-model" },
]);
process.env.DEEPSEEK_BASE_URL = "https://api.openai.com/v1";
process.env.DEEPSEEK_FALLBACK_BASE_URL = "https://api.openai.com/v1";
process.env.MIANSHI_EGRESS_POLICY = "all";

const { llmChat, getReplyText } = await import("../lib/llm.ts");
const { db } = await import("../lib/db.ts");
after(() => { cleanupTempDb(dir); });

function okResponse(content = "OK") {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}

test("no-overseas：境外端点被阻断、不发 fetch 并写 egress.blocked 安全事件", async () => {
  process.env.MIANSHI_EGRESS_POLICY = "no-overseas";
  const oldFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; throw new Error("should not fetch"); };
  try {
    await assert.rejects(() => llmChat([{ role: "user", content: "hi" }], { maxTokens: 8, timeout: 2000 }), /出境策略/);
  } finally {
    globalThis.fetch = oldFetch;
    process.env.MIANSHI_EGRESS_POLICY = "all";
  }
  assert.equal(called, 0, "被阻断端点不得发起网络请求");
  const rows = db.prepare("SELECT category, severity, event, detail FROM security_events WHERE event='egress.blocked'").all();
  assert.ok(rows.length >= 1, "必须记录阻断事件");
  assert.equal(rows[0].category, "egress");
  assert.equal(rows[0].severity, "warn");
});

test("MIANSHI_MASK_PII=1：出站 messages 中手机/邮箱/身份证/Key 脱敏，原数组不改", async () => {
  process.env.MIANSHI_EGRESS_POLICY = "all";
  process.env.MIANSHI_MASK_PII = "1";
  let captured = null;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { captured = JSON.parse(String(init.body)); return okResponse(); };
  try {
    const src = [{ role: "user", content: "联系 13812345678 或 a@b.com，身份证 110101199001011234，key sk-abcdefghijklmnop" }];
    const data = await llmChat(src, { maxTokens: 8, timeout: 2000 });
    assert.equal(getReplyText(data), "OK");
    assert.equal(src[0].content.includes("13812345678"), true, "调用方原数组不被改写");
    const sent = captured.messages[0].content;
    assert.ok(sent.includes("[PHONE]") && sent.includes("[EMAIL]") && sent.includes("[ID]"), `出站内容应脱敏：${sent}`);
    assert.ok(!sent.includes("13812345678") && !sent.includes("a@b.com") && !sent.includes("sk-abcdefghijklmnop"));
  } finally {
    globalThis.fetch = oldFetch;
    delete process.env.MIANSHI_MASK_PII;
  }
});

test("默认关闭脱敏：请求体保持原文（行为向后兼容）", async () => {
  process.env.MIANSHI_EGRESS_POLICY = "all";
  delete process.env.MIANSHI_MASK_PII;
  let captured = null;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { captured = JSON.parse(String(init.body)); return okResponse(); };
  try {
    await llmChat([{ role: "user", content: "手机 13812345678" }], { maxTokens: 8, timeout: 2000 });
    assert.equal(captured.messages[0].content, "手机 13812345678");
  } finally { globalThis.fetch = oldFetch; }
});
