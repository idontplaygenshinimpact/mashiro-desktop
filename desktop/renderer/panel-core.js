// 真白面板 · 核心（纵向拆分：desktop/renderer/panel.js → 5 个文件，普通 script 按序加载共享全局作用域）
/* exported pickMicDevice, safeUrl */
// 加载顺序：panel-core.js → panel-study.js → panel-chat.js → panel-jobs.js → panel-rest.js
// 真白面板逻辑：模拟面试 / 学习清单 / 对话 / 爬取产出
// 通过 preload 的 window.kanban 访问主进程 IPC（与桌宠共享）

// ============ API 基址单一来源（Phase 2 §3.5：收编 117 处硬编码 8899 直连） ============
// 与 desktop/renderer/api-client.mjs 的 BASE_URL 保持一致（同值双入口：普通 script 用常量，模块化代码用 client）
// 架构 P1-4：动态解析实际端口（widget 端口回退 EADDRINUSE 后同步——主进程读 widget-port.json），
// 启动即预取，解析前兜底 8899；所有 panel-*.js 共享本全局。
let API_BASE = "http://127.0.0.1:8899";
(async () => {
  try {
    const r = await window.kanban?.getApiBase?.();
    if (r && typeof r.base === "string" && r.base) API_BASE = r.base;
  } catch { /* 保持兜底 */ }
})();

// ============ 全局错误捕获（任何未捕获 JS 错误 → 主进程日志 + 面板可见，便于定位） ============
window.addEventListener("error", (e) => {
  const msg = `[panel-error] ${String(e.message || e.error || "未知错误").slice(0, 200)} @ ${String(e.filename || "").split("/").pop()}:${e.lineno || ""}`;
  console.error(msg);
  try { window.kanban?.notify?.("⚠️ 面板错误", msg.replace("[panel-error] ", "").slice(0, 80)); } catch { /* ignore */ }
});
window.addEventListener("unhandledrejection", (e) => {
  const stack = (e.reason?.stack || "").split("\n").slice(0, 4).join(" | ");
  const msg = `[panel-error] unhandledrejection: ${String(e.reason?.message || e.reason || "未知").slice(0, 200)} ${stack.slice(0, 300)}`;
  console.error(msg);
  try { window.kanban?.notify?.("⚠️ 面板错误", String(e.reason?.message || e.reason || "未知").slice(0, 80)); } catch { /* ignore */ }
});

// ============ Tab 切换 ============
function switchTab(name) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
  const btn = document.querySelector(`.tab[data-tab="${name}"]`);
  if (btn) btn.classList.add("active");
  const panel = document.getElementById("tab-" + name);
  if (panel) panel.classList.add("active");
  // 产品重定位：切换 Tab 时同步一级域高亮与二级可见性（settings 等无 data-domain 的入口跳过）
  if (btn?.dataset?.domain) applyDomain(btn.dataset.domain);
  // 广播 tab 切换（M9：panel-rest 轮询按 Tab 门控——非当前 Tab 的轮询暂停）
  window.dispatchEvent(new CustomEvent("mianshi:tabchange", { detail: { tab: name } }));
  if (name === "interview") { loadIvWeakChips(); loadIvResumeAuto(); loadIvResume(); loadIvHistory(); }
  if (name === "study") { loadStudyPlan(); loadFocus(); }
  if (name === "crawl") { loadCrawlData(); loadRss(); }
  if (name === "review") loadReview();
  if (name === "kb") { loadKbStats(); loadDocs(); loadDocsProject(); }
  if (name === "dashboard") loadDashboard();
  // 就绪度（目标岗位 → 考点缺口 → 今日行动）：切换时拉一次。
  // typeof 守卫：panel-readiness.js 若加载失败（或旧版本 html 未引脚本），这里不能抛错拖垮整个 switchTab
  // （其它面板的加载也会一并失败——历史上"新增 Tab 漏登记"就是这类静默失效）。
  if (name === "readiness" && typeof loadReadiness === "function") loadReadiness();
  if (name === "jobs") { loadSchedule(); startJobsSchedTimer(); }
  else stopJobsSchedTimer();
  // 专项练习（2026-09-16 从「校招」Tab 独立）：题库列表与牛客 TOP101 都按 Tab 门控加载
  // 同时**预取判题编辑器产物**（494KB）：切到本 Tab 就开始下，点「✊ 做题」时通常已就绪（不阻塞点击）
  if (name === "practice") {
    loadChallenges();
    if (typeof loadOj === "function") loadOj();
    if (typeof loadPracticeEditor === "function") loadPracticeEditor();
  }
  if (name === "settings") { loadSettings(); loadProfileStatus(); }
  $("settings-gear")?.classList.toggle("active", name === "settings");
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// ---------- 一级导航（功能域）：产品重定位 ----------
// 原 10 个平级 Tab 让"从哪开始"不可见；域层按用户旅程组织，每个域第一个是该域主入口。
// 关键：只加导航层，**不改 tab id / section id / switchTab 语义**——三态渲染与既有测试零影响。
const DOMAIN_TABS = {
  goal: ["readiness", "jobs"],        // 我还差什么
  today: ["study", "practice"],       // 今天做什么
  combat: ["interview", "review"],    // 练得怎么样
  assistant: ["chat", "crawl", "kb"], // 随时问
  data: ["dashboard"],                // 成长轨迹
};

