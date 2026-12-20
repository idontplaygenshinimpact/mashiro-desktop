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
        { point: "http", display: "HTTP 缓存", reason: "岗位要求，暂无证据", action: "先学一遍", resource: { type: "paragraph", id: "p_1", label: "HTTP 缓存详解" } },
        { point: "closure", display: "闭包", reason: "第 4 条（证明主视觉只取前 3）", action: "复习", resource: null },
      ],
      generatedAt: 1792179999999,
    },
    "/api/retest/due": {
      ok: true,
      tasks: [{ id: "rt_1", point: "eventloop", display: "事件循环", source: "interview", reason: "微任务顺序答漏", note_id: "", state: "due", due_day: "2026-12-02", round: 1, created_at: 1, updated_at: 1 }],
      questions: [{ taskId: "rt_1", question: "setTimeout 里的微任务和主线微任务谁先？", variant: 1, note: "" }],
    },
    "/api/retest/demo": { ok: true, demo: false, label: "真实模式" },
    "/api/review/due": {
      ok: true,
      due: [
        { id: "rc_1", topic: "事件循环", question: "宏任务和微任务的执行顺序？", answer: "同步→微任务→宏任务", history: [] },
        { id: "rc_2", topic: "防抖", question: "手写一个防抖函数", answer: "setTimeout + clearTimeout", history: [] },
      ],
      stats: { due: 2 },
    },
    "/api/candidates/list": {
      ok: true,
      candidates: [{
        id: "qc_1", roleId: "tr_1", point: "http", display: "HTTP 缓存",
        question: "强缓存和协商缓存的区别？", sourceType: "interview",
        sourceUrl: "https://www.nowcoder.com/discuss/1", sourceQuote: "问了强缓存协商缓存",
        reason: "相关面经命中缺口", criteria: ["max-age", "ETag"], status: "ready",
        aiWritten: false, adoptedChallengeId: "", createdAt: 1, updatedAt: 1,
      }],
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
       <div id="retest-overlay" class="sd-overlay hidden"><span id="retest-badge"></span><div id="retest-body"></div></div>
       <div id="rd-quiz-overlay" class="sd-overlay hidden">
         <div class="sd-modal"><div class="sd-modal-head"><span id="rd-quiz-progress"></span><button id="rd-quiz-close" class="sd-close"></button></div>
         <div id="rd-quiz-body"></div></div>
       </div>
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

  return { html: w.document.getElementById("tab-readiness").innerHTML, calls, errors, window: w };
}

test("面板渲染：完整契约下显示岗位/就绪度分数/缺口/今日清单", async () => {
  const { html, calls, errors } = await renderWith(contractShapes());
  assert.deepEqual(errors, [], "不应有未捕获错误");
  assert.equal(calls.length, 9, `首次加载应包含评分回流、专项练习推荐与候选题，实得 ${calls.length}：${calls.join(", ")}`);
  assert.ok(html.includes("字节跳动"), "应显示目标岗位公司名");
  assert.ok(html.includes("42"), "应显示就绪度分数");
  assert.ok(html.includes("事件循环"), "缺口列表应含第二个考点");
  assert.ok(html.includes("强缓存和协商缓存"), "候选题应上屏");
  assert.ok(html.includes("纳入练习"), "有判据的候选题应可纳入练习");
  for (const dirty of ["undefined", "NaN", "[object Object]"]) {
    assert.ok(!html.includes(dirty), `DOM 不应出现脏字面量「${dirty}」`);
  }
});

test("无目标岗位仍展示下一题并打开对应 ACM 题", async () => {
  const { window, errors, calls } = await renderWith({
    "/api/readiness/roles": { ok: true, roles: [], candidates: [] },
    "/api/practice/next": { ok: true, practice: { challengeId: "next-acm", mode: "acm", title: "数组求和", minutes: 10, reason: "上次未通过" } },
    "/api/review/due": { ok: true, due: [] },
    "/api/retest/due": { ok: true, tasks: [], questions: [] },
  });
  try {
    assert.deepEqual(errors, []);
    assert.ok(calls.some((u) => u.includes("/api/retest/due")), "没设目标岗位时也要拉到期复测（复测是全局任务）");
    const openings = [];
    window.gotoChallenge = async (...args) => { openings.push(args); };
    const btn = window.document.querySelector('[data-rd-start="practice"]');
    assert.ok(btn);
    btn.click();
    assert.deepEqual(openings, [["next-acm", "acm"]]);
  } finally {
    window.close();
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
  assert.equal(first.length, 9, "首次加载另取评分回流、专项练习推荐与候选题");

  // 真机里 switchTab 每次切到本 Tab 都会调 loadReadiness()；靠 `loaded && !force` 守卫避免重复请求。
  // 这条锁的正是 ui-dev 自测抓到的问题（切一次打整个接口组 → before=23/after=28）。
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
  assert.equal(afterFirst, 9, `首次加载实得 ${afterFirst}`);

  // 再切一次（switchTab 的行为等价于再调一次 loadReadiness）
  await w.loadReadiness();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, afterFirst, `切回本 Tab 不应重复请求（实得 ${calls.length}，首次 ${afterFirst}）——缓存守卫失效会让每次切 Tab 重打整组接口`);

  // force 语义：显式刷新应当重新打后端
  await w.loadReadiness(true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls.length > afterFirst, "显式 force 刷新应重新请求");
});

