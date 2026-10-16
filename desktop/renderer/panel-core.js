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
  if (tab === "chat" || tab === "settings") switchTab(tab);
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