/** 切换域：只改导航可见性（不递归调 switchTab，避免死循环） */
function applyDomain(domain) {
  if (!DOMAIN_TABS[domain]) return;
  document.querySelectorAll(".domain").forEach((b) => {
    const on = b.dataset.domain === domain;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  document.querySelectorAll("#tab-nav .tab").forEach((b) => {
    const inDomain = b.dataset.domain === domain;
    b.hidden = !inDomain;
    b.setAttribute("aria-hidden", String(!inDomain));
  });
  document.body.dataset.domain = domain;
}

/** 点击一级域 → 进入该域主入口 Tab（switchTab 内部会再同步 applyDomain） */
function switchDomain(domain) {
  const first = (DOMAIN_TABS[domain] || [])[0];
  if (first) switchTab(first);
  else applyDomain(domain);
}
window.switchDomain = switchDomain; // 内联入口/测试可直接调用

document.querySelectorAll(".domain").forEach((btn) => {
  btn.addEventListener("click", () => switchDomain(btn.dataset.domain));
});

// ---------- 渲染层同窗切换（方案 D：互斥容器，不叠加；挂载/卸载对称防事件泄漏） ----------
const rendererState = { interview: "native", review: "native", study: "native", chat: "native", crawl: "native", jobs: "native", practice: "native", readiness: "native", dashboard: "native", kb: "native" };
// 挂载引用按 Tab 分槽（前端三态并行展示工单任务 2）：多 Tab 各自挂框架版时互不覆盖——
// 单一引用会让"先挂 interview 再挂 dashboard"丢掉前者的 root（切回原生只卸载最后一个 → 泄漏）
const reactRoots = new Map(); // tab → React root
const vueApps = new Map();    // tab → Vue app

// 前端三态并行展示工单任务 2：哪些 Tab 已有框架版（S1→S4 逐 Tab 登记——未登记的模式提示"开发中"）
// 登记即由 initRendererSwitches 建容器；不登记则切过去只提示，不会留下空容器骗过后续判断
const FRAMEWORK_TABS = {
  react: ["interview", "dashboard", "kb", "study", "crawl", "jobs", "practice", "chat", "review"], // S1→S4 + 复习卡补全 + 专项练习（三态矩阵 9×2 满格）
  vue: ["review", "dashboard", "kb", "study", "crawl", "jobs", "practice", "chat", "interview"], // 任务 3 + 专项练习（9/9）
};
function hasFrameworkTab(tab, mode) {
  return (FRAMEWORK_TABS[mode] || []).includes(tab);
}

// 按需加载框架 bundle（M9：首屏不加载——切到对应面板才 import；动态 import 是 module 脚本，同源 CSP OK）
async function ensureBundle(kind) {
  if (kind === "react") {
    if (window.__mountReactPanel) return true;
    try { await import("./panel-react/dist/assets/react-panel.js"); return !!window.__mountReactPanel; }
    catch (e) { console.warn("[panel] React bundle 加载失败:", e); return false; }
  }
  if (kind === "vue") {
    if (window.__mountVueReview) return true;
    try { await import("./panel-vue-review/dist/assets/vue-review.js"); return !!window.__mountVueReview; }
    catch (e) { console.warn("[panel] Vue bundle 加载失败:", e); return false; }
  }
  return false;
}

async function switchRenderer(tab, mode) {
  const native = document.getElementById(`${tab}-native`);
  if (!native) return;
  // 该 Tab 的框架版未登记（S1→S4 推进中）→ 提示开发中，不留下空容器骗过后续判断
  if (mode !== "native" && !hasFrameworkTab(tab, mode)) {
    window.kanban?.notify?.("🎨 渲染层", `「${TAB_LABELS[tab] || tab}」的 ${mode === "react" ? "React" : "Vue"} 版开发中（按 S1→S4 推进）`);
    return;
  }
  const box = document.getElementById(`${tab}-${mode}`);
  if (!box) { window.kanban?.notify?.("🎨 渲染层", `${TAB_LABELS[tab] || tab} 的容器缺失，请刷新面板重试`); return; }
  // 闭环清查修复：框架版之间直接互切（react ⇄ vue）时，必须把**另一个框架**也隐藏并卸载——
  // 原实现只 hide 了原生容器，导致两套框架同时可见/同时持有 DOM（重叠渲染 + 事件重复绑定）；
  // 另外容器若被外部清空（或上次卸载失败留下空壳），要强制重挂，否则会停在"容器可见但空白"的假成功态。
  const otherMode = mode === "react" ? "vue" : mode === "vue" ? "react" : null;
  if (otherMode) {
    const otherBox = document.getElementById(`${tab}-${otherMode}`);
    if (otherBox) otherBox.style.display = "none";
    if (otherMode === "react") {
      const rr = reactRoots.get(tab);
      if (rr) {
        try { rr.unmount(); } catch (e) { console.warn("[panel] React 卸载失败（改走强制重挂载）", e); }
        reactRoots.delete(tab);
      }
    } else {
      const va = vueApps.get(tab);
      if (va) {
        try { va.unmount(); } catch (e) { console.warn("[panel] Vue 卸载失败（改走强制重挂载）", e); }
        vueApps.delete(tab);
      }
    }
  }
  if (mode === "react") {
    const ready = await ensureBundle("react");
    if (!ready) { window.kanban?.notify?.("🎨 渲染层", "React 版加载失败，请刷新面板重试"); return; }
    native.style.display = "none";
    box.style.display = "";
    if (!reactRoots.has(tab)) {
      try { reactRoots.set(tab, window.__mountReactPanel(tab, box)); }
      catch (e) { window.kanban?.notify?.("🎨 渲染层", "React 版挂载失败: " + (e?.message || e)); }
    }
  } else if (mode === "vue") {
    const ready = await ensureBundle("vue");
    if (!ready) { window.kanban?.notify?.("🎨 渲染层", "Vue 版加载失败，请刷新面板重试"); return; }
    native.style.display = "none";
    box.style.display = "";
    if (!vueApps.has(tab)) {
      try { vueApps.set(tab, window.__mountVueReview(tab, box)); }
      catch (e) { window.kanban?.notify?.("🎨 渲染层", "Vue 版挂载失败: " + (e?.message || e)); }
    }
  } else {
    const react = document.getElementById(`${tab}-react`);
    const vue = document.getElementById(`${tab}-vue`);
    if (react) react.style.display = "none";
    if (vue) vue.style.display = "none";
    native.style.display = "";
    const rr = reactRoots.get(tab);
    if (rr) {
      try { rr.unmount(); } catch (e) { console.warn("[panel] React 卸载失败（渲染异常不阻塞切换）", e); }
      reactRoots.delete(tab); // 无论卸载成败都清引用（防"切不回来"：引用残留 → 再切 React 不重新挂载）
    }
    const va = vueApps.get(tab);
    if (va) {
      try { va.unmount(); } catch (e) { console.warn("[panel] Vue 卸载失败（渲染异常不阻塞切换）", e); }
      vueApps.delete(tab); // 无论卸载成败都清引用（防"切不回来"）
    }
  }
  // 任务1 实现项 4：切换时状态处理——原生面板流式进行中切走：DOM 只隐藏不销毁（内容/滚动位置保留），
  // 后台任务本来也不依赖渲染层，这里只需明确告知"切换不中断"，避免用户误以为切走=取消
  if (mode !== "native" && window.panelState?.studyDetailState?.streaming) {
    window.kanban?.notify?.("🎨 渲染层", "讲解仍在后台生成：切回「原生」可见完整内容（切换不中断任务）");
  }
  rendererState[tab] = mode;
  saveRendererPref(tab, mode);
  // 按钮高亮同步 + aria-pressed（可访问性：读屏能听出当前生效的渲染层）
  document.querySelectorAll(`#tab-${tab} .renderer-switch-btn`).forEach((b) => {
    const on = b.dataset.mode === mode;
    b.classList.toggle("active", on);
    if (b.dataset.mode) b.setAttribute("aria-pressed", String(on));
  });
}

// 前端三态并行展示工单任务 1：偏好持久化（localStorage——刷新/重启保持）
// 工单原文写 settings.renderer_pref（后端设置表），这里改落 localStorage 的理由：渲染层偏好是"本客户端显示哪套 UI"，
// 归属前端；且 preload 没有通用 settingsGet/Set 桥（只有 ragConfig 这类专用通道），为一条 UI 偏好新增 IPC 通道不划算。
// Electron 的 localStorage 落在 userData 内，刷新/重启同样保持；后端 settings 表继续只放业务配置（薄弱点计数/追问缓存）。
const RENDERER_PREF_KEY = "renderer_pref";
/** 读偏好（损坏/非对象 → 空表：脏数据不阻塞切换，下次保存自动重建） */
function readRendererPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(RENDERER_PREF_KEY) || "{}");
    return prefs && typeof prefs === "object" ? prefs : {};
  } catch { return {}; }
}
function saveRendererPref(tab, mode) {
  try {
    const prefs = readRendererPrefs();
    prefs[tab] = mode;
    localStorage.setItem(RENDERER_PREF_KEY, JSON.stringify(prefs));
  } catch { /* localStorage 不可用（隐私模式/配额满）忽略——渲染层偏好非关键路径 */ }
}
/** 启动时恢复各 Tab 渲染层偏好（刷新/重启保持） */
function restoreRendererPrefs() {
  for (const [tab, mode] of Object.entries(readRendererPrefs())) {
    if (mode === "native") continue;
    if (hasFrameworkTab(tab, mode)) switchRenderer(tab, mode);
  }
}