// ============================================================
// 服务型 P0 护栏：首页「今天这 3 件事」+ 到期抽查弹窗
// 背景（docs/功能审计-真实使用数据.md）：管理型功能 2-3 个月未使用，因为都要求"进入功能再自己找"。
// 这里锁住"打开即 3 件事 + 一键开始"与"不切 Tab 就能抽查"两个服务型改造，防止回退成管理型。
// ============================================================

test("P0-1 首页主视觉：只显示前 3 件 + 到期复习行，不把长清单铺满首屏", async () => {
  const { window } = await renderWith(contractShapes());
  const hero = window.document.getElementById("rd-hero");
  assert.ok(hero, "首屏应有 #rd-hero 主视觉容器");
  const text = hero.textContent || "";
  assert.ok(text.includes("复习 2 张到期卡"), "到期复习应出现在主视觉（遗忘有明确时间压力）");
  assert.ok(text.includes("手写防抖 debounce"), "第 1 件事应上屏");
  assert.ok(text.includes("HTTP 缓存"), "第 3 件事应上屏");
  assert.ok(!text.includes("闭包"), "第 4 条不得进入主视觉（只取前 3，避免又变成清单）");
  assert.ok(hero.querySelectorAll("[data-rd-start]").length >= 3, "每行都要有可点的「开始」");
});

test("P0-1 一键开始：点「开始」直接深链到题目（不必先进专项练习自己找）", async () => {
  const { window } = await renderWith(contractShapes());
  let got = null;
  window.gotoChallenge = (id, mode) => { got = { id, mode: mode ?? null }; };
  const btn = window.document.querySelector('#rd-hero [data-rd-start="0"]');
  assert.ok(btn, "第 1 件事应有「开始」按钮");
  btn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, { id: "ch_1", mode: null }, "应深链到该题（id 来自 resource）");
});

