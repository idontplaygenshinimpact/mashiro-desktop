// 产品化 P0-4 护栏：错误文案上屏前脱水。
// 锁死：① 中文人话原样透传（保护 readiness 域既有的人话断言）；② 英文技术代号/堆栈/SQL 不直接上屏。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { toUserMessage } = await import("../desktop/renderer/error-text.ts");

const FALLBACK = "操作未完成，请稍后重试";

test("P0-4①：中文人话原样透传（不破坏 readiness 的人话护栏）", () => {
  assert.equal(toUserMessage("roleId 必填——请先选择一个目标岗位"), "roleId 必填——请先选择一个目标岗位");
  assert.equal(toUserMessage("删除失败：数据库忙"), "删除失败：数据库忙");
});

test("P0-4②：英文技术代号转成中文", () => {
  assert.equal(toUserMessage("VALIDATION_ERROR"), "提交的内容不符合要求，请检查后重试");
  assert.equal(toUserMessage("SCHEMA_MISMATCH"), "服务返回的数据格式异常，请稍后重试");
  assert.equal(toUserMessage("ECONNREFUSED"), "后台服务未启动，请稍候或重启桌宠");
  assert.equal(toUserMessage("BAD_REQUEST"), FALLBACK);
});

test("P0-4③：堆栈/SQL/路径片段不外泄", () => {
  assert.equal(toUserMessage("TypeError: at foo (file.js:12:3)"), FALLBACK);
  assert.equal(toUserMessage("SELECT * FROM settings WHERE key=? syntax error"), FALLBACK);
  assert.equal(toUserMessage("C:\\Users\\wrx\\project crash"), FALLBACK);
});

test("P0-4④：空值/占位符给兜底", () => {
  assert.equal(toUserMessage(""), FALLBACK);
  assert.equal(toUserMessage(null), FALLBACK);
  assert.equal(toUserMessage("undefined"), FALLBACK);
});

test("P0-4⑤：原生 script 简版与 ESM 版对关键用例一致（防漂移）", () => {
  const core = readFileSync(new URL("../desktop/renderer/panel-core.js", import.meta.url), "utf8");
  assert.match(core, /window\.__toUserMessage\s*=/, "panel-core 应暴露同名脱水函数");
  for (const code of ["VALIDATION_ERROR", "SCHEMA_MISMATCH", "ECONNREFUSED", "ENOTFOUND", "ENOENT"]) {
    assert.ok(core.includes(code), `简版应覆盖 ${code}`);
  }
  const readiness = readFileSync(new URL("../desktop/renderer/panel-readiness.js", import.meta.url), "utf8");
  assert.match(readiness, /__toUserMessage\(/, "readiness 请求出口应调用脱水");
});

test("P0-4⑥：api-client 在错误抛出前脱水，且保留原始 body 供调试", () => {
  const api = readFileSync(new URL("../desktop/renderer/api-client.ts", import.meta.url), "utf8");
  assert.match(api, /toUserMessage\(/, "api-client 应调用脱水");
  assert.match(api, /err\.body = j/, "原始响应应保留在 err.body 供调试");
});