// 前端三态并行展示工单任务 1：全 Tab 三态切换按钮（interview/review 手写条只含已实现的框架版——这里补齐到统一三态）
// ⚠️ 本表**必须覆盖 FRAMEWORK_TABS 里的每个 Tab**：initRendererSwitches 只对本表的 Tab 建
// `#<tab>-native/-react/-vue` 容器，而 switchRenderer 开头就要求 `#<tab>-native` 存在否则**静默 return** ——
// 漏登记一个 Tab 就等于"那一列三态切换失效"。2026-09-16 真浏览器渲染检查实测踩到：
// 新增「专项练习」时漏了这里，切换条点了没反应，而 jsdom 测试全绿（它们直接挂组件、不走 switchRenderer）。
// 护栏：tests/panel-renderer-switch.test.mjs 断言"FRAMEWORK_TABS ⊆ TAB_LABELS 且每个 Tab 有 section"。
const TAB_LABELS = { interview: "面试", review: "复习", study: "清单", chat: "对话", crawl: "爬取", jobs: "校招", practice: "专项练习", readiness: "就绪度", dashboard: "驾驶舱", kb: "知识库" };
const RENDERER_MODES = [["native", "🎨 原生"], ["react", "⚛️ React 版"], ["vue", "🟢 Vue 版"]];
function initRendererSwitches() {
  for (const [tab, label] of Object.entries(TAB_LABELS)) {
    const panel = document.getElementById(`tab-${tab}`);
    if (!panel) continue;
    let bar = panel.querySelector(".renderer-switch-bar");
    if (!bar) {
      // 无手写切换条的 Tab：包 native 容器（切换时只隐藏不销毁）+ 新建切换条
      const native = document.createElement("div");
      native.id = `${tab}-native`;
      while (panel.firstChild) native.appendChild(panel.firstChild);
      bar = document.createElement("div");
      bar.className = "renderer-switch-bar";
      bar.innerHTML = `<span class="renderer-switch-label">渲染层：</span>`;
      panel.appendChild(bar);
      panel.appendChild(native);
    }
    bar.setAttribute("aria-label", `${label} 渲染层切换`);
    // 补齐缺失的模式按钮（如面试缺 Vue、复习缺 React）——点进去由 switchRenderer 提示"开发中"
    // 注意：手写按钮的点击绑定已在下方各自注册，这里只给新建按钮绑（避免重复监听）
    for (const [mode, text] of RENDERER_MODES) {
      if (bar.querySelector(`.renderer-switch-btn[data-mode="${mode}"]`)) continue;
      const b = document.createElement("button");
      b.className = "renderer-switch-btn";
      b.type = "button";
      b.dataset.mode = mode;
      b.textContent = text;
      b.setAttribute("aria-pressed", "false"); // 初始态（switchRenderer 成功切换后按当前模式改写）
      b.addEventListener("click", () => switchRenderer(tab, b.dataset.mode));
      bar.appendChild(b);
    }
    // 初始高亮：无偏好时为原生（restoreRendererPrefs 恢复成功后会改写）
    const cur = rendererState[tab] || "native";
    bar.querySelectorAll(".renderer-switch-btn").forEach((b) => {
      const on = b.dataset.mode === cur;
      b.classList.toggle("active", on);
      if (b.dataset.mode) b.setAttribute("aria-pressed", String(on));
    });
    // 框架版容器（任务 2）：按登记创建——必须在 native 包裹之外（否则切原生隐藏 native 时把框架版一起藏了）
    // interview/react 与 review/vue 的容器是 panel.html 手写的，这里只补缺失
    for (const mode of ["react", "vue"]) {
      if (!hasFrameworkTab(tab, mode)) continue;
      if (document.getElementById(`${tab}-${mode}`)) continue;
      const box = document.createElement("div");
      box.id = `${tab}-${mode}`;
      box.className = "renderer-framework";
      box.style.display = "none";
      panel.appendChild(box);
    }
  }
}

