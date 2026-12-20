// PII / 密钥脱敏单测：手机号/邮箱/身份证/API Key/Bearer 被替换为占位符；普通文本与时间戳不误伤
import test from "node:test";
import assert from "node:assert/strict";
import { maskPii, maskPiiMessages } from "../lib/pii-mask.ts";

test("maskPii：手机号/邮箱/身份证/API Key/Bearer 全部脱敏", () => {
  const raw = "联系 13812345678 / a.user+tag@example.com，身份证 110101199001011234，key sk-abcdefghijklmnop，Authorization: Bearer abcdefghijklmnopqrstuvwx";
  const out = maskPii(raw);
  assert.ok(out.includes("[PHONE]"));
  assert.ok(out.includes("[EMAIL]"));
  assert.ok(out.includes("[ID]"));
  assert.ok(out.includes("[KEY]") || out.includes("Bearer [KEY]"));
  for (const leak of ["13812345678", "a.user+tag@example.com", "110101199001011234", "sk-abcdefghijklmnop", "abcdefghijklmnopqrstuvwx"]) {
    assert.ok(!out.includes(leak), `不应包含原文片段：${leak}`);
  }
});

test("maskPii：正常时间戳/普通数字不被误判为手机号或证件号", () => {
  const s = "ts=1792180035163 订单 20261220 题号 1234567890123";
  assert.equal(maskPii(s), s);
});

test("maskPiiMessages：只脱敏文本内容，保留 role 等字段，不修改原数组", () => {
  const src = [
    { role: "system", content: "你是助手" },
    { role: "user", content: "我的手机 13900001111" },
  ];
  const out = maskPiiMessages(src);
  assert.equal(out[0].content, "你是助手");
  assert.equal(out[1].content, "我的手机 [PHONE]");
  assert.equal(src[1].content, "我的手机 13900001111", "原数组不被改写");
  assert.equal(out[1].role, "user");
});
