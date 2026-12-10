// provider 自定义请求头回归（opencode go 通道要求 x-opencode-session 才能路由）
// 锁定三件事：① 自定义头随端点进入 fetch；② 关键头（Authorization/Content-Type）不被 provider 篡改；
// ③ 带 CR/LF 的注入头被 config 层过滤。回退：把 extraHeaders 合并去掉 → 第 1 条必红。
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dbDir = setupTempDb("llm-provider-headers", { isolateDataDir: true });
// 必须在动态 import llm.mjs 之前设置——config.mjs 在模块加载时固化 providers
process.env.MIANSHI_PROVIDERS = JSON.stringify([{
  name: "go-test",
  baseUrl: "https://go.example.test/v1",
  apiKey: "sk-test-key",
  model: "deepseek-v4.1-flash",
  headers: {
    "x-opencode-session": "sess-123",
    "Authorization": "Bearer SHOULD-BE-IGNORED",
    "Content-Type": "should-be-ignored",
    "x-bad\n-header": "injected",
    "x-bad-value": "line1\nline2",
  },
}]);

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
  assert.equal(seenHeaders["x-opencode-session"], "sess-123", "自定义头必须进入请求");
  assert.equal(seenHeaders["Authorization"], "Bearer sk-test-key", "Authorization 必须用端点自己的 key，不被 provider.headers 覆盖");
  assert.equal(seenHeaders["Content-Type"], "application/json", "Content-Type 不被覆盖");
  assert.equal(seenHeaders["x-bad\n-header"], undefined, "含 LF 的注入头应被 config 层过滤");
  assert.equal(seenHeaders["x-bad-value"], undefined, "含 LF 的头值应被 config 层过滤");
});