// 前端三态并行展示工单任务 4：三态对比卡（切换入口旁）
// 数据来源：renderer-sizes.js（scripts/gen-renderer-sizes.mjs 对 dist 产物 + 原生 panel-*.js 实测，含 gzip）——
// 卡片只展示实测数字，不写死；测试 tests/renderer-sizes.test.mjs 校验它与磁盘实测一致。
const COMPARE_PARADIGMS = [
  ["渲染方式", "命令式 DOM（document/innerHTML 直接改）", "虚拟 DOM（组件树 diff，jsx → React 元素）", "响应式模板（编译期生成 render，依赖追踪）"],
  ["状态管理", "模块单例 + 事件广播（panelState/emitPanelEvent）", "useReducer 状态机 + useState + useMemo 派生", "ref 响应式 + computed 派生 + watch 侦听"],
  ["框架特色", "无依赖零构建（script 直引，改完即生效）", "useDeferredValue 延后渲染 / useMemo 缓存 / 对称卸载", "Transition 动画 / watch 链 / v-model"],
  ["体积（dist 实测）", "见上表", "含 React 运行时", "含 Vue 运行时"],
];
function compareKb(n) { return (n / 1024).toFixed(1) + "KB"; }
function rendererCompareHtml() {
  const S = window.__RENDERER_SIZES;
  if (!S) return `<div style="font-size:11px;color:#6a6790;">📊 对比数据缺失——请先跑 <code>node scripts/gen-renderer-sizes.mjs</code></div>`;
  const sizeCell = (m) => (m ? `<b>${compareKb(m.bytes)}</b><span style="color:#6a6790;">（gzip ${compareKb(m.gzip)}）</span>` : '<span style="color:#a06a2a;">未构建</span>');
  const rows = COMPARE_PARADIGMS.map(([k, a, b, c]) => `
    <tr>
      <td style="padding:4px 8px;color:#6a6790;white-space:nowrap;">${k}</td>
      <td style="padding:4px 8px;">🎨 ${a}</td>
      <td style="padding:4px 8px;">⚛️ ${b}</td>
      <td style="padding:4px 8px;">🟢 ${c}</td>
    </tr>`).join("");
  return `
    <div style="font-size:11px;font-weight:700;margin-bottom:6px;">📊 三态对比（实测于 ${S.measuredAt}）</div>
    <table style="border-collapse:collapse;font-size:11px;color:#3a3658;background:rgba(255,255,255,.7);border-radius:8px;overflow:hidden;">
      <tr style="background:rgba(109,79,216,.08);">
        <th style="padding:4px 8px;text-align:left;"></th>
        <th style="padding:4px 8px;text-align:left;">🎨 原生</th>
        <th style="padding:4px 8px;text-align:left;">⚛️ React 版</th>
        <th style="padding:4px 8px;text-align:left;">🟢 Vue 版</th>
      </tr>
      <tr>
        <td style="padding:4px 8px;color:#6a6790;white-space:nowrap;">包体积</td>
        <td style="padding:4px 8px;">${sizeCell(S.native)}<span style="color:#6a6790;"> · ${S.native?.files ?? 0} 个 script 直引</span></td>
        <td style="padding:4px 8px;">${sizeCell(S.react)}</td>
        <td style="padding:4px 8px;">${sizeCell(S.vue)}</td>
      </tr>
      ${rows}
    </table>
    <div style="font-size:10px;color:#6a6790;margin-top:6px;">口径：${S.unit} · 同一 preload IPC 桥 + 同一业务层（lib/）——三态只换渲染层</div>`;
}
function initRendererCompare() {
  document.querySelectorAll(".renderer-switch-bar").forEach((bar) => {
    if (bar.querySelector(".renderer-compare-btn")) return;
    const btn = document.createElement("button");
    // 独立类：不复用 .renderer-switch-btn——否则会混进"三态按钮"枚举，且切换模式时的高亮同步
    // （按 data-mode 匹配）会把打开着的对比按钮取消高亮
    btn.className = "renderer-compare-btn";
    btn.type = "button";
    btn.textContent = "📊 三态对比";
    btn.setAttribute("aria-expanded", "false");
    const cardEl = document.createElement("div");
    cardEl.className = "renderer-compare-card";
    cardEl.id = `renderer-compare-${bar.closest(".tab-panel")?.id || "panel"}`;
    cardEl.setAttribute("role", "region");                                  // 可访问性：读屏可定位这块对比信息
    cardEl.setAttribute("aria-label", "三态实现对比（包体积/渲染方式/状态管理/框架特色）");
    btn.setAttribute("aria-controls", cardEl.id);
    btn.title = "查看原生/React/Vue 三态对比（体积实测 + 范式差异）";
    cardEl.style.cssText = "display:none;margin:6px 0 8px;padding:8px 10px;border:1px solid rgba(109,79,216,.14);border-radius:10px;background:rgba(242,239,251,.5);";
    cardEl.innerHTML = rendererCompareHtml();
    btn.addEventListener("click", () => {
      const open = cardEl.style.display !== "none";
      cardEl.style.display = open ? "none" : "";
      btn.setAttribute("aria-expanded", String(!open));
      btn.classList.toggle("active", !open);
    });
    bar.appendChild(btn);
    bar.insertAdjacentElement("afterend", cardEl);
  });
}

// 切换按钮绑定（面试 Tab：原生/React；复习 Tab：原生/Vue）
document.getElementById("iv-renderer-switch")?.addEventListener("click", () => switchRenderer("interview", "native"));
document.getElementById("iv-renderer-react")?.addEventListener("click", () => switchRenderer("interview", "react"));
document.getElementById("rv-renderer-switch")?.addEventListener("click", () => switchRenderer("review", "native"));
document.getElementById("rv-renderer-vue")?.addEventListener("click", () => switchRenderer("review", "vue"));

// 渲染层切换下拉（方案 B 入口，D 合入后语义调整为同窗切换）——选 React → 面试 Tab 切 React；选 Vue → 复习 Tab 切 Vue
const rendererSwitch = document.getElementById("renderer-switch");
if (rendererSwitch) {
  rendererSwitch.addEventListener("change", () => {
    const v = rendererSwitch.value;
    if (v === "react") { switchRenderer("interview", "react"); switchTab("interview"); }
    else if (v === "vue") { switchRenderer("review", "vue"); switchTab("review"); }
    rendererSwitch.value = "native"; // 切回原生（下拉是"跳转+切换"入口，不持久化）
  });
}

// 主进程菜单「✍️ 手写/算法题库」→ 切到专项练习 Tab 并滚动到题库区块
// （2026-09-16：题库区块已从「校招」Tab 独立成 tab-practice，菜单入口同步改）
window.kanban?.onPanelGotoChallenges?.(() => {
  switchTab("practice");
  setTimeout(() => {
    const el = document.getElementById("challenge-status");
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.closest(".jobs-setup")?.scrollIntoView({ behavior: "smooth", block: "start" });
      loadChallenges();
    }
  }, 300);
});
// 桌宠快捷菜单「💬 聊天 / ⚙️ 设置」→ 切到对应 Tab
window.kanban?.onPanelGotoTab?.((tab) => {
  if (tab === "chat" || tab === "settings" || tab === "dashboard") switchTab(tab);
});
// 真白气泡「查看会话」：打开驾驶舱并定位到同一会话（详情由 panel-jobs 渲染）
window.kanban?.onAgentGotoSession?.((id) => {
  switchTab("dashboard");
  setTimeout(() => window.dispatchEvent(new CustomEvent("agent:goto-session", { detail: { id } })), 300);
});

