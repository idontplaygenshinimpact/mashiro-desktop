// 产品重定位护栏：一级功能域导航（目标/今日/实战/助手/数据）
// 背景：原 10 个平级 Tab 让"从哪开始"不可见，主线锚点（就绪度）排在第 8 位。
// 重排只加导航层，不改 tab id / section id / switchTab 语义——本护栏钉住"域映射完整性"与"默认落点"。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withPanel, tick } from "./panel-helper.mjs";

const R = (p) => new URL("../" + p, import.meta.url);
const html = readFileSync(R("desktop/renderer/panel.html"), "utf8");
const core = readFileSync(R("desktop/renderer/panel-core.js"), "utf8");

const DOMAINS = ["goal", "today", "combat", "assistant", "data"];

test("一级导航：5 个功能域按钮齐全且带 data-domain", () => {
  for (const d of DOMAINS) {
    assert.ok(html.includes(`data-domain="${d}"`), `缺一级域按钮 data-domain="${d}"`);
  }
  assert.equal((html.match(/class="domain[ "]/g) || []).length, 5, "应恰好 5 个功能域");
});

test("二级导航：每个 Tab 都归属唯一功能域（无遗漏、无跨域）", () => {
  const tabs = [...html.matchAll(/<button class="tab[^"]*" data-tab="([^"]+)" data-domain="([^"]+)"/g)];
  assert.ok(tabs.length >= 10, `应至少有 10 个带域的 Tab（实得 ${tabs.length}）`);
  const seen = new Set();
  for (const [, tab, domain] of tabs) {
    assert.ok(DOMAINS.includes(domain), `Tab ${tab} 的域 ${domain} 不在 5 个域内`);
    assert.ok(!seen.has(tab), `Tab ${tab} 重复登记`);
    seen.add(tab);
  }
  // 与 panel-core 的 DOMAIN_TABS 映射逐项对齐
  const m = core.match(/const DOMAIN_TABS = \{([\s\S]*?)\};/);
  assert.ok(m, "panel-core 应有 DOMAIN_TABS 映射");
  const mapped = [...m[1].matchAll(/(\w+):\s*\[([^\]]*)\]/g)];
  const fromCore = new Set();
  for (const [, domain, list] of mapped) {
    assert.ok(DOMAINS.includes(domain), `DOMAIN_TABS 出现未知域 ${domain}`);
    for (const t of list.split(",").map((s) => s.trim().replace(/["']/g, "")).filter(Boolean)) {
      assert.ok(!fromCore.has(t), `Tab ${t} 在 DOMAIN_TABS 中重复归属`);
      fromCore.add(t);
    }
  }
  assert.deepEqual([...fromCore].sort(), [...seen].sort(), "DOMAIN_TABS 与 HTML 的 data-domain 必须完全一致");
});

test("默认落点：首屏进入「目标 · 就绪度」（回答『我还差什么』）", () => {
  assert.match(html, /<section id="tab-readiness" class="tab-panel active">/, "readiness 应为默认激活面板");
  assert.ok(!/<section id="tab-interview" class="tab-panel active">/.test(html), "interview 不应再是默认");
  assert.match(html, /<button class="tab active" data-tab="readiness"[^>]*data-domain="goal"/, "默认 Tab 应是 goal 域的就绪度");
});

test("点击一级域 → 只显示该域 Tab，并进入该域主入口", async () => {
  await withPanel(async ({ window }) => {
    const doc = window.document;
    assert.equal(doc.querySelectorAll(".domain").length, 5, "面板内应有 5 个域按钮");

    // 点「今日」→ 进入清单，且只显示 study/practice
    doc.querySelector('.domain[data-domain="today"]').click();
    await tick(20);
    assert.ok(doc.querySelector('.domain[data-domain="today"]').classList.contains("active"), "今日域应高亮");
    assert.ok(doc.getElementById("tab-study").classList.contains("active"), "应进入该域主入口（清单）");
    const visible = [...doc.querySelectorAll("#tab-nav .tab")].filter((b) => !b.hidden).map((b) => b.dataset.tab);
    assert.deepEqual(visible.sort(), ["practice", "study"], `今日域应只显示清单/专项练习，实得 ${visible.join(",")}`);

    // 点「实战」→ 面试
    doc.querySelector('.domain[data-domain="combat"]').click();
    await tick(20);
    assert.ok(doc.getElementById("tab-interview").classList.contains("active"), "实战域主入口是面试");
    assert.ok(!doc.getElementById("tab-study").classList.contains("active"), "切域后旧面板应失活");
  });
});

test("点击域内 Tab → 一级域自动跟着高亮（switchTab 同步域）", async () => {
  await withPanel(async ({ window }) => {
    const doc = window.document;
    doc.querySelector('.tab[data-tab="kb"]').click();
    await tick(20);
    assert.ok(doc.querySelector('.domain[data-domain="assistant"]').classList.contains("active"), "知识库属于助手域，域应自动高亮");
    assert.equal(doc.body.dataset.domain, "assistant", "body 记录当前域（供样式/埋点用）");
  });
});
