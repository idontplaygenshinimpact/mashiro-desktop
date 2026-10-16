// 就绪度面板渲染护栏（jsdom 真加载经典脚本，非静态字符串断言）
//
// 为什么需要它（2026-10-17 实测由来）：开发期接口字段名曾出现 `pointRaw` vs `display` 的口径分歧——
// 后端若按一个名字实现、面板按另一个名字读取，**接口形状完全正常、页面也不报错**，只是"人类可读原词"
// 永远不显示（用户看到的是归一化原子词）。静态断言（"源码里含某字符串"）抓不到这种问题，
// 因为它只在**真渲染**时才会体现为"该出现的东西没出现"。本护栏用 jsdom 真执行面板脚本。
//
// 关键环境事实（不提供就会表现为"已挂载但零请求"，我踩过）：
//   · panel-readiness.js 是**经典脚本**（无 import/export），挂在 window 上
//   · 依赖全局 `API_BASE`（panel-core.js:11）与 `$`（panel-core.js:373）
//   · Tab 门控要求 section 带 `active`，且 `#readiness-native` 容器存在（panel-core 的 initRendererSwitches 建）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_SRC = readFileSync(path.join(ROOT, "desktop/renderer/panel-readiness.js"), "utf8");

/** 设计文档 §E2 定稿的契约形状 */
function contractShapes() {
  return {
    "/api/readiness/roles": {
      ok: true,
      roles: [{ id: "tr_1", company: "字节跳动", title: "前端开发", pointCount: 8, readiness: 42, coverage: 0.6 }],
      candidates: [{ id: "jb_1", company: "美团", title: "前端", score: 88 }],
    },
    "/api/readiness/readiness": {
      ok: true,
      readiness: {
        score: 42,
        formula: "…",
        coverage: 0.6,
        parts: {
          jdCoverage: { value: 0.5, numerator: 4, denominator: 8, label: "岗位要求考点掌握度", contribution: 30 },
          interviewDim: { value: null, numerator: null, denominator: null, label: "最近模拟面试五维均值", contribution: 0 },
          weakCleared: { value: 0.06, numerator: 2, denominator: 33, label: "薄弱点清理", contribution: 0.9 },
        },
        sample: { required: 8, masteredRequired: 4, weakRequired: 2, interviewDate: null, clearedWeak: 2, openWeak: 31 },
      },
      history: [],
    },
    "/api/readiness/gaps": {
      ok: true,
      gaps: [
        { point: "debounce", display: "手写防抖 debounce", need: 1, state: "weak", evidence: "challenge:ch_1:答错过", priority: 1.25, dictMiss: false },
        { point: "eventloop", display: "事件循环", need: 1, state: "mastered", evidence: "challenge:ch_2:已通过", priority: -0.5, dictMiss: false },
      ],
      summary: { total: 2, mastered: 1, weak: 1 },
    },
    "/api/readiness/today": {
      ok: true,
      items: [
        { point: "debounce", display: "手写防抖 debounce", reason: "岗位要求 + 你答错过", action: "重做该题", resource: { type: "challenge", id: "ch_1", label: "手写防抖" } },
        { point: "eventloop", display: "事件循环", reason: "岗位要求", action: "复习一遍", resource: null },
      ],
      generatedAt: 1792179999999,
    },
  };
}

/** 契约字段大量缺失的"最坏形状"——面板必须渲染占位符而不是 undefined/NaN */
function degradedShapes() {
  return {
    "/api/readiness/roles": { ok: true, roles: [{ id: "tr_1" }] },
    "/api/readiness/readiness": { ok: true, readiness: {} },
    "/api/readiness/gaps": { ok: true, gaps: [{}], summary: {} },
    "/api/readiness/today": { ok: true, items: [{}] },
  };
}

/** 真加载面板脚本并驱动一次加载，返回渲染结果与观测数据 */
async function renderWith(shapes) {
  const dom = new JSDOM(
    `<!doctype html><html><body>
       <button class="tab" data-tab="readiness"></button>
       <section id="tab-readiness" class="tab-panel active"><div id="readiness-native"></div></section>
     </body></html>`,
    { runScripts: "outside-only", pretendToBeVisual: true },
  );
  const w = dom.window;

  const calls = [];
  w.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    const key = Object.keys(shapes).find((k) => u.includes(k));
    const body = key ? shapes[key] : { ok: false, error: "未知测试路由" };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  // panel-core.js 提供的共享全局（缺了就会"已挂载但零请求"）
  w.API_BASE = "http://127.0.0.1:8899";
  w.$ = (id) => w.document.getElementById(id);
  w.switchTab = () => {};
  w.esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const errors = [];
  w.addEventListener("error", (e) => errors.push(String(e.message || e)));
  w.onerror = (m) => { errors.push(String(m)); };

  w.eval(PANEL_SRC);
  assert.equal(typeof w.loadReadiness, "function", "应暴露全局 loadReadiness（panel-core 接线依赖它）");
  assert.ok(w.panelReadiness, "应挂 window.panelReadiness");

  // 自动启动可能早于 fetch 桩生效 → 重置状态后由测试侧显式驱动一次
  const st = w.panelReadiness.state;
  st.loading = false; st.loaded = false; calls.length = 0;
  await w.loadReadiness();
  await new Promise((r) => setTimeout(r, 50));

  return { html: w.document.getElementById("tab-readiness").innerHTML, calls, errors };
}