const $ = (id) => document.getElementById(id);

// 选择可用麦克风：Chromium getUserMedia 用系统默认输入设备——若默认设备是无声的
// （实测本机默认=MCHOSE 麦克风采集全零，Realtek 显式指定 98.5% 非零），必须显式选物理麦克风
async function pickMicDevice() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const inputs = devs.filter((d) => d.kind === "audioinput" && !/^(default|communications)$/i.test(String(d.deviceId)));
    if (!inputs.length) return null;
    // 优先物理麦克风（Realtek/麦克风/Microphone），避开 立体声混音/虚拟/无实际输入设备
    const physical = inputs.find((d) => /realtek|麦克风|microphone/i.test(d.label || "") && !/stereo|mix|混音|virtual|virtual audio/i.test(d.label || ""));
    return (physical || inputs[0]).deviceId;
  } catch { return null; }
}

// 链接安全：只允许 http/https/mailto（防 javascript: 协议注入）
function safeUrl(u) {
  return /^(https?:|mailto:)/i.test(String(u || "")) ? u : "#";
}

// ============ 🧩 插件面板动态渲染（阶段 3：manifest.panel.tabs/settings → 真实 tab） ============
// panel-core 先于 panel-chat 加载，esc() 此时未定义——用本地转义助手
function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function initPluginTabs() {
  try {
    const r = await fetch(API_BASE + "/api/plugins");
    const j = await r.json();
    if (!j?.ok || !Array.isArray(j.plugins)) return;
    const nav = document.querySelector("nav.tabs");
    const main = document.querySelector("main");
    if (!nav || !main) return;
    for (const p of j.plugins) {
      if (p.disabled || !p.load?.ok) continue;
      const tabs = p.panel?.tabs || [];
      if (!tabs.length) continue;
      for (const t of tabs) {
        const tabName = `plg-${p.id}-${t.id}`;
        if (document.getElementById("tab-" + tabName)) continue; // 幂等
        const btn = document.createElement("button");
        btn.className = "tab";
        btn.dataset.tab = tabName;
        btn.textContent = t.label || t.id;
        btn.title = `插件：${p.name}`;
        btn.addEventListener("click", () => switchTab(tabName));
        nav.appendChild(btn);
        const sec = document.createElement("section");
        sec.id = "tab-" + tabName;
        sec.className = "tab-panel";
        sec.innerHTML = `<div class="jobs-setup">
          <div class="form-row">
            <label>${escHtml(t.label)} <span style="font-weight:normal;color:#6a6790;font-size:11px;">—— 来自插件 ${escHtml(p.name)} v${escHtml(p.version || "")}</span></label>
          </div>
          <div class="plg-tab-body" data-plg="${escHtml(p.id)}" data-tab="${escHtml(t.id)}" style="margin-top:8px;"></div>
        </div>`;
        main.appendChild(sec);
      }
      // 插件设置表单（panel.settings 声明）渲染到第一个 tab
      const decls = p.panel?.settings || [];
      const firstBody = document.querySelector(`#tab-plg-${p.id}-${tabs[0].id} .plg-tab-body`);
      if (!firstBody) continue;
      if (!decls.length) {
        firstBody.innerHTML = '<div style="color:#6a6790;font-size:12px;">该插件未声明面板设置</div>';
        continue;
      }
      try {
        const sr = await fetch(`${API_BASE}/api/plugins/settings?plugin=${p.id}`);
        const sj = await sr.json();
        const vals = (sj && sj.settings) || {};
        // 设置项输入框 id：p.id/s.key 均转义（原样拼 HTML 属性是 XSS 注入面），写入/读取必须用同一转义值
        const plgSetId = (pid, key) => "plg-set-" + escHtml(pid) + "-" + escHtml(key);
        const rows = decls.map((s) => {
          const v = vals[s.key];
          const label = escHtml(s.label || s.key);
          if (s.type === "toggle") {
            return `<div style="display:flex;align-items:center;gap:8px;margin-top:6px;">
              <input type="checkbox" id="${plgSetId(p.id, s.key)}" ${v ? "checked" : ""} style="width:15px;height:15px;accent-color:#6d4fd8;">
              <span style="font-size:12px;color:#4a3a9d;">${label}</span></div>`;
          }
          const type = s.type === "password" ? "password" : "text";
          return `<div style="display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;">
            <span style="font-size:12px;color:#4a3a9d;min-width:90px;">${label}</span>
            <input type="${type}" id="${plgSetId(p.id, s.key)}" value="${escHtml(v ?? "")}"
              style="flex:1;min-width:140px;padding:5px 8px;font-size:11px;border-radius:6px;border:1px solid rgba(138,90,220,.25);background:rgba(20,18,36,.6);color:#e8e6f2;"></div>`;
        }).join("");
        firstBody.innerHTML = `<div style="font-size:11px;color:#6a6790;">插件设置（存于本机，命名空间 plg_${escHtml(p.id)}_*）</div>
          ${rows}
          <div style="display:flex;gap:8px;margin-top:10px;align-items:center;">
            <button class="secondary" style="padding:6px 12px;font-size:11px;" data-plg-save="${escHtml(p.id)}">💾 保存插件设置</button>
            <span class="resume-status" id="plg-save-status-${escHtml(p.id)}"></span>
          </div>`;
        const saveBtn = firstBody.querySelector(`[data-plg-save="${p.id}"]`);
        if (saveBtn) {
          saveBtn.addEventListener("click", async () => {
            const out = {};
            for (const s of decls) {
              const el = document.getElementById(plgSetId(p.id, s.key));
              if (!el) continue;
              out[s.key] = s.type === "toggle" ? el.checked : el.value;
            }
            let allOk = true;
            for (const [k, v] of Object.entries(out)) {
              try {
                const rr = await fetch(API_BASE + "/api/plugins/settings", {
                  method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ id: p.id, key: k, value: v }),
                });
                const jj = await rr.json();
                if (!jj?.ok) allOk = false;
              } catch { allOk = false; }
            }
            const st = document.getElementById(`plg-save-status-${p.id}`);
            if (st) st.textContent = allOk ? "✅ 已保存" : "⚠️ 部分保存失败";
          });
        }
      } catch { firstBody.innerHTML = '<div style="color:#6a6790;font-size:12px;">设置加载失败（旧版后台服务）</div>'; }
    }
  } catch { /* 后台服务未启动 → 插件 tab 不渲染（不打扰面板） */ }
}
initPluginTabs();

