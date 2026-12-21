// 端点熔断（冷却）回归：认证/下线类失败（401/402/403/404/410）的端点短期内不再重复尝试。
// 背景：2026-12-20 真实模型跑评测时，设置中心里 key 已失效的端点每次调用都先 401 再 failover，
// 单次白等几百 ms；熔断后第二次调用起直接跳过它。
// 回退：去掉 tryList 过滤 / 不调用 markEndpointUnhealthy → 第 2 条必红（第二次仍会撞坏端点）。
import { test, mock, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dbDir = setupTempDb("llm-endpoint-health", { isolateDataDir: true });
process.env.MIANSHI_PROVIDERS = JSON.stringify([
  { name: "bad", baseUrl: "https://bad.example.test/v1", apiKey: "sk-bad", model: "m" },
  { name: "good", baseUrl: "https://good.example.test/v1", apiKey: "sk-good", model: "m" },
]);

const { llmChat, getReplyText, markEndpointUnhealthy, markEndpointHealthy, isEndpointCoolingDown, resetEndpointHealth } = await import("../lib/llm.mjs");

after(() => {
  mock.restoreAll();
  cleanupTempDb(dbDir);
});
beforeEach(() => { resetEndpointHealth(); });

test("纯函数：标记后进入冷却、到期自动解除、healthy 立即解除", () => {
  const sig = "https://x.test/v1|sk-x|{}";
  assert.equal(isEndpointCoolingDown(sig, 1000), false, "未标记不应冷却");
  markEndpointUnhealthy(sig, "HTTP 401", 1000);
  assert.equal(isEndpointCoolingDown(sig, 1500), true, "标记后应冷却");
  assert.equal(isEndpointCoolingDown(sig, 1000 + 10 * 60 * 1000 + 1), false, "默认 10 分钟到期后应解除");
  markEndpointUnhealthy(sig, "HTTP 401", 2000);
  markEndpointHealthy(sig);
  assert.equal(isEndpointCoolingDown(sig, 2500), false, "成功一次应立即解除冷却");
});

test("401 端点进入冷却：第二次调用起不再请求它", async () => {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    if (String(url).startsWith("https://bad.example.test")) {
      return { status: 401, ok: false, text: async () => "unauthorized", headers: new Headers() };
    }
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }), headers: new Headers() };
  });
  const first = await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(getReplyText(first), "OK");
  assert.equal(urls.filter((u) => u.startsWith("https://bad.example.test")).length, 1, "首次应尝试坏端点一次");
  urls.length = 0;
  const second = await llmChat([{ role: "user", content: "hi again" }], { maxTokens: 16 });
  assert.equal(getReplyText(second), "OK");
  assert.equal(urls.filter((u) => u.startsWith("https://bad.example.test")).length, 0, "第二次应跳过冷却中的坏端点");
  assert.ok(urls.some((u) => u.startsWith("https://good.example.test")), "应直接命中好端点");
});

test("429/5xx 等瞬时错误不进冷却；reset 后恢复尝试", async () => {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    if (String(url).startsWith("https://bad.example.test")) {
      return { status: 503, ok: false, text: async () => "busy", headers: new Headers() };
    }
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }), headers: new Headers() };
  });
  await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  urls.length = 0;
  await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.ok(urls.some((u) => u.startsWith("https://bad.example.test")), "5xx 不应进入冷却（瞬时抖动要继续尝试）");
});

test("显式 MIANSHI_PROVIDERS 时不追加无会话头的默认端点（防 failover 到 400 MissingSessionID）", async () => {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    return { status: 503, ok: false, text: async () => "busy", headers: new Headers() };
  });
  await assert.rejects(() => llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 }));
  assert.ok(urls.length > 0, "应尝试过显式 provider");
  assert.ok(urls.every((u) => !u.includes("opencode.ai") && !u.includes("api.deepseek.com")),
    `显式 provider 模式下不应请求默认端点，实际：${urls.join(",")}`);
});

test("熔断不导致整体不可用：关键端点被标记冷却时仍能由其余端点返回结果", async () => {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    if (String(url).startsWith("https://bad.example.test")) {
      return { status: 401, ok: false, text: async () => "unauthorized", headers: new Headers() };
    }
    return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }), headers: new Headers() };
  });
  await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  urls.length = 0;
  // 把两个自定义端点都人为标记冷却：实现里 `ready.length ? ready : allowed` 保证仍会兜底尝试，且结果可用
  markEndpointUnhealthy("https://bad.example.test/v1|sk-bad|{}", "manual");
  markEndpointUnhealthy("https://good.example.test/v1|sk-good|{}", "manual");
  const r = await llmChat([{ role: "user", content: "hi" }], { maxTokens: 16 });
  assert.equal(getReplyText(r), "OK", "熔断不应让调用整体失败");
  assert.ok(urls.length > 0, "兜底仍应发起请求");
});