test("面板渲染：完整契约下显示岗位/就绪度分数/缺口/今日清单", async () => {
  const { html, calls, errors } = await renderWith(contractShapes());
  assert.deepEqual(errors, [], "不应有未捕获错误");
  assert.equal(calls.length, 4, `应发出 4 个请求（roles/readiness/gaps/today），实得 ${calls.length}：${calls.join(", ")}`);
  assert.ok(html.includes("字节跳动"), "应显示目标岗位公司名");
  assert.ok(html.includes("42"), "应显示就绪度分数");
  assert.ok(html.includes("事件循环"), "缺口列表应含第二个考点");
  for (const dirty of ["undefined", "NaN", "[object Object]"]) {
    assert.ok(!html.includes(dirty), `DOM 不应出现脏字面量「${dirty}」`);
  }
});

test("面板渲染：人类可读原词 display 必须上屏（防 pointRaw/display 口径分歧）", async () => {
  const { html } = await renderWith(contractShapes());
  // 后端给的是 display=原词、point=归一化原子词。若面板读错字段名，这里只会出现原子词。
  assert.ok(
    html.includes("手写防抖 debounce"),
    "必须显示人类可读原词（display）——只出现归一化原子词说明前后端字段名口径分歧（曾把 pointRaw 与 display 写岔）",
  );
});

test("面板渲染：契约字段大量缺失时渲染占位符，不泄漏脏字面量、不抛错", async () => {
  const { html, errors } = await renderWith(degradedShapes());
  assert.deepEqual(errors, [], "最坏形状下也不应有未捕获错误");
  assert.ok(html.includes("暂无数据") || /—/.test(html), "缺数据时必须显示占位（暂无数据 / —）");
  for (const dirty of ["undefined", "NaN", "[object Object]"]) {
    assert.ok(!html.includes(dirty), `最坏形状下 DOM 不应出现脏字面量「${dirty}」`);
  }
});

test("面板缓存：切回本 Tab 不重复打后端（switchTab 每次切都会调 loadReadiness）", async () => {
  const { calls: first, errors } = await renderWith(contractShapes());
  assert.deepEqual(errors, [], "不应有未捕获错误");
  assert.equal(first.length, 4, "首次加载打 4 个接口");

  // 真机里 switchTab 每次切到本 Tab 都会调 loadReadiness()；靠 `loaded && !force` 守卫避免重复请求。
  // 这条锁的正是 ui-dev 自测抓到的问题（切一次打 4 个接口 → before=23/after=28）。
  // 注意：`_rdState.active` 只由 `mianshi:tabchange` 监听器读写（panel-readiness.js:802/815/816），
  // **不是** loadReadiness 的门禁——所以这里按真实机制验证"第二次调用不发请求"。
  const dom = new JSDOM(
    `<!doctype html><html><body>
       <button class="tab" data-tab="readiness"></button>
       <section id="tab-readiness" class="tab-panel active"><div id="readiness-native"></div></section>
     </body></html>`,
    { runScripts: "outside-only", pretendToBeVisual: true },
  );
  const w = dom.window;
  const calls = [];
  w.fetch = async (url) => {
    calls.push(String(url));
    const key = Object.keys(contractShapes()).find((k) => String(url).includes(k));
    const body = key ? contractShapes()[key] : { ok: false, error: "未知测试路由" };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  w.API_BASE = "http://127.0.0.1:8899";
  w.$ = (id) => w.document.getElementById(id);
  w.switchTab = () => {};
  w.esc = (s) => String(s ?? "");
  w.eval(PANEL_SRC);

  const st = w.panelReadiness.state;
  st.loading = false; st.loaded = false; calls.length = 0;
  await w.loadReadiness();
  await new Promise((r) => setTimeout(r, 50));
  const afterFirst = calls.length;
  assert.equal(afterFirst, 4, `首次加载打 4 个接口，实得 ${afterFirst}`);

  // 再切一次（switchTab 的行为等价于再调一次 loadReadiness）
  await w.loadReadiness();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, afterFirst, `切回本 Tab 不应重复请求（实得 ${calls.length}，首次 ${afterFirst}）——缓存守卫失效会让每次切 Tab 打 4 个接口`);

  // force 语义：显式刷新应当重新打后端
  await w.loadReadiness(true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls.length > afterFirst, "显式 force 刷新应重新请求");
});