// 前端三态并行展示工单任务 1：全 Tab 切换按钮 + 偏好恢复（刷新/重启保持）
initRendererSwitches();
initRendererCompare(); // 任务 4：三态对比卡（挂在每个切换条旁）
restoreRendererPrefs();
applyRendererVisibility(); // 产品化 P0-1：渲染层切换默认从用户视野隐藏（功能保留，仅视觉收起）

// 产品重定位：初始化一级域，默认落在「目标 · 就绪度」（首屏回答"我还差什么"）。
// 必须显式 switchTab —— HTML 上的 class="active" 只决定视觉，不会触发 readiness 的首次加载。
// 用 typeof/可选链守卫：旧版 html 或脚本部分加载时不能让整个面板初始化抛错。
try {
  const initialTab = document.querySelector(".tab.active")?.dataset?.tab;
  if (initialTab) switchTab(initialTab);
  else applyDomain("goal");
} catch { /* 初始化失败不阻断面板 */ }

/**
 * 产品化 P0-1：三态渲染切换属于内部技术选型，不应作为产品功能暴露给终端用户。
 * 默认隐藏所有 .renderer-switch-bar（及其三态对比卡）与顶栏下拉——DOM/事件/切换函数全部保留，
 * 真浏览器护栏 tests/panel-tab-registration.test.mjs 直接调 switchRenderer() 不受影响。
 * 开放给两类人（用 data-dev-renderer 标记，CSS 据此显隐）：
 *   1. 曾主动选过框架版的用户（localStorage renderer_pref 含非 native）→ 必须能切回原生，不能把他困住；
 *   2. 开发者/答辩演示：URL 带 ?devRenderer=1 或 localStorage mashiro.devRenderer=1。
 */
function isRendererDevVisible() {
  try {
    if (new URLSearchParams(location.search).get("devRenderer") === "1") return true;
    if (localStorage.getItem("mashiro.devRenderer") === "1") return true;
    const prefs = readRendererPrefs();
    return Object.values(prefs).some((v) => v && v !== "native");
  } catch { return false; }
}
function applyRendererVisibility() {
  let visible = false;
  try { visible = isRendererDevVisible(); } catch { /* 隐私模式等 → 默认隐藏 */ }
  document.documentElement.dataset.devRenderer = visible ? "1" : "0";
  const sel = document.getElementById("renderer-switch");
  if (sel) sel.hidden = !visible;
}

// ============ 滚动兜底：固定浮层不该成为滚轮"死区" ============
// 实测（2026-09-11，真实 Chromium）：滚轮只滚"指针下元素最近的可滚动祖先"，而底部告警卡
// #service-warn / 顶部审批条 .approval-bar 是 position:fixed（祖先链是 body{overflow:hidden}）
// → 指针落在它们覆盖的区域时滚轮完全无效（main.scrollTop 0→0 纹丝不动）——用户表现为
// "答案读到一半就没了、也滚不动"（浮层同时挡住内容）。
// 兜底规则：指针下没有可滚祖先时，把滚动量转发给主滚动容器 main；有可滚祖先时保持默认行为
// （含原生滚动链：内层滚到底会自然接力到 main，不重复处理）。
document.addEventListener("wheel", (e) => {
  if (e.ctrlKey) return; // Ctrl+滚轮 = 缩放，不拦
  for (let el = e.target instanceof Element ? e.target : null; el && el !== document.body; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 2) return;
  }
  const main = document.querySelector("main");
  if (!main || main.scrollHeight <= main.clientHeight + 2) return;
  main.scrollTop += e.deltaY;
  e.preventDefault();
}, { passive: false });

// ---------- 页内文本输入浮层（闭环清查补的基础设施） ----------
// 背景：Electron 渲染进程**不支持 window.prompt**（实测抛 "prompt() is not supported."），
// 任何用 prompt 收集输入的功能点了就抛错（真题「记错题」曾如此，整条错题回流链路不可用）。
// 这里提供 Promise 化的页内浮层：确定 → 文本（可选场景可为空串），取消/Esc → null；带 aria-modal 与自动聚焦。
window.__askText = function askText({ title = "请输入", label = "", placeholder = "", multiline = false, optional = false, rows = 4, width = 560 } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sd-overlay";
    // rows/width 可选：默认沿用原样（4 行 / 560px），录入长文本的调用方自己放大
    // （2026-09-16 视觉复核发现："录入笔试题"要粘整段 ACM 题面，4 行输入框太矮，只能看到零星提示文字）
    const field = multiline
      ? `<textarea class="rf-input" rows="${Math.max(2, Math.min(40, Number(rows) || 4))}" aria-label="${escHtml(title)}" placeholder="${escHtml(placeholder)}"></textarea>`
      : `<input class="rf-input" type="text" aria-label="${escHtml(title)}" placeholder="${escHtml(placeholder)}" />`;
    overlay.innerHTML = `<div class="sd-modal" role="dialog" aria-modal="true" aria-label="${escHtml(title)}" style="width:min(${Math.max(320, Number(width) || 560)}px,92vw);">
      <div class="sd-modal-head"><b>${escHtml(title)}</b><button type="button" class="sd-close" data-cancel title="关闭">✕</button></div>
      <div class="sd-modal-body">
        ${label ? `<div class="rf-muted" style="margin-bottom:6px;">${escHtml(label)}</div>` : ""}
        ${field}
      </div>
      <div class="sd-modal-ask">
        <button type="button" class="primary" data-ok>确定</button>
        <button type="button" class="secondary" data-cancel>${optional ? "跳过" : "取消"}</button>
      </div>
    </div>`;
    const done = (val) => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(val);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); done(null); }
      else if (ev.key === "Enter" && !multiline) { ev.preventDefault(); done(String(el.value || "")); }
    };
    document.body.appendChild(overlay);
    const el = overlay.querySelector("textarea, input");
    const okBtn = overlay.querySelector("[data-ok]");
    okBtn.disabled = !optional; // 必填时输入非空才能提交（可选场景允许直接"跳过"）
    el.addEventListener("input", () => { okBtn.disabled = !optional && !String(el.value || "").trim(); });
    okBtn.addEventListener("click", () => done(String(el.value || "")));
    overlay.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => done(null)));
    overlay.addEventListener("click", (ev) => { if (ev.target === overlay) done(null); });
    document.addEventListener("keydown", onKey, true);
    setTimeout(() => el.focus(), 0);
  });
};

