// 技术可见化护栏（阶段 3）：把"技术怎么工作"显式呈现在产品里，而不是只躺在代码/README。
// 三处：① 就绪度证据链 ② 复盘回流卡 ③ 关于/架构页。任一被删都会红。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withPanel, tick } from "./panel-helper.mjs";

const R = (p) => new URL("../" + p, import.meta.url);
const html = readFileSync(R("desktop/renderer/panel.html"), "utf8");
const core = readFileSync(R("desktop/renderer/panel-core.js"), "utf8");
const readiness = readFileSync(R("desktop/renderer/panel-readiness.js"), "utf8");
const study = readFileSync(R("desktop/renderer/panel-study.js"), "utf8");
const css = readFileSync(R("desktop/renderer/panel.css"), "utf8");
const session = readFileSync(R("lib/interview-session.ts"), "utf8");

test("① 就绪度证据链：分数旁可展开「这分怎么来的」，且引用真实 evidence", () => {
  assert.match(readiness, /rd-evidence/, "应有证据链折叠区");
  assert.ok(readiness.includes("这分怎么来的"), "应有用户可懂的标题");
  // 必须读后端回传的 evidence，不能前端编造
  assert.match(readiness, /g\?\.evidence|g\.evidence/, "证据必须来自 gaps.evidence");
  assert.match(css, /\.rd-evidence/, "应有证据链样式");
  assert.ok(!/rd-evidence[\s\S]{0,200}Math\.random/.test(readiness), "证据不得是随机/编造值");
});

test("② 复盘回流卡：后端返回结构化 flow（不是只塞在提示文本里）", () => {
  assert.match(session, /flow\?:?\s*\{|flow:\s*\{/, "EndInterviewResult 应有 flow 字段");
  for (const k of ["weakExposed", "weakTopics", "planAdded", "cardsAdded"]) {
    assert.ok(session.includes(k), `flow 应包含 ${k}`);
  }
  assert.match(session, /flow:\s*\{\s*weakExposed/, "返回体应组装 flow");
  assert.match(study, /ivFlowHtml/, "前端应有回流卡渲染");
  assert.match(study, /showIvReport\(end\.report,\s*end\.flow\)/, "复盘弹窗应传入 flow");
});

test("③ 关于/架构页：顶栏入口 + 三张图（三态渲染 / Agent 循环 / 数据闭环）", () => {
  assert.ok(html.includes('id="about-btn"'), "顶栏应有关于入口");
  assert.ok(html.includes('id="about-overlay"'), "应有关于弹窗容器（DOM 一致性护栏要求静态存在）");
  for (const key of ["renderer", "agent", "loop"]) {
    assert.ok(core.includes(`${key}:`), `应有三张架构图之一：${key}`);
  }
  assert.ok((core.match(/<svg viewBox/g) || []).length >= 3, "应至少内联 3 张 SVG");
  assert.ok(core.includes("面试陪练"), "关于页应使用新定位名");
});

test("③ 交互：点顶栏 ⓘ 能打开关于弹窗（内容注入且可关闭）", async () => {
  await withPanel(async ({ window }) => {
    const doc = window.document;
    const ov = doc.getElementById("about-overlay");
    assert.ok(ov, "关于弹窗容器存在");
    assert.ok(ov.classList.contains("hidden"), "初始隐藏");

    doc.getElementById("about-btn").click();
    await tick(20);
    assert.ok(!ov.classList.contains("hidden"), "点击后应打开");
    assert.ok(ov.innerHTML.includes("<svg"), "打开后应注入架构图");
    assert.ok(ov.innerHTML.includes("这分怎么来的") === false, "关于页不应混入证据链文案");

    // 关闭按钮
    const close = ov.querySelector(".sd-close");
    assert.ok(close, "应有关闭按钮");
    close.click();
    await tick(10);
    assert.ok(ov.classList.contains("hidden"), "点关闭应隐藏");
  });
});
