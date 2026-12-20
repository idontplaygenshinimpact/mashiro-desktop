// 出境策略单测：端点地域分类 + all/no-overseas/local-only + 显式白名单
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { evaluateEgress, classifyEndpoint, currentEgressPolicy } from "../lib/egress-policy.ts";

const saved = { policy: process.env.MIANSHI_EGRESS_POLICY, allow: process.env.MIANSHI_EGRESS_ALLOW_HOSTS };
function setEnv(policy, allow) {
  if (policy === undefined) delete process.env.MIANSHI_EGRESS_POLICY; else process.env.MIANSHI_EGRESS_POLICY = policy;
  if (allow === undefined) delete process.env.MIANSHI_EGRESS_ALLOW_HOSTS; else process.env.MIANSHI_EGRESS_ALLOW_HOSTS = allow;
}
afterEach(() => {
  if (saved.policy === undefined) delete process.env.MIANSHI_EGRESS_POLICY; else process.env.MIANSHI_EGRESS_POLICY = saved.policy;
  if (saved.allow === undefined) delete process.env.MIANSHI_EGRESS_ALLOW_HOSTS; else process.env.MIANSHI_EGRESS_ALLOW_HOSTS = saved.allow;
});

test("classifyEndpoint：本地/私网 → local，境内域名 → domestic，其余 → overseas", () => {
  for (const u of ["http://127.0.0.1:11434/v1", "https://localhost:8899", "http://192.168.1.5:8080", "https://[::1]:8080"]) {
    assert.equal(classifyEndpoint(u), "local", u);
  }
  for (const u of ["https://api.deepseek.com/v1", "https://dashscope.aliyuncs.com/compatible-mode/v1", "https://open.bigmodel.cn/api/paas/v4", "https://x.y.cn/v1"]) {
    assert.equal(classifyEndpoint(u), "domestic", u);
  }
  for (const u of ["https://api.openai.com/v1", "https://opencode.ai/inference/go/v1", "https://api.anthropic.com"]) {
    assert.equal(classifyEndpoint(u), "overseas", u);
  }
});

test("策略 all（默认）：全部放行；非法 URL 拒绝", () => {
  setEnv(undefined, undefined);
  assert.equal(currentEgressPolicy(), "all");
  assert.equal(evaluateEgress("https://api.openai.com/v1").allowed, true);
  assert.equal(evaluateEgress("not a url").allowed, false);
});

test("策略 no-overseas：允许本地/境内，阻断境外；白名单可显式放行", () => {
  setEnv("no-overseas", undefined);
  assert.equal(evaluateEgress("http://127.0.0.1:11434/v1").allowed, true);
  assert.equal(evaluateEgress("https://api.deepseek.com/v1").allowed, true);
  const blocked = evaluateEgress("https://api.openai.com/v1");
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /no-overseas/);
  setEnv("no-overseas", "api.openai.com,*.example.org");
  assert.equal(evaluateEgress("https://api.openai.com/v1").allowed, true);
  assert.equal(evaluateEgress("https://sub.example.org/v1").allowed, true);
  assert.equal(evaluateEgress("https://other.example.net/v1").allowed, false);
});

test("策略 local-only：只允许本机/私网；境内模型端点也阻断", () => {
  setEnv("local-only", undefined);
  assert.equal(evaluateEgress("http://localhost:11434/v1").allowed, true);
  const domestic = evaluateEgress("https://api.deepseek.com/v1");
  assert.equal(domestic.allowed, false);
  assert.match(domestic.reason, /local-only/);
  setEnv("local-only", "api.deepseek.com");
  assert.equal(evaluateEgress("https://api.deepseek.com/v1").allowed, true);
});