// ---------- 产品化 P0-3：应用内确认弹窗 / 轻提示（替换原生 confirm/alert） ----------
// 原生 confirm/alert 会弹出与面板视觉割裂的系统框；Electron 下部分环境 confirm 行为不稳定。
// 复用 __askText 的 .sd-overlay/.sd-modal 体系，提供同款视觉的 Promise 化确认与自动消失提示。
// 注意：confirm 是同步阻塞、本组件是异步——所有调用点必须 await/解包 Promise（批量替换时逐处确认语义）。
window.__askConfirm = function askConfirm(message, { title = "请确认", okText = "确定", cancelText = "取消", danger = false } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sd-overlay";
    overlay.innerHTML = `<div class="sd-modal" role="alertdialog" aria-modal="true" aria-label="${escHtml(title)}" style="width:min(420px,92vw);">
      <div class="sd-modal-head"><b>${escHtml(title)}</b><button type="button" class="sd-close" data-cancel title="关闭">✕</button></div>
      <div class="sd-modal-body"><div style="white-space:pre-line;line-height:1.7;color:#3a3658;">${escHtml(message)}</div></div>
      <div class="sd-modal-ask">
        <button type="button" class="${danger ? "danger-btn" : "primary"}" data-ok>${escHtml(okText)}</button>
        <button type="button" class="secondary" data-cancel>${escHtml(cancelText)}</button>
      </div>
    </div>`;
    const done = (val) => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(val);
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); done(false); }
      else if (ev.key === "Enter") { ev.preventDefault(); done(true); }
    };
    document.body.appendChild(overlay);
    overlay.querySelector("[data-ok]").addEventListener("click", () => done(true));
    overlay.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", () => done(false)));
    overlay.addEventListener("click", (ev) => { if (ev.target === overlay) done(false); });
    document.addEventListener("keydown", onKey, true);
    setTimeout(() => overlay.querySelector("[data-ok]")?.focus(), 0);
  });
};

// 产品化 P0-4：原生 script 环境无法 import ESM，这里提供与 desktop/renderer/error-text.ts
// 同规则的错误脱水函数（tests/error-text.test.mjs 对两者跑同一组断言防漂移）。
// ============ 关于 / 架构（技术可见化：让"技术怎么工作的"在产品里被看见） ============
// 作品展示的核心痛点：代码里有 1466 个测试、Agent 内核、MCP，但评审者看不到。
// 这里用三张图讲清三个最有含金量的点：三态渲染 / Agent 工具循环 / 数据闭环。
// 全部内联 SVG（CSP 允许，无外部依赖），动态创建 overlay 避免 panel.html 膨胀。
const ABOUT_SVGS = {
  renderer: `<svg viewBox="0 0 620 148" width="100%" role="img" aria-label="三态渲染架构">
    <rect x="10" y="8" width="600" height="34" rx="8" fill="#EEEDFE" stroke="#534AB7" stroke-width="0.5"/>
    <text x="310" y="30" text-anchor="middle" font-size="13" fill="#3C3489">同一个业务层 · 同一个 HTTP API · 同一套 preload 桥</text>
    <path d="M120 42 L120 58" stroke="#534AB7" stroke-width="1.5" fill="none"/>
    <path d="M310 42 L310 58" stroke="#534AB7" stroke-width="1.5" fill="none"/>
    <path d="M500 42 L500 58" stroke="#534AB7" stroke-width="1.5" fill="none"/>
    <rect x="20" y="58" width="200" height="38" rx="8" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
    <text x="120" y="82" text-anchor="middle" font-size="12" fill="#0C447C">原生（0 依赖 · 首屏最快）</text>
    <rect x="230" y="58" width="160" height="38" rx="8" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>
    <text x="310" y="82" text-anchor="middle" font-size="12" fill="#085041">React</text>
    <rect x="400" y="58" width="200" height="38" rx="8" fill="#FAECE7" stroke="#993C1D" stroke-width="0.5"/>
    <text x="500" y="82" text-anchor="middle" font-size="12" fill="#712B13">Vue</text>
    <text x="310" y="118" text-anchor="middle" font-size="12" fill="#5F5E5A">内容哈希防"改了源码没重建" · 全 Tab 渲染护栏保证三态等价 · 切层不丢状态</text>
    <text x="310" y="136" text-anchor="middle" font-size="11" fill="#6A6790">同一份数据，三种渲染实现并行验证</text>
  </svg>`,
  agent: `<svg viewBox="0 0 620 168" width="100%" role="img" aria-label="Agent 工具循环">
    <rect x="10" y="14" width="120" height="38" rx="8" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
    <text x="70" y="38" text-anchor="middle" font-size="12" fill="#0C447C">用户请求</text>
    <path d="M130 33 L168 33" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="168" y="14" width="140" height="38" rx="8" fill="#EEEDFE" stroke="#534AB7" stroke-width="0.5"/>
    <text x="238" y="38" text-anchor="middle" font-size="12" fill="#3C3489">LLM 决策</text>
    <path d="M308 33 L346 33" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="346" y="14" width="130" height="38" rx="8" fill="#FAEEDA" stroke="#854F0B" stroke-width="0.5"/>
    <text x="411" y="38" text-anchor="middle" font-size="12" fill="#633806">工具调用</text>
    <path d="M476 33 L514 33" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="514" y="14" width="96" height="38" rx="8" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>
    <text x="562" y="38" text-anchor="middle" font-size="12" fill="#085041">审批/执行</text>
    <path d="M562 52 L562 86 L238 86 L238 52" stroke="#0F6E56" stroke-width="1.5" fill="none" stroke-dasharray="4 3" marker-end="url(#ab-ar)"/>
    <text x="400" y="80" text-anchor="middle" font-size="11" fill="#0F6E56">结果回填 → 下一轮决策</text>
    <text x="310" y="112" text-anchor="middle" font-size="12" fill="#5F5E5A">护栏：同参数连续 3 次 → 判定死循环收束 · 会签超时默认拒绝 · 客户端断开可取消 · 多端点失败自动降级</text>
    <text x="310" y="132" text-anchor="middle" font-size="11" fill="#6A6790">不是"拼 prompt 调 API"——是有状态、可中断、可审计的工具循环</text>
    <text x="310" y="152" text-anchor="middle" font-size="11" fill="#6A6790">每个工具调用落 trace 账本：谁批的、耗时多久、成功还是被拒</text>
  </svg>`,
  loop: `<svg viewBox="0 0 620 158" width="100%" role="img" aria-label="数据闭环">
    <rect x="8" y="14" width="94" height="34" rx="7" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
    <text x="55" y="36" text-anchor="middle" font-size="11" fill="#0C447C">岗位 JD</text>
    <path d="M102 31 L118 31" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="118" y="14" width="94" height="34" rx="7" fill="#E6F1FB" stroke="#185FA5" stroke-width="0.5"/>
    <text x="165" y="36" text-anchor="middle" font-size="11" fill="#0C447C">拆分考点</text>
    <path d="M212 31 L228 31" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="228" y="14" width="94" height="34" rx="7" fill="#FAEEDA" stroke="#854F0B" stroke-width="0.5"/>
    <text x="275" y="36" text-anchor="middle" font-size="11" fill="#633806">诊断缺口</text>
    <path d="M322 31 L338 31" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="338" y="14" width="100" height="34" rx="7" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>
    <text x="388" y="36" text-anchor="middle" font-size="11" fill="#085041">今日行动</text>
    <path d="M438 31 L454 31" stroke="#5F5E5A" stroke-width="1.5" fill="none" marker-end="url(#ab-ar)"/>
    <rect x="454" y="14" width="158" height="34" rx="7" fill="#FAECE7" stroke="#993C1D" stroke-width="0.5"/>
    <text x="533" y="36" text-anchor="middle" font-size="11" fill="#712B13">做题 / 复习 / 模拟面试</text>
    <path d="M540 48 L540 76 L84 76 L84 48" stroke="#534AB7" stroke-width="1.5" fill="none" stroke-dasharray="4 3" marker-end="url(#ab-ar)"/>
    <text x="312" y="70" text-anchor="middle" font-size="11" fill="#3C3489">证据回流：答错 / 复习 / 面试得分 → 重算缺口与就绪度</text>
    <rect x="8" y="92" width="604" height="26" rx="7" fill="#F1EFE8" stroke="#888780" stroke-width="0.5"/>
    <text x="310" y="109" text-anchor="middle" font-size="11" fill="#2C2C2A">每个分数都可追溯到具体证据（哪道题、哪次复习、哪场面试的哪个维度）</text>
    <text x="310" y="136" text-anchor="middle" font-size="11" fill="#6A6790">这是产品的核心资产：不是一次性工具，而是"越用越准"的数据飞轮</text>
  </svg>`,
};

