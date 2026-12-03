// 产品化 P0-3 护栏：原生面板不再调用浏览器原生 confirm/alert，统一走应用内弹窗。
// 背景：Electron 渲染进程对原生弹窗支持不稳定，且系统框与应用视觉割裂——
// 删除会话/归档岗位等破坏性操作的确认曾可能因原生弹窗抛错而中止。
// 本测试锁死：① 组件已定义；② 原生面板源码无裸 confirm/alert；③ 调用点已迁到应用内组件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

const CORE = [
  "desktop/renderer/panel-core.js",
  "desktop/renderer/panel-chat.js",
  "desktop/renderer/panel-study.js",
  "desktop/renderer/panel-jobs.js",
  "desktop/renderer/panel-rest.js",
];

test("P0-3①：应用内确认/提示组件已定义在 panel-core", () => {
  const core = read("desktop/renderer/panel-core.js");
  assert.match(core, /window\.__askConfirm\s*=/, "应有 __askConfirm 应用内确认弹窗");
  assert.match(core, /window\.__toast\s*=/, "应有 __toast 应用内轻提示");
  assert.match(core, /aria-modal="true"/, "确认弹窗应有 aria-modal 可访问性语义");
});

test("P0-3②：原生面板源码无裸 confirm/alert 调用", () => {
  for (const f of CORE.slice(1)) {
    const src = read(f);
    assert.doesNotMatch(src, /(^|[^.\w])confirm\(/m, `${f} 不应再有裸 confirm(`);
    assert.doesNotMatch(src, /(^|[^.\w])alert\(/m, `${f} 不应再有裸 alert(`);
  }
});

test("P0-3③：调用点已迁到应用内组件（破坏性操作仍有二次确认）", () => {
  const chat = read("desktop/renderer/panel-chat.js");
  const study = read("desktop/renderer/panel-study.js");
  assert.ok(chat.includes("__askConfirm(") && chat.includes("删除当前会话"), "删除会话走应用内确认");
  assert.ok(study.includes("__askConfirm(") && study.includes("复盘"), "删除复盘走应用内确认");
  const rest = read("desktop/renderer/panel-rest.js");
  assert.match(rest, /__toast\(/, "原 alert 提示走应用内 toast");
});
