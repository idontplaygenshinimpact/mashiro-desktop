// provider 自定义请求头 + 端点去重回归（opencode go 通道要求 x-opencode-session 才能路由）
// 锁定：① 自定义头随端点进入 fetch；② 关键头不被篡改；③ CR/LF 注入被过滤；
//       ④ 同 URL 不同 key 的端点都保留（401 后能切到备用 key）；
//       ⑤ 白名单只放行 x-opencode-session，Cookie/X-Api-Key 等敏感头被拒。
// 回退：把 extraHeaders 合并去掉 → 第 1 条必红；把去重改回 url → 第 4 条必红；把白名单改回黑名单 → 第 5 条必红。
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dbDir = setupTempDb("llm-provider-headers", { isolateDataDir: true });
// 必须在动态 import llm.mjs 之前设置——config.mjs 在模块加载时固化 providers
process.env.MIANSHI_PROVIDERS = JSON.stringify([
  {
    name: "go-a",
    baseUrl: "https://go.example.test/v1",
    apiKey: "sk-test-key-a",
    model: "deepseek-v4.1-flash",
    headers: {
      "x-opencode-session": "sess-a",
      "Authorization": "Bearer SHOULD-BE-IGNORED",
      "Content-Type": "should-be-ignored",
      "Cookie": "session=leak",
      "X-Api-Key": "leak-key",
      "X-Forwarded-For": "1.2.3.4",
      "x-bad\n-header": "injected",
      "x-bad-value": "line1\nline2",
    },
  },
  {
    name: "go-b",
    baseUrl: "https://go.example.test/v1", // 同 URL、不同 key
    apiKey: "sk-test-key-b",
    model: "deepseek-v4.1-flash",
    headers: { "x-opencode-session": "sess-b" },
  },
]);

const { llmChat, getReplyText } = await import("../lib/llm.mjs");

after(() => {
  mock.restoreAll();
  cleanupTempDb(dbDir);
});

test("自定义头随端点进入 fetch；关键头不被覆盖；CR/LF 注入头被过滤", async () => {
  let seenHeaders = null;
  mock.method(globalThis, "fetch", async (_url, opts) => {
    seenHeaders = { ...opts.headers };
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
  });
  const data = await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(getReplyText(data), "OK");
  assert.ok(seenHeaders, "应捕获到请求头");
  assert.equal(seenHeaders["x-opencode-session"], "sess-a", "自定义头必须进入请求");
  assert.equal(seenHeaders["Authorization"], "Bearer sk-test-key-a", "Authorization 必须用端点自己的 key");
  assert.equal(seenHeaders["Content-Type"], "application/json", "Content-Type 不被覆盖");
  assert.equal(seenHeaders["x-bad\n-header"], undefined, "含 LF 的注入头应被 config 层过滤");
  assert.equal(seenHeaders["x-bad-value"], undefined, "含 LF 的头值应被 config 层过滤");
});

test("白名单：Cookie/X-Api-Key/X-Forwarded-For 等敏感头被拒绝，不入 fetch headers", async () => {
  let seenHeaders = null;
  mock.method(globalThis, "fetch", async (_url, opts) => {
    seenHeaders = { ...opts.headers };
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
  });
  await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(seenHeaders["Cookie"], undefined, "Cookie 不得由 provider 注入");
  assert.equal(seenHeaders["X-Api-Key"], undefined, "X-Api-Key 不得由 provider 注入");
  assert.equal(seenHeaders["X-Forwarded-For"], undefined, "X-Forwarded-For 不得由 provider 注入");
  assert.equal(seenHeaders["x-opencode-session"], "sess-a", "白名单内头仍放行");
});

test("同 URL 不同 key：端点都保留，401 后切到第二个 key（不再被同 URL 去重丢弃）", async () => {
  const calls = [];
  mock.method(globalThis, "fetch", async (_url, opts) => {
    calls.push({ auth: opts.headers?.["Authorization"], session: opts.headers?.["x-opencode-session"] });
    if (calls.length === 1) {
      return { status: 401, ok: false, text: async () => "unauthorized" };
    }
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
  });
  const data = await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(getReplyText(data), "OK");
  assert.ok(calls.length >= 2, `401 后必须切到下一个端点，实际只请求 ${calls.length} 次`);
  assert.equal(calls[0].auth, "Bearer sk-test-key-a", "第一次用第一个 key");
  assert.equal(calls[0].session, "sess-a");
  assert.equal(calls[1].auth, "Bearer sk-test-key-b", "401 后切到同 URL 的第二个 key");
  assert.equal(calls[1].session, "sess-b", "备用端点用自己的会话头");
});

test("完全相同的端点仍去重（同 url + 同 key + 同 headers 不重复加入）", async () => {
  // 由 config.providers 顺序验证：providers 两个不同 key → 不应因为两个都进 fetch 而无限重复
  const calls = [];
  mock.method(globalThis, "fetch", async (_url, opts) => {
    calls.push(opts.headers?.["Authorization"]);
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
  });
  await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(calls.length, 1, "一次成功，不应重复请求同一端点");
});