function ensureAboutOverlay() {
  // overlay 容器在 panel.html 预置（DOM 一致性护栏要求 JS 引用的 id 在 HTML 里存在）；
  // 这里只在首次打开时注入内容（幂等：有内容直接复用）。
  let ov = $("about-overlay");
  if (!ov) {
    ov = document.createElement("div");
    ov.id = "about-overlay";
    ov.className = "sd-overlay hidden";
    document.body.appendChild(ov);
  }
  if (ov.dataset.filled === "1") return ov;
  ov.dataset.filled = "1";
  ov.innerHTML = `
    <div class="sd-modal" style="width:min(700px,94vw);">
      <div class="sd-modal-head">
        <b>ⓘ 关于 · 这个产品是怎么工作的</b>
        <button id="about-close" class="sd-close" title="关闭">✕</button>
      </div>
      <div class="sd-modal-body" style="max-height:calc(84vh - 60px);overflow-y:auto;">
        <div class="about-lead">真白是一个<strong>面试陪练 agent</strong>：告诉它目标岗位，它找出你还差什么，每天给你该练的，练完记住薄弱点——下次专挑这些问你。</div>
        <div class="about-sec"><div class="about-sec-title">① 三套渲染，同一份业务</div>${ABOUT_SVGS.renderer}</div>
        <div class="about-sec"><div class="about-sec-title">② Agent 内核：有状态、可中断的工具循环</div>${ABOUT_SVGS.agent}</div>
        <div class="about-sec"><div class="about-sec-title">③ 数据闭环：越用越准</div>${ABOUT_SVGS.loop}</div>
        <div class="about-foot">桌面端：Electron + Live2D 桌宠 · MCP Server 13 工具可接入 Claude Code / Cline · 判题沙箱用 worker_threads 隔离</div>
      </div>
    </div>`;
  // 箭头 marker（三张图共用，放在 overlay 内一个隐藏 svg 里）
  ov.insertAdjacentHTML("afterbegin", `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><marker id="ab-ar" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="#5F5E5A" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker></defs></svg>`);
  ov.addEventListener("click", (e) => { if (e.target === ov) ov.classList.add("hidden"); });
  // 关闭按钮在注入的 innerHTML 里——用容器内查询（不新增全局 id 引用，避免 DOM 一致性护栏误报）
  ov.querySelector(".sd-close")?.addEventListener("click", () => ov.classList.add("hidden"));
  return ov;
}
$("about-btn")?.addEventListener("click", () => ensureAboutOverlay().classList.remove("hidden"));

window.__toUserMessage = function toUserMessage(raw, fallback = "操作未完成，请稍后重试") {
  const text = String(raw ?? "").trim();
  if (!text || text === "undefined" || text === "null" || text === "None") return fallback;
  if (/[\u4e00-\u9fff]/.test(text)) return text.slice(0, 160); // 中文人话原样透传（保护既有人话护栏）
  const CODES = {
    VALIDATION_ERROR: "提交的内容不符合要求，请检查后重试", SCHEMA_MISMATCH: "服务返回的数据格式异常，请稍后重试",
    NOT_FOUND: "找不到对应的内容", UNAUTHORIZED: "登录状态失效，请重试", FORBIDDEN: "没有操作权限",
    TIMEOUT: "请求超时，请稍后重试", INTERNAL_ERROR: "服务暂时不可用，请稍后重试",
    ECONNREFUSED: "后台服务未启动，请稍候或重启桌宠", ENOTFOUND: "网络连接失败，请检查网络", ENOENT: "需要的文件不存在，请稍后重试",
  };
  if (CODES[text]) return CODES[text];
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(text)) return fallback;
  if (/\bat\s+\S+\s*\(|:\d+:\d+|node_modules|[A-Za-z]:\\|SELECT\s|INSERT\s|Error:/i.test(text)) return fallback;
  return text.slice(0, 160);
};

window.__toast = function toast(message, { type = "info", duration = 3200 } = {}) {
  let host = document.getElementById("app-toast-host");
  if (!host) {
    host = document.createElement("div");
    host.id = "app-toast-host";
    host.className = "app-toast-host";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = `app-toast app-toast-${type}`;
  el.textContent = String(message || "");
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add("app-toast-out");
    setTimeout(() => el.remove(), 240);
  }, Math.max(800, Number(duration) || 3200));
};