test("P0-2 到期抽查：弹窗内看题→看答案→自评提交→自动翻下一张（不切 Tab）", async () => {
  const { window } = await renderWith(contractShapes());
  const submitted = [];
  window.kanban = { reviewSubmit: async (id, rating) => { submitted.push([id, rating]); return { ok: true }; } };
  const ov = window.document.getElementById("rd-quiz-overlay");
  const body = window.document.getElementById("rd-quiz-body");

  window.document.querySelector('[data-rd-start="review"]').click();
  assert.ok(!ov.classList.contains("hidden"), "点「现在抽查」应直接弹窗（服务型：不用进复习 Tab）");
  assert.ok(body.textContent.includes("宏任务"), "应显示第一张卡的问题");

  window.document.getElementById("rd-quiz-reveal").click();
  assert.ok(body.textContent.includes("同步→微任务"), "看答案后应显示答案");
  assert.ok(!body.textContent.includes("同步→微任务") || window.document.querySelectorAll("[data-rd-grade]").length === 3, "应出现三档自评");

  window.document.querySelector('[data-rd-grade="3"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(submitted[0], ["rc_1", 3], "自评应提交给 reviewSubmit（FSRS 排期）");
  assert.ok(body.textContent.includes("手写一个防抖"), "应自动翻到第二张");
});

test("Spring 迭代：首页最高优先级推「到期复测」，且是换问法版本", async () => {
  const { window } = await renderWith(contractShapes());
  const hero = window.document.getElementById("rd-hero");
  const text = hero.textContent || "";
  assert.ok(text.includes("复测：事件循环"), "到期复测应排在 hero 第一条");
  assert.ok(text.includes("换个问法闭卷答"), "要明确这是闭卷验证，不是普通复习");
  const btn = window.document.querySelector('[data-rd-start^="retest:"]');
  assert.ok(btn, "应有直达复测的「开始复测」按钮");
});

test("Spring 迭代：点「开始复测」→ 闭卷弹窗（提交前不显示评分要点/参考答案）", async () => {
  const { window } = await renderWith(contractShapes());
  const btn = window.document.querySelector('[data-rd-start^="retest:"]');
  btn.click();
  await new Promise((r) => setTimeout(r, 40));
  const ov = window.document.getElementById("retest-overlay");
  assert.ok(!ov.classList.contains("hidden"), "应打开复测弹窗");
  const body = window.document.getElementById("retest-body");
  assert.ok(body.textContent.includes("setTimeout 里的微任务"), "应显示换问法题目");
  assert.ok(body.textContent.includes("提交前不会显示评分依据"), "必须明确闭卷规则");
  assert.ok(window.document.getElementById("retest-answer"), "应有作答文本框");
  assert.ok(!body.textContent.includes("微任务队列全部清空"), "提交前绝不能露出评分要点");
});

test("刷新按钮：窗口不重载也要重新回流并重拉推荐", async () => {
  // 真实问题：窗口一直开着，手机补传后点「刷新」推荐没变——
  // rdSyncReflow 有"每次页面生命周期只消费一次"的守卫，刷新只重渲染缓存。
  const { window, calls } = await renderWith({ ...contractShapes(), "/api/sync/reflow": { ok: true } });
  try {
    const count = (needle) => calls.filter((u) => u.includes(needle)).length;
    assert.equal(count("/api/sync/reflow"), 1, "首屏消费一次");
    const practiceBefore = count("/api/practice/next");

    window.document.getElementById("rd-refresh").click();
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(count("/api/sync/reflow"), 2, "点刷新必须再次回流（不能只重载页面/只读缓存）");
    assert.equal(count("/api/practice/next"), practiceBefore + 1, "刷新后推荐要重新拉取");
  } finally {
    window.close();
  }
});

test("工单「按岗位备考」：⏱ 15 分钟按钮带 minutes=15 重拉清单；未测/最近练习/JD 原句可见", async () => {
  const shapes = contractShapes();
  // 给 today 加上新字段：quote / recentPractice / minutes（一份未测、一份有证据）
  shapes["/api/readiness/today"] = {
    ok: true,
    items: [
      { point: "http", display: "HTTP 缓存", state: "unknown", reason: "岗位要求，暂无证据", action: "摸底", minutes: 20,
        quote: "熟悉 HTTP 缓存机制", recentPractice: null, resource: { type: "challenge", id: "ch_9", label: "强缓存协商缓存" } },
      { point: "debounce", display: "手写防抖 debounce", state: "weak", reason: "岗位要求 + 你答错过", action: "重做该题", minutes: 20,
        quote: "掌握防抖节流", recentPractice: "2 天前做题「防抖」，未通过", resource: { type: "challenge", id: "ch_1", label: "手写防抖" } },
    ],
    generatedAt: 1792179999999,
  };
  const { window, calls, errors } = await renderWith(shapes);
  try {
    assert.deepEqual(errors, [], "不应有未捕获错误");
    const html = window.document.getElementById("rd-today").innerHTML;
    assert.match(html, /JD 原句：「熟悉 HTTP 缓存机制」/, "JD 原句要可见（能对回出处）");
    assert.match(html, /最近练习：2 天前做题「防抖」，未通过/, "最近练习证据要可见");
    assert.match(html, /未测——还没有这道考点的练习记录/, "没练过的考点要显示未测");
    assert.match(html, /未测</, "未测 badge 要出现");
    assert.match(html, /约 20 分钟/, "估算用时可见");
    // 摸底文案依赖 rdTabExists("practice")——本 harness 只挂了 readiness 区块，Tab 不存在时回退资源名（契约允许）
    assert.match(html, /强缓存协商缓存/, "未测考点的资源按钮仍渲染（有题库题可摸底）");

    const before = calls.filter((u) => u.includes("/api/readiness/today")).length;
    window.document.getElementById("rd-quick").click();
    await new Promise((r) => setTimeout(r, 120));
    const todayCalls = calls.filter((u) => u.includes("/api/readiness/today"));
    assert.equal(todayCalls.length, before + 1, "点 ⏱ 应再拉一次清单");
    assert.ok(todayCalls.at(-1).includes("minutes=15"), `请求必须带 minutes=15，实得 ${todayCalls.at(-1)}`);
    // mock 契约里没有 quickPick → 面板不能崩，也不能渲染脏字面量
    assert.deepEqual(errors, [], "点 ⏱ 后仍不应有未捕获错误");
    const afterHtml = window.document.getElementById("rd-today").innerHTML;
    for (const dirty of ["undefined", "NaN", "[object Object]"]) {
      assert.ok(!afterHtml.includes(dirty), `快速选择后 DOM 不应出现脏字面量「${dirty}」`);
    }
  } finally {
    window.close();
  }
});

test("候选题区块：「从岗位缺口生成候选题」按钮可见且可触发批量生成", async () => {
  const { window } = await renderWith(contractShapes());
  try {
    const btn = window.document.querySelector("[data-rd-gen-candidates]");
    assert.ok(btn, "有目标岗位时应显示生成候选题按钮");
    assert.equal(btn.dataset.rdGenCandidates, "tr_1", "按钮携带岗位 ID");
    const seen = [];
    window.fetch = async (url, opts = {}) => {
      seen.push({ url: String(url), method: opts.method || "GET", body: opts.body });
      if (String(url).includes("/api/candidates/generate-from-gaps")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, created: 1, reused: 0, candidates: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: false, error: "stub" }) };
    };
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const call = seen.find((x) => x.url.includes("/api/candidates/generate-from-gaps"));
    assert.ok(call, "点击应 POST /api/candidates/generate-from-gaps");
    assert.equal(call.method, "POST");
    assert.equal(JSON.parse(call.body).roleId, "tr_1", "请求体带岗位 ID");
  } finally {
    window.close();
  }
});
