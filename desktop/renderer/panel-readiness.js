// 真白面板 · 目标岗位就绪度域（迭代：目标岗位驱动的就绪度闭环；纵向拆分第 6 个面板模块）
/* exported loadReadiness, panelReadiness */
// ⚠️ 本文件是**经典脚本**（非 ESM）：不得出现 import/export 语句，否则整个面板在 <script> 下直接语法报错。
// 对外入口（Lead 接线用）：全局函数 loadReadiness() + 末尾挂 window.panelReadiness = { ... }（同一批函数的引用）。
// 依赖的跨文件全局（都由更早加载的脚本提供；本文件自带兜底，读不到不会抛）：
//   API_BASE（panel-core.js 定义）· $（panel-core.js）· esc（panel-chat.js；本文件另有本地兜底 rdEsc）
//   · switchTab（panel-core.js，资源跳转用）· window.kanban.* 一律不依赖（本 Tab 全走 HTTP 路由）
// panel-core.js 的 switchTab("readiness") 会调用 loadReadiness()；不接线时本文件也会自启动（见文件末尾）。
// 数据源（设计文档 §3 的 7 条 API，全部同源 HTTP——与原生其它面板一致，不走 IPC）：
//   GET  /api/readiness/roles          → {ok, roles:[{id,company,title,pointCount,readiness}], recommended?:[{id,company,title,...}]}
//   POST /api/readiness/roles          → {ok, role:{id,...}}          {company,title,jdText?,sourceJobId?}
//   POST /api/readiness/roles/delete   → {ok}                          {id}（软删/归档）
//   POST /api/readiness/extract        → {ok, points:[{point,weight}], degraded?, reason?}
//   GET  /api/readiness/gaps           → {ok, gaps:[{point,need,state,evidence,priority}], summary:{total,mastered,weak}}
//   GET  /api/readiness/today          → {ok, items:[{point,reason,action,resource}], generatedAt}
//   GET  /api/readiness/readiness      → {ok, readiness:{score,coverage,formula,parts:{jdCoverage,interviewDim,weakCleared}}, history}
// 另：推荐候选岗位复用现有 GET /api/jobs/recommended（{ok,recommended:[JobView]}），只在选岗区旁做"从推荐里选一个"入口。
// 契约纪律：**全部出参都可能缺字段**（后端在并行开发中，路由可能还没接线）。因此本文件：
//   1) 只用可选链 + `??` 取字段，任何缺失都渲染成占位符「—」或「暂无数据」，绝不让字面量 undefined/NaN 进 DOM
//      （tests/panel-no-dirty-literals.test.mjs 会静态 + 动态查这类泄漏）；
//   2) 任何失败（{ok:false,error} 或网络异常）都走 renderError() 显示可读错误，不抛到 window.onerror（否则面板弹"面板错误"通知）；
//   3) 不改 panel-core.js / panel.html / 注册表——Tab 接线归 Lead；本文件用"容器自解析 + 自启动"做到零接线可用，
//      Lead 接线（switchTab 调 loadReadiness）后走同一条幂等路径（_state.loading 去重，不会双发请求）。
// 对称卸载：本文件不用 setInterval（只在切 Tab 时拉一次），唯一的定时器是"请求超时兜底"，结束时清理 →
// 面板关闭/切走不残留定时器（与 panel-core 的轮询门控约定一致）。

// ============ 模块状态（单例；本 Tab 的加载代际 + 已展开状态） ============
const _rdState = {
  loaded: false,        // 是否已成功拉过一遍（切回 Tab 不重复打后端）
  loading: false,       // 请求进行中（去重：switchTab 与 tabchange 双入口不会双发）
  gen: 0,               // 加载代际：切岗位/刷新时递增，过期响应直接丢弃（防旧数据覆盖新选择）
  active: false,        // 当前是否停在「就绪度」Tab（Tab 门控：非当前 Tab 不发请求）
  roleId: "",           // 当前选中的目标岗位 id
  roles: [],            // GET /roles 的原始数组（刷新下拉用）
  recommended: [],      // 推荐候选岗位（/roles 出参的 candidates，兼容 recommended；缺失回落 /api/jobs/recommended）
  sourceJobId: "",      // 从推荐点进来时的来源岗位 id（保存时回传 sourceJobId，便于后端关联 job_posts）
  role: null,           // 当前岗位对象
  readiness: null,      // GET /readiness 的 readiness 对象
  history: [],          // GET /readiness 的 history（近 14 天快照，用于趋势行）
  gaps: null,           // GET /gaps 的 gaps 数组
  summary: null,        // GET /gaps 的 summary
  today: [],            // GET /today 的 items
  generatedAt: "",      // GET /today 的 generatedAt
  quickPick: null,      // 「⏱ 只有 15 分钟」的选择结果（GET /today?minutes=15 的 quickPick；点刷新后清空）
  dueCount: 0,          // 今日到期复习卡数（/api/review/due）——服务型推送：首页直接告诉你"该复习了"
  dueCards: [],         // 到期卡原文（抽查弹窗用；stats.due 只是计数，这里要 question/answer）
  nextPractice: null,
  retestTasks: [],      // 今日到期定点复测（隔天闭卷验证，首页最高优先级）
  candidates: [],       // 岗位缺口候选题（来源/判据/待核对）
  showAllGaps: false,   // 缺口列表默认只展示前 N 条（长列表不淹没今日清单）
  busy: false,          // 提交中（新增岗位 / 解析考点 / 勾选完成）
  pending: {},          // 勾选完成的乐观锁：point → true 表示"提交中"
};

// 逻辑 Tab 名与 DOM 容器 id（panel.html 的 section 与 panel-core 的 TAB_LABELS 都用这个名字）
const RD_TAB = "readiness";
const RD_PANEL_ID = "tab-" + RD_TAB;      // section 容器（Lead 接线后仍在）
const RD_NATIVE_ID = RD_TAB + "-native";  // panel-core 的 switchRenderer 包出来的原生容器
const RD_GAP_LIMIT = 30;                  // 缺口首屏展示条数（超出给「展开全部」）
const RD_REC_LIMIT = 5;                   // 推荐候选展示条数（选岗区旁的"从推荐里选一个"）
const RD_TIMEOUT_MS = 12000;              // 单次请求超时兜底：后端没接线时不会一直"加载中…"（fetch 无默认超时）

// ============ 工具（跨文件全局 esc 有兜底：本文件加载序在 panel-chat 之后，但仍不依赖加载顺序） ============
/** HTML 转义（用户粘贴的 JD / 后端回传的 evidence 都要过它——防 XSS） */
function rdEsc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
/** id → 元素（用 panel-core 的全局 $；兜底 getElementById 以便独立加载/测试） */
function rdEl(id) {
  try { return typeof $ === "function" ? $(id) : document.getElementById(id); }
  catch { return document.getElementById(id); }
}
/** 数字字段 → 展示串：缺失渲染「—」（**不得**变成 "undefined"/"NaN"——面板脏字面量护栏） */
function rdNum(v, digits = 0) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n.toFixed(digits) : "—";
}
/** 百分比：只接受 0..1 的比率；缺失返回 null（调用方渲染「暂无数据」而不是 0%） */
function rdRatio(v) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}
/** 文本字段 → 展示串：空串/空白/占位符都算"没有数据"（统一「—」，避免界面出现 None/null） */
function rdText(v, placeholder = "—") {
  if (v === null || v === undefined) return placeholder;
  const s = String(v).trim();
  if (!s || s === "undefined" || s === "null" || s === "None") return placeholder;
  return s;
}
/** 从 meta 里挑第一个可读字段（契约字段可能随实现命名漂移，容错但不编造） */
function rdFirst(meta, keys) {
  if (!meta || typeof meta !== "object") return "";
  for (const k of keys) {
    const v = meta[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

// ============ 请求（统一超时 + 统一错误文案；永不抛） ============
/**
 * 统一请求：超时兜底 + JSON 解析容错 + 把 {ok:false,error} 也当失败。
 * 返回 {ok:true,json} 或 {ok:false,error}——调用方永远拿到可读错误，不需要 try/catch。
 */
async function rdFetch(path, { method = "GET", body } = {}) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  if (ctl) timer = setTimeout(() => ctl.abort(), RD_TIMEOUT_MS);
  try {
    const res = await fetch(API_BASE + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined,
    });
    let j = null;
    try { j = await res.json(); } catch { /* 非 JSON 响应（如网关 HTML 错误页）→ 下面按状态码报错 */ }
    // P0-4：上屏前脱水——人话原样透传，英文代号/堆栈/SQL 片段转可读文案（原始错误仍在控制台）
    const clean = (v, fb) => (typeof window.__toUserMessage === "function" ? window.__toUserMessage(rdText(v, ""), fb) : rdText(v, fb));
    if (!res.ok) {
      return { ok: false, error: `${clean(j?.error || j?.message, `HTTP ${res.status}`)}（${path}）` };
    }
    if (!j || typeof j !== "object") return { ok: false, error: `后端返回非 JSON 数据（${path}）` };
    if (j.ok === false) return { ok: false, error: clean(j.error || j.message, "后端返回 ok:false（未给出原因）") + `（${path}）` };
    return { ok: true, json: j };
  } catch (e) {
    const aborted = e?.name === "AbortError";
    const netDetail = typeof window.__toUserMessage === "function" ? window.__toUserMessage(e?.message, "请求失败") : rdText(e?.message, String(e));
    return { ok: false, error: aborted ? `请求超时（>${RD_TIMEOUT_MS / 1000}s，后端可能未接线）：${path}` : `网络异常：${netDetail}（${path}）` };
  } finally {
    if (timer) clearTimeout(timer); // 对称清理：任何路径都不留挂起的超时定时器
  }
}

// ============ 面板骨架（容器 id 自解析：panel.html 只提供 section 也能跑） ============
/** 注入本 Tab 的样式（只注入一次；内联而不改 panel.css——panel.css 是共享文件，不在本任务写入范围） */
function rdInjectCss() {
  if (rdEl("readiness-style")) return;
  const st = document.createElement("style");
  st.id = "readiness-style";
  st.textContent = `
    .rd-wrap { display:flex; flex-direction:column; gap:10px; padding:12px; font-size:13px; color:#2d2a45; }
    .rd-card { background:linear-gradient(135deg,rgba(109,79,216,.08),rgba(109,79,216,.03)); border:1px solid rgba(109,79,216,.18); border-radius:10px; padding:12px; }
    .rd-card-title { font-size:13px; font-weight:700; color:#2d2a45; }
    .rd-muted { font-size:11px; color:#5a5678; }              /* 对白底 ≥7:1，满足对比度 */
    .rd-toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:flex-end; }
    .rd-field { display:flex; flex-direction:column; gap:3px; }
    .rd-label { font-size:11px; color:#5a5678; }
    .rd-select, .rd-input, .rd-textarea { background:rgba(255,255,255,.9); color:#2d2a45; border:1px solid rgba(109,79,216,.25); border-radius:6px; padding:7px 10px; font-size:12px; min-height:32px; }
    .rd-textarea { min-height:96px; line-height:1.6; resize:vertical; font-family:inherit; }
    .rd-input:focus-visible, .rd-select:focus-visible, .rd-textarea:focus-visible, .rd-btn:focus-visible { outline:2px solid rgba(109,79,216,.55); outline-offset:1px; }
    .rd-btn { min-height:32px; min-width:44px; background:rgba(255,255,255,.85); color:#5d48b8; border:1px solid rgba(109,79,216,.25); border-radius:6px; padding:6px 12px; cursor:pointer; font-size:12px; }
    .rd-btn:hover { background:rgba(109,79,216,.12); }
    .rd-btn:disabled { opacity:.55; cursor:not-allowed; }
    .rd-btn-primary { background:linear-gradient(135deg,#8a5adc,#6d4fd8); color:#fff; border:none; font-weight:700; }
    .rd-btn-danger { color:#8f2f2f; border-color:rgba(180,60,60,.35); }
    .rd-score-line { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; margin:6px 0 4px; }
    .rd-score { font-size:30px; font-weight:700; color:#6d4fd8; }
    .rd-chip { display:inline-block; border-radius:4px; padding:1px 7px; font-size:11px; white-space:nowrap; }
    .rd-chip-weak { background:rgba(200,60,60,.14); color:#a32020; font-weight:700; }
    .rd-chip-mastered { background:rgba(31,107,63,.14); color:#1f6b3f; }
    .rd-chip-learning { background:rgba(58,91,213,.13); color:#3a5bd5; }
    .rd-chip-unknown { background:rgba(90,86,120,.13); color:#4a4763; }
    .rd-chip-need { background:rgba(138,90,220,.12); color:#5d48b8; }
    .rd-chip-plain { background:rgba(255,255,255,.85); border:1px solid rgba(109,79,216,.25); color:#5d48b8; }
    .rd-track { position:relative; height:10px; border-radius:5px; background:rgba(109,79,216,.10); overflow:hidden; margin:4px 0 8px; }
    .rd-fill { display:block; height:100%; background:linear-gradient(90deg,#8a5adc,#6d4fd8); }
    .rd-split { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; }
    .rd-part { background:rgba(255,255,255,.72); border:1px solid rgba(109,79,216,.14); border-radius:8px; padding:8px 10px; }
    .rd-part-name { font-size:11px; color:#5a5678; }
    .rd-part-val { font-size:16px; font-weight:700; color:#2d2a45; }
    .rd-row { display:flex; gap:8px; align-items:flex-start; background:rgba(109,79,216,.05); border:1px solid rgba(109,79,216,.16); border-radius:8px; padding:8px 10px; margin-top:6px; }
    .rd-row:hover { background:rgba(109,79,216,.09); }
    .rd-row-main { flex:1; min-width:0; }
    .rd-point { font-weight:700; color:#2d2a45; word-break:break-word; }
    .rd-evidence { font-size:11px; color:#4a4763; margin-top:3px; word-break:break-word; }
    .rd-action-row { display:flex; gap:8px; align-items:flex-start; }
    .rd-prio { font-size:11px; color:#5a5678; white-space:nowrap; }
    .rd-check { width:22px; height:22px; margin:2px 2px 0 0; accent-color:#6d4fd8; flex:none; cursor:pointer; }
    .rd-check-label { display:flex; align-items:center; gap:6px; font-size:11px; color:#4a4763; cursor:pointer; min-height:22px; }
    .rd-alert { border-radius:8px; padding:8px 10px; font-size:12px; line-height:1.6; }
    .rd-alert-warn { background:rgba(200,150,40,.16); color:#7a5a12; border:1px solid rgba(200,150,40,.4); }  /* 深琥珀字，对白底 ≥7:1 */
    .rd-alert-err { background:rgba(200,60,60,.12); color:#8f2f2f; border:1px solid rgba(200,60,60,.35); }
    .rd-alert-ok { background:rgba(31,107,63,.12); color:#1f6b3f; border:1px solid rgba(31,107,63,.3); }
    .rd-empty { color:#5a5678; font-size:12px; padding:10px 0; text-align:center; }
    .rd-form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:8px; margin-bottom:8px; }
    .rd-hidden { display:none !important; }
  `;
  document.head.appendChild(st);
}

/** 骨架 HTML：顶部（岗位选择 + 就绪度进度条）/ 中部（缺口）/ 底部（今日行动）/ 新增岗位 */
function rdSkeletonHtml() {
  return `
  <div class="rd-wrap" id="rd-wrap">
    <div class="rd-card">
      <div class="rd-toolbar">
        <span class="rd-field">
          <label class="rd-label" for="rd-role-select">🎯 目标岗位</label>
          <select class="rd-select" id="rd-role-select" style="min-width:220px;" aria-label="选择目标岗位">
            <option value="">（加载中…）</option>
          </select>
        </span>
        <button type="button" class="rd-btn" id="rd-refresh" title="重新拉取岗位/缺口/今日行动/就绪度">🔄 刷新</button>
        <button type="button" class="rd-btn" id="rd-quick" title="时间不够？从今日清单里选一件 15 分钟内可完成的">⏱ 只有 15 分钟</button>
        <span class="rd-muted" id="rd-updated"></span>
      </div>
      <!-- 🎯 今天这 3 件事（服务型改造 P0）：用户打开面板第一眼看到"该做什么"，而不是"数据长什么样"。
           每行一个「开始」直接深链到题目/复习/清单，不需要先进对应 Tab 自己找。 -->
      <div class="rd-card rd-hero" id="rd-hero-card" style="margin-top:10px;">
        <div class="rd-card-title">🎯 今天这 3 件事</div>
        <div class="rd-muted" style="margin-top:2px;">不用挑，直接开始；做完自动回流到就绪度。</div>
        <div id="rd-hero"></div>
      </div>

      <!-- 推荐候选（/api/readiness/roles 出参的 candidates，兼容 recommended；缺失回落 /api/jobs/recommended）：
           点一下就把公司/岗位预填到下面表单——"从推荐里选一个设为目标"的入口，省一次手抄 -->
      <div id="rd-recommend" style="margin-top:8px;"></div>
      <div id="rd-error-slot" role="alert" aria-live="polite"></div>
    </div>

    <div class="rd-card">
      <div class="rd-card-title">📈 就绪度</div>
      <div id="rd-readiness"></div>
    </div>

    <div class="rd-card">
      <div class="rd-card-title">🧩 缺口（按 priority 降序 · weak 红标）</div>
      <div id="rd-gaps"></div>
    </div>

    <div class="rd-card">
      <div class="rd-card-title">💡 岗位候选题（缺口 → 有依据的练习）</div>
      <div class="rd-muted" style="margin-top:4px;">从岗位缺口生成，带来源原句与评分判据；判据不足的题标「待核对」，不进可评分题库。</div>
      <div id="rd-candidates"></div>
    </div>

    <div class="rd-card">
      <div class="rd-card-title">✅ 今日行动清单</div>
      <!-- 口径说明：勾选是"今日待办打勾"，会落库（daily_action_log）并刷新后保留；
           但**不是**"标记已掌握"——gaps.state 由证据推导（judgePoint），真进度靠做题/复习自动回流。 -->
      <div class="rd-muted" style="margin-top:4px;">勾选会记录到今日行动（刷新后保留）；真正掌握仍以做题/复习的证据为准，就绪度随证据自动更新。</div>
      <div id="rd-today"></div>
    </div>

    <div class="rd-card">
      <div class="rd-card-title">➕ 新增目标岗位</div>
      <div class="rd-muted">粘贴 JD 正文后先「保存岗位」，再点「解析考点」（解析走 LLM，失败会退化为规则抽取并如实告知）。</div>
      <div class="rd-form-grid" style="margin-top:8px;">
        <span class="rd-field">
          <label class="rd-label" for="rd-new-company">公司</label>
          <input class="rd-input" id="rd-new-company" type="text" placeholder="如：字节跳动" aria-label="公司名称" />
        </span>
        <span class="rd-field">
          <label class="rd-label" for="rd-new-title">岗位名</label>
          <input class="rd-input" id="rd-new-title" type="text" placeholder="如：前端开发工程师" aria-label="岗位名称" />
        </span>
      </div>
      <label class="rd-label" for="rd-new-jd">JD 正文</label>
      <textarea class="rd-textarea" id="rd-new-jd" placeholder="把招聘网站的 JD 全文粘进来（越完整，抽出的考点越准）" aria-label="JD 正文"></textarea>
      <div class="rd-toolbar" style="margin-top:8px;">
        <button type="button" class="rd-btn rd-btn-primary" id="rd-add-role">💾 保存岗位</button>
        <button type="button" class="rd-btn" id="rd-extract">🧠 解析考点</button>
        <span class="rd-muted" id="rd-extract-hint"></span>
      </div>
      <div id="rd-extract-degraded"></div>
      <div id="rd-form-msg" role="status" aria-live="polite"></div>
    </div>
  </div>`;
}

/** 挂载骨架（幂等）：优先复用 Lead 建的 #readiness-native，没有就直接挂进 section（此时本文件自行兜底） */
function rdMount() {
  const host = rdEl(RD_NATIVE_ID) || rdEl(RD_PANEL_ID);
  if (!host) return null;                              // section 还没接上（Lead 未接线）→ 什么都不做，不报错
  if (!rdEl("rd-wrap")) host.insertAdjacentHTML("beforeend", rdSkeletonHtml());
  rdInjectCss();
  const wrap = rdEl("rd-wrap");
  // 护栏：骨架必须真的进了 DOM。曾经踩过的坑是"面板看起来挂上了、其实整块在文档外"——
  // 那样点击委托收不到事件（按钮全哑），而静态测试看不出来。这里自查一次并给出可读原因。
  if (!wrap || !host.contains(wrap)) {
    rdRenderError("就绪度面板挂载失败：骨架未挂入 #tab-readiness（请刷新面板；若仍失败请检查 panel.html 是否引了 panel-readiness.js）");
    return null;
  }
  return wrap;
}
/** 页面里是否已有本面板的 DOM（两种上电路径都算：Lead 已挂过 / 本文件自启动过） */
function rdHasMount() {
  return !!rdEl("rd-wrap") || !!rdEl(RD_NATIVE_ID);
}

// ============ 渲染 ============
/** 推荐候选岗位（"从推荐里选一个设为目标"）：只做**预填表单**，不静默新建目标岗位——
 *  静默写入会让用户莫名其妙多出一条目标岗位（且公司/岗位名可能与真实岗位有出入）。
 *  用户点「💾 保存岗位」才算确认；这样"推荐→目标"只差一次点击，且每一步都可见。 */
function rdRenderRecommend() {
  const box = rdEl("rd-recommend");
  if (!box) return;
  const list = (Array.isArray(_rdState.recommended) ? _rdState.recommended : [])
    .filter((r) => r && (rdText(r.company, "") !== "—" || rdText(r.title, "") !== "—"))
    .slice(0, RD_REC_LIMIT);
  if (!list.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="rd-muted" style="margin-bottom:4px;">💡 推荐候选（点一下把公司/岗位预填到下面的新增表单，确认后再保存）：</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">${list.map((r, i) => {
      const label = [rdText(r.company, ""), rdText(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）";
      // 契约 CandidateSchema：{id,company,title,direction,score,deadline,applyUrl}——score 是匹配分
      const m = r.score ?? r.match ?? r.matchScore;
      const badge = (m === null || m === undefined || m === "") ? "" : ` · 匹配 ${rdEsc(String(m))}`;
      return `<button type="button" class="rd-btn" data-rd-rec="${i}" title="预填到下方新增表单：${rdEsc(label)}">${rdEsc(label)}${badge}</button>`;
    }).join("")}</div>`;
}
/** 应用推荐候选：预填公司/岗位/JD（JD 来自岗位表，若为空则只填公司/岗位并提示补 JD） */
function rdApplyRecommend(idx) {
  const r = (_rdState.recommended || [])[Number(idx)];
  if (!r) return;
  const c = rdEl("rd-new-company"), t = rdEl("rd-new-title"), jd = rdEl("rd-new-jd");
  if (c) c.value = rdText(r.company, "");
  if (t) t.value = rdText(r.title, "");
  // 记住来源岗位 id：保存时回传 sourceJobId（契约 CreateRoleInput 支持），后端可据此关联 job_posts
  _rdState.sourceJobId = rdText(r.id, "") === "—" ? "" : rdText(r.id);
  const jdText = rdText(r.jdText ?? r.jd_text, "");
  if (jd) jd.value = jdText === "—" ? "" : jdText;
  rdFormMsg("warn", jdText === "—"
    ? `已预填「${rdText(r.company)} · ${rdText(r.title)}」——该岗位在库里没有 JD 正文，请手动粘贴后再保存+解析考点。`
    : `已预填「${rdText(r.company)} · ${rdText(r.title)}」（含 JD 正文）——确认无误后点「💾 保存岗位」。`);
  const form = rdEl("rd-new-company");
  try { form?.focus?.(); form?.scrollIntoView?.({ block: "center" }); } catch { /* 滚动失败不影响预填 */ }
}
/** 顶部错误槽：任何一次请求失败都在这里给可读文案（role=alert 供读屏朗读） */
function rdRenderError(msg) {
  const box = rdEl("rd-error-slot");
  if (!box) return;
  box.innerHTML = msg
    ? `<div class="rd-alert rd-alert-err" role="alert" style="margin-top:8px;">⚠️ ${rdEsc(msg)}</div>
       <div class="rd-muted" style="margin-top:4px;">若后端就绪度路由尚未接线，这条提示属预期现象；接线后点「🔄 刷新」重试。</div>`
    : "";
}
/** 岗位下拉：roles 里的每项都要有可用 id 才渲染（id 缺失时不编造值，跳过并在末尾如实说明） */
function rdRenderRoles() {
  const sel = rdEl("rd-role-select");
  if (!sel) return;
  const roles = Array.isArray(_rdState.roles) ? _rdState.roles : [];
  const usable = roles.filter((r) => r && rdText(r.id, "") !== "");
  if (!usable.length) {
    sel.innerHTML = `<option value="">（暂无目标岗位）</option>`;
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  sel.innerHTML = usable.map((r) => {
    const label = [rdText(r.company, ""), rdText(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）";
    const cnt = Number.isFinite(Number(r.pointCount)) ? `（${Number(r.pointCount)} 考点）` : "";
    // 就绪度summary 里 readiness 可为 null（该岗位还没可算的缺口）→ 不显示百分比，别把"没数据"说成 0%
    const ready = rdRatio(r.readiness) === null ? "" : ` · 就绪 ${Math.round(rdRatio(r.readiness) * 100)}%`;
    return `<option value="${rdEsc(r.id)}"${String(r.id) === String(_rdState.roleId) ? " selected" : ""}>${rdEsc(label + cnt + ready)}</option>`;
  }).join("");
  if (usable.length < roles.length) {
    const note = document.createElement("option");
    note.disabled = true;
    note.textContent = `（另有 ${roles.length - usable.length} 条岗位缺 id，已跳过）`;
    sel.appendChild(note);
  }
}
/** 就绪度进度条 + 三部分拆解（score/parts 缺失 → 「暂无数据」，**绝不**显示 0%） */
function rdRenderReadiness() {
  const box = rdEl("rd-readiness");
  if (!box) return;
  const rd = _rdState.readiness;
  if (!rd || typeof rd !== "object") {
    box.innerHTML = `<div class="rd-empty">暂无数据——选/建一个目标岗位并解析 JD 后，这里显示就绪度。</div>`;
    return;
  }
  // parts 契约（plugins/job-hunter/routes/readiness.ts）：
  //   每块是 {value,numerator,denominator,weight,available,contribution,label}，不是裸数字；
  //   value 可为 null（该块无数据，且不占分母）。这里**只读后端回传的值，前端不自己算分**。
  const parts = rd.parts && typeof rd.parts === "object" ? rd.parts : {};
  const names = [["jdCoverage", "JD 覆盖"], ["interviewDim", "面试维度"], ["weakCleared", "薄弱点清零"]];
  const blocks = names.map(([k, label]) => {
    const p = parts[k] && typeof parts[k] === "object" ? parts[k] : null;
    const value = p ? rdRatio(p.value) : null;
    return {
      key: k,
      label: rdText(p?.label, label),          // 后端给了 label 就用它的（口径以服务端为准）
      value,
      numerator: p && p.numerator !== null && p.numerator !== undefined ? p.numerator : null,
      denominator: p && p.denominator !== null && p.denominator !== undefined ? p.denominator : null,
    };
  });
  const hasParts = blocks.some((b) => b.value !== null);
  const score = Number(rd.score);
  // score 为 null（或缺失）＝三块全无数据 → 显示「暂无数据」，不显示 0%（0% 与"没数据"必须区分）
  const hasScore = Number.isFinite(score);
  const pct = hasScore ? Math.max(0, Math.min(100, Math.round(score))) : null;
  const cov = rdRatio(rd.coverage); // 分数有多少数据支撑（0~1；后端未给就不显示，不编数）
  const headline = pct === null
    ? `<span class="rd-score" style="font-size:18px;color:#5a5678;">暂无数据</span>`
    : `<span class="rd-score">${pct}%</span>
       <span class="rd-muted">就绪度${cov === null ? "" : `（数据覆盖 ${Math.round(cov * 100)}%）`}</span>`;
  const bar = pct === null
    ? `<div class="rd-track" role="img" aria-label="就绪度暂无数据"></div>`
    : `<div class="rd-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="目标岗位就绪度 ${pct}%"><i class="rd-fill" style="width:${pct}%"></i></div>`;
  const partCards = blocks.map((b) => {
    // 面试维度为 null 有确定语义：没有面试记录（不是 0 分），如实写出来
    const shown = b.value === null ? (b.key === "interviewDim" ? "无面试记录" : "暂无数据") : Math.round(b.value * 100) + "%";
    const frac = (b.numerator === null || b.denominator === null) ? "" : ` · ${rdNum(b.numerator, 0)}/${rdNum(b.denominator, 0)}`;
    return `<div class="rd-part">
      <div class="rd-part-name">${rdEsc(b.label)}</div>
      <div class="rd-part-val">${shown}</div>
      <div class="rd-muted">${rdEsc(b.key)}${frac}</div>
    </div>`;
  }).join("");
  const hist = Array.isArray(_rdState.history) ? _rdState.history.filter((h) => h && Number.isFinite(Number(h.score))) : [];
  const history = hist.length < 2 ? "" : `<div class="rd-muted" style="margin-top:8px;">近 ${hist.length} 天：${
    hist.slice(-14).map((h) => `${rdEsc(String(h.date ?? "").slice(5))} ${Math.round(Number(h.score))}%`).join(" · ")}</div>`;
  const formula = rdText(rd.formula, "");
  // 技术可见化 · 证据链：把"这个分数由哪些证据支撑"显式列出（数据来自 gaps.evidence，不新造）。
  // 之前 evidence 只在缺口列表里出现，用户看到 62% 却不知道分从哪来——产品化最缺的一环。
  const gapsAll = Array.isArray(_rdState.gaps) ? _rdState.gaps : [];
  const STATE_RANK = { weak: 0, unknown: 1, learning: 2, mastered: 3 };
  const pickFor = (pred, n = 3) => gapsAll.filter(pred)
    .slice()
    .sort((a, b) => (STATE_RANK[String(a?.state)] ?? 9) - (STATE_RANK[String(b?.state)] ?? 9))
    .slice(0, n);
  const evGroups = [
    ["岗位要求考点（掌握度分子）", pickFor((g) => Number(g?.need) === 1)],
    ["薄弱点（拉低分数的主因）", pickFor((g) => String(g?.state) === "weak")],
  ].filter(([, list]) => list && list.length);
  const evidenceHtml = evGroups.length ? `
    <details class="rd-evidence">
      <summary>📊 这分怎么来的（证据链）</summary>
      ${evGroups.map(([title, list]) => `
        <div class="rd-ev-group">
          <div class="rd-ev-title">${rdEsc(title)}</div>
          ${list.map((g) => `<div class="rd-ev-item">· ${rdEsc(rdText(g?.evidence, "无证据"))}</div>`).join("")}
        </div>`).join("")}
      <div class="rd-ev-foot">以上均来自题库/复习卡/知识库/薄弱点/面试记录的真实使用记录，非估算。</div>
    </details>` : "";
  box.innerHTML = `
    <div class="rd-score-line">${headline}</div>
    ${bar}
    <div class="rd-split">${partCards}</div>
    ${evidenceHtml}
    ${formula ? `<div class="rd-muted" style="margin-top:8px;">口径：${rdEsc(formula)}</div>` : ""}
    ${history}
    ${!hasParts ? `<div class="rd-muted" style="margin-top:4px;">三部分拆解缺失（后端未回传 parts，界面不自行编数）。</div>` : ""}`;
}
/** 缺口列表：priority 降序（后端已排则以它为准，这里再兜一层排序），weak 红标 + evidence */
function rdRenderGaps() {
  const box = rdEl("rd-gaps");
  if (!box) return;
  const all = Array.isArray(_rdState.gaps) ? _rdState.gaps.slice() : [];
  if (!all.length) {
    box.innerHTML = `<div class="rd-empty">暂无数据——还没有缺口记录（先在下面新增岗位并解析考点）。</div>`;
    return;
  }
  // priority 缺失按 -Infinity 排后面（不编造权重）；同分按考点名稳定排序，避免每次刷新顺序抖动
  all.sort((a, b) => {
    const pa = Number(a?.priority), pb = Number(b?.priority);
    const va = Number.isFinite(pa) ? pa : -Infinity, vb = Number.isFinite(pb) ? pb : -Infinity;
    if (vb !== va) return vb - va;
    return String(a?.point ?? "").localeCompare(String(b?.point ?? ""));
  });
  const shown = _rdState.showAllGaps ? all : all.slice(0, RD_GAP_LIMIT);
  const s = _rdState.summary || {};
  const chips = [
    `<span class="rd-chip rd-chip-plain">共 ${rdNum(s.total, 0)}</span>`,
    `<span class="rd-chip rd-chip-mastered">已掌握 ${rdNum(s.mastered, 0)}</span>`,
    `<span class="rd-chip rd-chip-weak">薄弱 ${rdNum(s.weak, 0)}</span>`,
  ].join(" ");
  const rows = shown.map((g) => {
    const state = String(g?.state ?? "").toLowerCase();
    const cls = state === "weak" ? "rd-chip-weak" : state === "mastered" ? "rd-chip-mastered"
      : state === "learning" ? "rd-chip-learning" : "rd-chip-unknown";
    const stateLabel = state === "weak" ? "薄弱" : state === "mastered" ? "已掌握"
      : state === "learning" ? "学习中" : state === "unknown" ? "无证据" : rdText(g?.state);
    const need = Number(g?.need) === 1 ? `<span class="rd-chip rd-chip-need">岗位要求</span>` : "";
    // dictMiss：词典未覆盖（与"无证据"是两件事——前者是归一化词典没这个词，后者是真没找到证据），如实标出来
    const miss = g?.dictMiss === true ? `<span class="rd-chip rd-chip-unknown" title="归一化词典未覆盖该考点，比对可能不准">词典未覆盖</span>` : "";
    // display 是后端给的人类可读原词，point 是归一化原子词；两个都显示（排查"匹配不上"时靠这个对照）
    const disp = rdText(g?.display, "");
    const pointLabel = disp && disp !== rdText(g?.point, "") ? `${disp}（${rdText(g?.point)}）` : rdText(g?.display ?? g?.point);
    return `<div class="rd-row">
      <span class="${cls}">${rdEsc(stateLabel)}</span>
      ${need}${miss}
      <span class="rd-row-main">
        <span class="rd-point">${rdEsc(pointLabel)}</span>
        ${g?.evidence ? `<div class="rd-evidence">依据：${rdEsc(String(g.evidence))}</div>` : `<div class="rd-evidence">依据：—（尚无证据）</div>`}
      </span>
      <span class="rd-prio">priority ${rdNum(g?.priority, 2)}</span>
    </div>`;
  }).join("");
  const more = all.length > RD_GAP_LIMIT
    ? `<button type="button" class="rd-btn" id="rd-gaps-toggle" style="margin-top:8px;">${_rdState.showAllGaps ? "收起" : `展开全部 ${all.length} 条`}</button>`
    : "";
  box.innerHTML = `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">${chips}</div>${rows}${more}`;
}
/** 候选题「纳入练习」：先采纳进题库（幂等），已纳入则直接深链到题目。 */
async function rdAdoptCandidate(candidateId, challengeId) {
  if (!candidateId) return;
  if (challengeId) {
    if (typeof gotoChallenge === "function") gotoChallenge(challengeId);
    else rdGoto("practice");
    return;
  }
  try {
    const r = await rdFetch("/api/candidates/adopt", { method: "POST", body: { candidateId } });
    if (!r.ok) { rdFormMsg("err", r.error || "纳入练习失败"); return; }
    const cid = r.json?.challengeId;
    rdFormMsg("ok", `已纳入题库：${cid || "完成"}——可到「专项练习」作答，结果会写回原岗位考点。`);
    await loadReadiness(true); // 重新拉一次，按钮变成「已纳入 · 去做题」
    if (cid && typeof gotoChallenge === "function") gotoChallenge(cid);
  } catch (e) { rdFormMsg("err", "纳入练习失败：" + rdText(e?.message, String(e))); }
}

/** 从岗位缺口生成候选题：题库匹配优先（判据取该题测试断言），无匹配自动拟写并标待核对。 */
async function rdGenerateCandidates(roleId) {
  if (!roleId) return;
  try {
    const r = await rdFetch("/api/candidates/generate-from-gaps", { method: "POST", body: { roleId } });
    if (!r.ok) { rdFormMsg("err", r.error || "生成候选题失败（先解析 JD 生成缺口）"); return; }
    const j = r.json || {};
    rdFormMsg("ok", `候选题已更新：新增 ${Number(j.created) || 0} 条，复用 ${Number(j.reused) || 0} 条`);
    await loadReadiness(true);
  } catch (e) { rdFormMsg("err", "生成候选题失败：" + rdText(e?.message, String(e))); }
}

/** 岗位缺口候选题：来源/原句/判据/待核对/纳入练习。依据不足的题不进可评分题库。 */
function rdRenderCandidates() {
  const box = rdEl("rd-candidates");
  if (!box) return;
  const roleId = String(_rdState.roleId || "");
  const genBtn = roleId
    ? `<button type="button" class="rd-btn" data-rd-gen-candidates="${rdEsc(roleId)}">⟳ 从岗位缺口生成候选题</button>`
    : "";
  const head = `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:6px 0 4px;">${genBtn}</div>`;
  const list = Array.isArray(_rdState.candidates) ? _rdState.candidates : [];
  if (!list.length) {
    box.innerHTML = `${head}<div class="rd-empty">暂无候选题——解析 JD 生成缺口后，点上方按钮从岗位缺口生成带来源与判据的候选题。</div>`;
    return;
  }
  box.innerHTML = head + list.map((c) => {
    const status = String(c.status || "pending");
    const pending = status === "pending";
    const srcLabel = { interview: "面经", bank: "题库", project: "项目证据", ai: "AI 拟写" }[String(c.sourceType)] || "未知来源";
    const source = c.sourceUrl
      ? (/^https?:\/\//i.test(String(c.sourceUrl))
        ? `<a href="${rdEsc(String(c.sourceUrl))}" target="_blank" rel="noopener">${rdEsc(String(c.sourceUrl)).slice(0, 60)}</a>`
        : rdEsc(String(c.sourceUrl)))
      : "—";
    const quote = c.sourceQuote ? `<div class="rd-evidence">相关原句：${rdEsc(String(c.sourceQuote)).slice(0, 140)}</div>` : "";
    const reason = c.reason ? `<div class="rd-evidence">纳入理由：${rdEsc(String(c.reason)).slice(0, 140)}</div>` : "";
    const criteria = Array.isArray(c.criteria) && c.criteria.length
      ? `<div class="rd-evidence">判据：${rdEsc(c.criteria.join("；")).slice(0, 160)}</div>` : "";
    const adopted = c.adoptedChallengeId;
    const btn = pending
      ? `<span class="rd-chip rd-chip-unknown" title="缺参考依据或评分判据，保留待人工核对">待核对</span>`
      : adopted
        ? `<button type="button" class="rd-btn" data-rd-adopt="${rdEsc(String(c.id))}" data-rd-challenge="${rdEsc(String(adopted))}">已纳入 · 去做题 ▸</button>`
        : `<button type="button" class="rd-btn rd-btn-primary" data-rd-adopt="${rdEsc(String(c.id))}">纳入练习 ▸</button>`;
    return `<div class="rd-row">
      <span class="rd-chip rd-chip-plain">${rdEsc(srcLabel)}</span>
      ${c.aiWritten ? `<span class="rd-chip rd-chip-unknown" title="问法由 AI 拟写">AI 拟写</span>` : ""}
      <span class="rd-row-main">
        <span class="rd-point">${rdEsc(rdText(c.display || c.point))}</span>
        <div class="rd-evidence">${rdEsc(rdText(c.question))}</div>
        ${quote}${reason}${criteria}
        <div class="rd-evidence">出处：${source}</div>
      </span>
      ${btn}
    </div>`;
  }).join("");
}

/**
 * 资源 → 可跳转 Tab（契约 ResourceSchema.type：challenge|card|paragraph|plan）。
 * 映射依据是"该资源在哪个 Tab 里能被消费"：题库题→专项练习、复习卡→复习、知识段落→知识库、清单条目→清单。
 * 目标 Tab 不存在（或本 Tab 自己）时返回 null → 调用方降级为只读展示（不给"点了没反应"的假入口）。
 */
const RD_RESOURCE_TAB = { challenge: "practice", card: "review", paragraph: "kb", plan: "study" };
function rdResourceTab(res) {
  if (!res || typeof res !== "object") return null;
  const t = String(res.type ?? "").trim().toLowerCase();
  // 兜底：type 认不出时，看资源里有没有字段恰好等于某个已存在 Tab 名（如 tab/route/kind）
  // ——契约漂移（后端改字段名）时不至于整块资源失去跳转能力
  const alias = rdFirst(res, ["tab", "route", "kind"]);
  const tab = RD_RESOURCE_TAB[t] || (rdTabExists(t) ? t : "") || (rdTabExists(alias) ? alias : "");
  if (!tab || !rdTabExists(tab)) return null;
  return { tab, id: rdText(res.id, "") === "—" ? "" : rdText(res.id) };
}
/** 时间戳（毫秒）→ 本地时间串；缺失给「—」（后端 generatedAt 是 Date.now() 数字） */
function rdTimeText(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "—";
  try { return new Date(n).toLocaleString("zh-CN"); } catch { return "—"; }
}

/** 今日行动清单：JD 原句 + 最近练习 + 用时 + resource 跳转 + 勾选完成；支持 15 分钟快捷选择高亮 */
function rdRenderToday() {
  const box = rdEl("rd-today");
  if (!box) return;
  const items = Array.isArray(_rdState.today) ? _rdState.today : [];
  if (!items.length) {
    box.innerHTML = `<div class="rd-empty">暂无数据——今日清单为空（岗位解析出考点后会自动生成）。</div>`;
    return;
  }
  // 15 分钟快捷选择：高亮 quickPick.item（按 point 匹配），并把它的说明放在清单顶部
  const qp = _rdState.quickPick && _rdState.quickPick.item ? _rdState.quickPick : null;
  const qpPoint = qp ? String(qp.item.point ?? "") : "";
  const qpHead = qp
    ? `<div class="rd-alert ${qp.fits ? "rd-alert-ok" : "rd-alert-warn"}" style="margin-bottom:8px;">⏱ ${rdEsc(qp.note)}${qp.item ? `<button type="button" class="rd-btn rd-btn-primary" style="min-height:24px;padding:2px 8px;margin-left:8px;" data-rd-start="${rdEsc(String(_rdState.today.findIndex((x) => String(x?.point) === qpPoint)))}">${qp.fits ? "做这件 ▸" : "先做一半 ▸"}</button>` : ""}</div>`
    : "";
  const rows = items.map((it, i) => {
    // 展示用 display（人类可读原词）优先，point 是归一化原子词（勾选完成请求要回传 point）
    const point = rdText(it?.point, "");
    const shown = rdText(it?.display, "") !== "—" ? rdText(it?.display) : rdText(point, `第 ${i + 1} 项`);
    const key = point || shown;
    const done = !!_rdState.pending[key]?.done || !!it?.done;      // it.done 是本地乐观状态（后端契约里没有该字段）
    const busy = !!_rdState.pending[key];
    const res = it?.resource && typeof it.resource === "object" ? it.resource : null;
    // 资源契约（readiness.ts ResourceSchema）：{type:"challenge"|"card"|"paragraph"|"plan", id, label}
    // → type 决定跳哪个 Tab（题库/复习卡/知识库/清单），label 是按钮文案（按钮带 id 便于回溯）
    const target = rdResourceTab(res);
    // 工单「按岗位备考」：未测（无任何练习证据）→ 明确标出；有题库题 → 按钮文案改「摸底」
    const untested = it?.recentPractice == null && String(it?.state) === "unknown";
    const probeLabel = untested && res?.type === "challenge" ? "摸底 ▸" : null;
    const cid = `rd-today-check-${i}`;
    return `<div class="rd-row"${qp && qpPoint === String(it?.point ?? "") ? ' style="outline:1px dashed rgba(31,107,63,.55);outline-offset:2px;"' : ""}>
      <span class="rd-check-label" style="align-self:flex-start;">
        <input type="checkbox" class="rd-check" id="${cid}" data-point="${rdEsc(key)}"${done ? " checked" : ""}${busy ? " disabled" : ""}
          aria-label="标记今日待办「${rdEsc(shown)}」"${busy ? ' aria-busy="true"' : ""} />
        <label for="${cid}" class="rd-muted" style="cursor:pointer;">${busy ? "提交中…" : done ? "已完成" : "打勾"}</label>
      </span>
      <span class="rd-row-main">
        <span class="rd-point"${done ? ' style="text-decoration:line-through;color:#5a5678;"' : ""}>${rdEsc(shown)}</span>
        ${untested ? `<span class="rd-badge" style="font-size:11px;color:#7a5a12;background:rgba(200,150,40,.16);border-radius:6px;padding:1px 6px;margin-left:6px;">未测</span>` : ""}
        ${Number(it?.minutes) > 0 ? `<span class="rd-muted" style="font-size:11px;margin-left:6px;">约 ${rdEsc(String(Math.round(Number(it.minutes))))} 分钟</span>` : ""}
        ${it?.quote ? `<div class="rd-evidence">JD 原句：「${rdEsc(String(it.quote))}」</div>` : ""}
        <div class="rd-evidence">最近练习：${it?.recentPractice ? rdEsc(String(it.recentPractice)) : "未测——还没有这道考点的练习记录，先摸个底"}</div>
        ${it?.action ? `<div class="rd-evidence">行动：${rdEsc(String(it.action))}</div>` : ""}
        <div class="rd-evidence">理由：${rdEsc(rdText(it?.reason, "—（后端未给出 reason）"))}</div>
        <div class="rd-evidence">资源：${
          res ? (target
            ? `<button type="button" class="rd-btn" style="min-height:24px;padding:2px 8px;" data-rd-goto="${rdEsc(target.tab)}" title="跳转到「${rdEsc(target.tab)}」Tab${target.id ? "，资源 " + rdEsc(target.id) : ""}${probeLabel ? "（摸底）" : ""}">${rdEsc(probeLabel || rdText(res.label, target.tab))}${target.id ? `（${rdEsc(target.id)}）` : ""} →</button>`
            : rdEsc(rdText(res.label, `资源 ${rdText(res.id)}`)))
            : "—（后端未给出资源）"}</div>
      </span>
    </div>`;
  }).join("");
  const at = rdTimeText(_rdState.generatedAt);
  box.innerHTML = `${qpHead}${at !== "—" ? `<div class="rd-muted">生成时间：${rdEsc(at)} · 共 ${items.length} 项</div>` : `<div class="rd-muted">共 ${items.length} 项</div>`}${rows}`;
}

// ============ 🎯 定点复测单题弹窗（春招迭代） ============
// 用户路径：复盘加入复测 → 学 → 隔天首页只推一题 → 闭卷作答 → 提交后才出评分依据与参考答案 → 已验证/继续待复测
const _rdRetest = { taskId: "", question: "", point: "" };

async function rdRetestFetch(path, method = "GET", body) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 20000) : null;
  try {
    const res = await fetch(API_BASE + path, {
      method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: ctl?.signal,
    });
    const j = await res.json().catch(() => null);
    if (!res.ok || j?.ok === false) throw new Error(j?.error || `HTTP ${res.status}`);
    return j;
  } finally { if (timer) clearTimeout(timer); }
}

/** 打开单题复测：题目来自 /api/retest/due（换问法版本），闭卷——不显示评分要点/参考答案 */
async function rdOpenRetest(taskId) {
  const ov = rdEl("retest-overlay");
  const body = rdEl("retest-body");
  if (!ov || !body || !taskId) return;
  _rdRetest.taskId = taskId;
  _rdRetest.point = "";
  body.innerHTML = `<div class="rd-muted">加载复测题…</div>`;
  ov.classList.remove("hidden");
  try {
    // 从 state 里找已拉取的题目（避免重复请求，且题目版本与首页一致）
    const item = (_rdState.retestTasks || []).find((t) => String(t?.id) === String(taskId));
    _rdRetest.point = rdText(item?.point, "") !== "—" ? rdText(item?.point, "") : "";
    const q = rdText(item?._question, "") !== "—" ? rdText(item?._question, "") : "";
    let question = q;
    if (!question) {
      const r = await rdRetestFetch("/api/retest/due?limit=20");
      const found = (r.questions || []).find((x) => String(x.taskId) === String(taskId));
      question = rdText(found?.question, `请回答：${rdText(item?.display, "该考点")}`);
      if (!_rdRetest.point) {
        const ft = (r.tasks || []).find((t) => String(t?.id) === String(taskId));
        _rdRetest.point = rdText(ft?.point, "") !== "—" ? rdText(ft?.point, "") : "";
      }
    }
    _rdRetest.question = question;
    const demoFlag = await rdRetestFetch("/api/retest/demo").catch(() => ({ demo: false }));
    const badge = rdEl("retest-badge");
    if (badge) badge.textContent = demoFlag.demo ? "⚠️ 演示数据：预置评分" : "闭卷作答 · 提交后才出结果";
    body.innerHTML = `
      <div class="rd-quiz-topic">${rdEsc(rdText(item?.display, "定点复测"))}</div>
      <div class="rd-quiz-q">${rdEsc(question)}</div>
      <div class="rd-muted" style="margin-top:10px;">凭记忆作答——提交前不会显示评分依据和参考答案。</div>
      <textarea class="rd-textarea" id="retest-answer" rows="6" placeholder="写下你的回答（要点式即可）…"></textarea>
      <div class="rd-quiz-actions" style="margin-top:10px;">
        <button type="button" class="rd-btn" id="retest-cancel">稍后再答</button>
        <button type="button" class="rd-btn rd-btn-primary" id="retest-submit">提交复测</button>
        <button type="button" class="rd-btn" id="retest-dismiss" title="关闭该考点复测任务，不再提醒">不再复测</button>
      </div>
      <div id="retest-result"></div>`;
  } catch (e) {
    body.innerHTML = `<div class="rd-alert rd-alert-warn">加载失败：${rdEsc(String(e?.message || e))}</div>`;
  }
}

/** 提交复测答案：生成 submission_id（幂等键）→ 后端判分 → 只在提交后展示依据与参考答案 */
async function rdSubmitRetest() {
  const answer = String(rdEl("retest-answer")?.value || "").trim();
  if (!answer) { rdFormMsg("warn", "先写点答案再提交——闭卷复测要的是你自己的表述。"); return; }
  // 防重复提交：只在评分中拦（结果已出后允许重评——新 submissionId 走新一次判定）
  if (rdEl("retest-submit")?.disabled) return;
  const btn = rdEl("retest-submit");
  if (btn) { btn.disabled = true; btn.textContent = "评分中…"; }
  const resultBox = rdEl("retest-result");
  if (resultBox) resultBox.innerHTML = `<div class="rd-muted" style="margin-top:10px;">正在逐条核对要点（超时保留答案，可重评）…</div>`;
  const submissionId = `rt_${_rdRetest.taskId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  try {
    const r = await rdRetestFetch("/api/retest/answer", "POST", {
      taskId: _rdRetest.taskId, submissionId, answer,
    });
    const res = r.result || {};
    const passed = !!res.passed;
    if (resultBox) resultBox.innerHTML = `
      <div class="rd-retest-result ${passed ? "pass" : "fail"}">
        <div class="rd-retest-verdict">${passed ? "✅ 已通过 · 记入已验证" : "❌ 仍有遗漏 · 安排下次复测"}</div>
        ${res.demo ? `<div class="rd-retest-demo">⚠️ 演示数据：以下为预置评分，未调用模型</div>` : ""}
        <div class="rd-retest-hits"><b>命中：</b>${rdEsc((res.hits || []).join("、") || "（无）")}</div>
        <div class="rd-retest-misses"><b>遗漏：</b>${rdEsc((res.misses || []).join("、") || "（无）")}</div>
        <div class="rd-retest-basis"><b>判定依据：</b>${rdEsc(rdText(res.basis, "—"))}</div>
        <div class="rd-retest-note">参考答案要点已随判定呈现——先对照自己的表述，再决定是否重评。</div>
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="rd-btn" id="retest-history">📜 查看作答记录</button>
          <button type="button" class="rd-btn" id="retest-deepdive">📎 查看原追问复盘</button>
        </div>
      </div>`;
    // 结果已出：按钮恢复可用（幂等：重复提交会返回已有结果），文案改"再答一次"便于重评
    if (btn) { btn.disabled = false; btn.textContent = "再答一次"; }
    _rdState.loaded = false; // 状态变了 → 首页重绘
    loadReadiness(true);
  } catch (e) {
    // 漏字段/超时：答案已落库，允许用相同 submissionId 重评
    if (btn) { btn.disabled = false; btn.textContent = "重新提交"; }
    if (resultBox) resultBox.innerHTML = `<div class="rd-alert rd-alert-warn">评分未完成（${rdEsc(String(e?.message || e))}）。答案已保留，点「重新提交」重评。</div>`;
  }
}

/** 查看当前复测任务的历史作答（/api/retest/detail）：答案、命中/遗漏、判定依据 */
async function rdLoadRetestHistory() {
  const taskId = _rdRetest.taskId;
  const box = rdEl("retest-result");
  if (!taskId || !box) return;
  try {
    const r = await rdRetestFetch(`/api/retest/detail?taskId=${encodeURIComponent(taskId)}`);
    if (r.ok === false) { rdFormMsg("err", r.error || "加载作答记录失败"); return; }
    const attempts = Array.isArray(r.attempts) ? r.attempts : [];
    const listHtml = attempts.length ? attempts.slice().reverse().map((a) => {
      let verdict = {};
      try { verdict = JSON.parse(String(a.verdict || "{}")); } catch { /* ignore */ }
      const status = a.passed === null || a.passed === undefined ? "待评分" : Number(a.passed) === 1 ? "通过" : "未通过";
      return `<div class="rd-evidence" style="margin-top:6px;">· ${rdEsc(rdTimeText(a.created_at))} · ${status} · 第 ${Number(a.variant ?? 0) + 1} 问法
        <div>作答：${rdEsc(String(a.answer || "").slice(0, 120))}</div>
        <div>命中：${rdEsc((verdict.hits || []).join("、") || "（无）")}；遗漏：${rdEsc((verdict.misses || []).join("、") || "（无）")}</div>
        <div>依据：${rdEsc(String(verdict.basis || "—").slice(0, 140))}</div>
      </div>`;
    }).join("") : '<div class="rd-muted">暂无历史作答记录。</div>';
    const old = rdEl("retest-history-box");
    if (old) old.remove();
    const div = document.createElement("div");
    div.id = "retest-history-box";
    div.innerHTML = `<div class="rd-muted" style="margin-top:8px;">共 ${attempts.length} 次作答记录</div>${listHtml}`;
    box.appendChild(div);
  } catch (e) { rdFormMsg("err", "加载作答记录失败：" + rdText(e?.message, String(e))); }
}

/** 回到项目追问复盘（/api/deepdive/back）：当前考点在「项目深挖训练」里的作答与证据引用 */
async function rdLoadRetestDeepdive() {
  const point = _rdRetest.point || "";
  const box = rdEl("retest-result");
  if (!point) { rdFormMsg("warn", "缺少考点信息，无法查询项目追问复盘"); return; }
  if (!box) return;
  try {
    const r = await rdRetestFetch(`/api/deepdive/back?topic=${encodeURIComponent(point)}`);
    if (r.ok === false) { rdFormMsg("err", r.error || "加载追问复盘失败"); return; }
    const items = Array.isArray(r.items) ? r.items : [];
    const html = items.length ? items.slice(0, 4).map((x) => {
      const refs = (Array.isArray(x.evidenceRefs) ? x.evidenceRefs : [])
        .map((e) => `${String(e.path || "")}:${Number(e.startLine) || 0}${e.endLine && e.endLine !== e.startLine ? "-" + e.endLine : ""}`).join("、");
      return `<div class="rd-evidence" style="margin-top:6px;">· 第 ${Number(x.layer ?? 0) + 1} 层：${rdEsc(String(x.question || "").slice(0, 100))}
        <div>作答：${rdEsc(String(x.answer || "（未作答）").slice(0, 100))}</div>
        <div>证据引用：${rdEsc(refs || "—")} · 状态：${rdEsc(String(x.state || ""))}</div>
      </div>`;
    }).join("") : '<div class="rd-muted">该考点暂无项目追问复盘（未在「项目深挖训练」练过）。</div>';
    const old = rdEl("retest-deepdive-box");
    if (old) old.remove();
    const div = document.createElement("div");
    div.id = "retest-deepdive-box";
    div.innerHTML = `<div class="rd-muted" style="margin-top:8px;">项目深挖追问复盘（${items.length} 条）</div>${html}`;
    box.appendChild(div);
  } catch (e) { rdFormMsg("err", "加载追问复盘失败：" + rdText(e?.message, String(e))); }
}

/** 关闭当前复测任务（不再提醒该考点） */
async function rdCloseRetestTask() {
  const taskId = _rdRetest.taskId;
  if (!taskId) return;
  try {
    const r = await rdRetestFetch("/api/retest/close", "POST", { taskId });
    if (r.ok === false) { rdFormMsg("err", r.error || "关闭复测任务失败"); return; }
    rdEl("retest-overlay")?.classList.add("hidden");
    rdFormMsg("ok", "已关闭该复测任务，不再提醒");
    _rdState.loaded = false;
    await loadReadiness(true);
  } catch (e) { rdFormMsg("err", "关闭复测失败：" + rdText(e?.message, String(e))); }
}

// ============ 🔁 到期抽查弹窗（服务型 P0-2） ============
// 旧形态：到期了要用户自己进「复习」Tab、自己点开、自己翻卡——223 张卡只复习了 50 次（22%）。
// 新形态：打开面板就告诉你有几张到期，点「现在抽查」直接弹窗问，答完自动 FSRS 排期。
const RD_QUIZ_BATCH = 5;                 // 一次抽查最多几张（超过就该分批，不制造压力）
const _rdQuiz = { cards: [], idx: 0, revealed: false, done: 0 };

/** 打开抽查（无到期卡时给可读提示，不静默无反应） */
function rdOpenQuiz() {
  const all = Array.isArray(_rdState.dueCards) ? _rdState.dueCards : [];
  if (!all.length) { rdFormMsg("warn", "今天没有到期的复习卡——到点了会自动提醒。"); return; }
  _rdQuiz.cards = all.slice(0, RD_QUIZ_BATCH);
  _rdQuiz.idx = 0; _rdQuiz.revealed = false; _rdQuiz.done = 0;
  rdRenderQuiz();
  rdEl("rd-quiz-overlay")?.classList.remove("hidden");
}

function rdCloseQuiz() {
  rdEl("rd-quiz-overlay")?.classList.add("hidden");
  // 抽查后到期数变了 → 刷新一次首页（用户能看到"今天还剩几件"）
  if (_rdQuiz.done > 0) loadReadiness(true);
}

/** 渲染当前这张卡：先问、再看答案、再自评（FSRS 0-3） */
function rdRenderQuiz() {
  const body = rdEl("rd-quiz-body");
  const prog = rdEl("rd-quiz-progress");
  if (!body) return;
  const c = _rdQuiz.cards[_rdQuiz.idx];
  if (!c) {
    const n = _rdQuiz.done;
    body.innerHTML = `<div class="rd-quiz-done">
      <div style="font-size:28px;">✅</div>
      <div style="margin-top:6px;font-weight:700;color:#2f2b4a;">抽查完成</div>
      <div class="rd-muted" style="margin-top:4px;">本次过了 ${n} 张，已按记忆强度排好下次时间。</div>
      <button type="button" class="rd-btn rd-btn-primary" id="rd-quiz-finish" style="margin-top:14px;">完成</button>
    </div>`;
    if (prog) prog.textContent = `已抽 ${n} 张`;
    return;
  }
  const topic = rdText(c?.topic, "") !== "—" ? rdText(c.topic) : "复习卡";
  const q = rdText(c?.question, "");
  const a = rdText(c?.answer, "");
  if (prog) prog.textContent = `第 ${_rdQuiz.idx + 1}/${_rdQuiz.cards.length} 张`;
  body.innerHTML = `
    <div class="rd-quiz-topic">${rdEsc(topic)}</div>
    <div class="rd-quiz-q">${rdEsc(q || "（这张卡没有存问题——先回忆「" + topic + "」的核心结论）")}</div>
    ${_rdQuiz.revealed
      ? `<div class="rd-quiz-a">${rdEsc(a || "（这张卡没有存答案——以你自己能讲清为准）")}</div>
         <div class="rd-muted" style="margin-top:10px;">刚才回忆得怎么样？</div>
         <div class="rd-quiz-actions">
           <button type="button" class="rd-btn" data-rd-grade="0">忘了</button>
           <button type="button" class="rd-btn" data-rd-grade="2">有点模糊</button>
           <button type="button" class="rd-btn rd-btn-primary" data-rd-grade="3">想起来了</button>
         </div>`
      : `<div class="rd-quiz-actions" style="margin-top:14px;">
           <button type="button" class="rd-btn rd-btn-primary" id="rd-quiz-reveal">看答案</button>
         </div>`}`;
}

/** 提交一张的自评（0=忘了 / 2=模糊 / 3=记得）→ FSRS 排期 → 下一张 */
async function rdGradeQuiz(rating) {
  const c = _rdQuiz.cards[_rdQuiz.idx];
  if (!c) return;
  const id = rdText(c?.id, "");
  try {
    if (id && id !== "—" && window.kanban?.reviewSubmit) await window.kanban.reviewSubmit(id, Number(rating));
  } catch { /* 提交失败不阻断抽查（下次还会到期） */ }
  _rdQuiz.done += 1;
  _rdQuiz.idx += 1;
  _rdQuiz.revealed = false;
  rdRenderQuiz();
}

/** 从 /api/review/due 响应里提取到期数（stats.due 优先，兼容裸数组）；失败/异常一律 0 */
function rdDueOf(resp) {
  try {
    if (!resp || !resp.ok) return 0;
    const j = resp.json || {};
    const n = Number(j?.stats?.due ?? (Array.isArray(j?.due) ? j.due.length : 0));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
/** 单独同步到期复习（空库分支用——那里不进 Promise.all） */
async function rdSyncDue() {
  try {
    const r = await rdFetch("/api/review/due");
    _rdState.dueCount = rdDueOf(r);
    _rdState.dueCards = r.ok && Array.isArray(r.json?.due) ? r.json.due : [];
  } catch { _rdState.dueCount = 0; _rdState.dueCards = []; }
}

/** 到期复测：与复习卡一样是全局任务，不依赖目标岗位——没设岗位时首页也要能看到 */
async function rdSyncRetest() {
  try {
    const r = await rdFetch("/api/retest/due?limit=1");
    _rdState.retestTasks = r.ok && Array.isArray(r.json?.tasks) ? r.json.tasks : [];
  } catch { _rdState.retestTasks = []; }
}

/**
 * 到点自动抽查（每天最多一次）。
 * 只在真的挂载了抽查弹窗时才自动弹；localStorage 不可用（隐私模式）就不弹——宁可不打扰，也不每次打开都弹。
 */
function rdMaybeAutoQuiz() {
  if (!rdEl("rd-quiz-overlay")) return;
  if ((Number(_rdState.dueCount) || 0) <= 0) return;
  try {
    const key = "mashiro.quizShown." + new Date().toLocaleDateString("zh-CN");
    if (localStorage.getItem(key) === "1") return;
    localStorage.setItem(key, "1");
  } catch { return; } // 隐私模式等拿不到 localStorage → 不自动弹（避免每次打开都弹）
  rdOpenQuiz();
}

// ============ 🎯 今天这 3 件事（服务型主视觉） ============
// 设计依据见 docs/功能审计-真实使用数据.md：管理型功能（清单/卡片/题库）全部 2-3 个月未使用，
// 因为都要求用户"进入功能 → 自己找"。这里改成"打开即 3 件事 + 一键开始"，把摩擦降到一次点击。
const RD_HERO_LIMIT = 3;

/**
 * 渲染首屏主视觉：到期复习（若有）+ 今日行动前 3 条。
 * 只读 _rdState，不发请求；点击走 #rd-wrap 的委托（data-rd-start）。
 */
function rdRenderHero() {
  const box = rdEl("rd-hero");
  if (!box) return;
  const items = Array.isArray(_rdState.today) ? _rdState.today.slice(0, RD_HERO_LIMIT) : [];
  const due = Number(_rdState.dueCount) || 0;
  const blocks = [];

  // 定点复测排最前：隔天换问法闭卷答过才记已验证——这是"真会了吗"的唯一证据
  const retest = Array.isArray(_rdState.retestTasks) ? _rdState.retestTasks.slice(0, 1) : [];
  for (const t of retest) {
    const title = rdText(t?.display, "") !== "—" ? rdText(t.display) : rdText(t?.point, "定点复测");
    // 手机短面试漏点转来的任务带 reason（哪几条判据没答到）：直接显示"漏在哪、下一步做什么"
    const why = rdText(t?.reason, "");
    const sub = why && why !== "—"
      ? `${rdEsc(why)} · 换个问法闭卷答一次（${rdEsc(rdText(t?.due_day, "今天到期"))}）`
      : `昨天说学的这个——换个问法闭卷答一次（${rdEsc(rdText(t?.due_day, "今天到期"))}）`;
    blocks.push(`<div class="rd-hero-row rd-hero-retest">
      <span class="rd-hero-no">🎯</span>
      <span class="rd-hero-main">
        <span class="rd-hero-title">复测：${rdEsc(title)}</span>
        <span class="rd-hero-sub">${sub}</span>
      </span>
      <button type="button" class="rd-btn rd-btn-primary rd-hero-go" data-rd-start="retest:${rdEsc(rdText(t?.id, ""))}">开始复测 ▸</button>
    </div>`);
  }

  // 到期复习永远排第一：遗忘曲线不复习就白学，且这是**唯一有明确时间压力**的动作
  if (due > 0) {
    blocks.push(`<div class="rd-hero-row rd-hero-due">
      <span class="rd-hero-no">🔁</span>
      <span class="rd-hero-main">
        <span class="rd-hero-title">复习 ${due} 张到期卡</span>
        <span class="rd-hero-sub">到期不复习会忘 · 约 ${Math.max(1, Math.round(due / 2))} 分钟</span>
      </span>
      <button type="button" class="rd-btn rd-btn-primary rd-hero-go" data-rd-start="review">现在抽查 ▸</button>
    </div>`);
  }

  const practice = _rdState.nextPractice;
  if (practice?.challengeId) {
    blocks.push(`<div class="rd-hero-row">
      <span class="rd-hero-main">
        <span class="rd-hero-title">${rdEsc(practice.title)}</span>
        <span class="rd-hero-sub">${rdEsc(practice.reason)} · 约 ${rdEsc(String(practice.minutes))} 分钟</span>
      </span>
      <button type="button" class="rd-btn rd-btn-primary rd-hero-go" data-rd-start="practice">开始练习</button>
    </div>`);
  }

  items.forEach((it, i) => {
    const point = rdText(it?.point, "");
    const shown = rdText(it?.display, "") !== "—" ? rdText(it?.display) : rdText(point, `第 ${i + 1} 项`);
    const res = it?.resource && typeof it.resource === "object" ? it.resource : null;
    const target = rdResourceTab(res);
    const reason = rdText(it?.reason, "");
    // 无可用资源时按钮仍可点：落到「专项练习」让用户自己挑，比 disabled 的"点了没反应"好
    const goHint = target ? `打开「${rdEsc(target.tab)}」` : "去专项练习挑一题";
    blocks.push(`<div class="rd-hero-row">
      <span class="rd-hero-no">${i + 1}</span>
      <span class="rd-hero-main">
        <span class="rd-hero-title">${rdEsc(shown)}</span>
        <span class="rd-hero-sub">${rdEsc(reason.length > 64 ? reason.slice(0, 64) + "…" : reason) || "岗位要求考点"}</span>
      </span>
      <button type="button" class="rd-btn rd-btn-primary rd-hero-go" data-rd-start="${i}" title="${goHint}">开始 ▸</button>
    </div>`);
  });

  if (!blocks.length) {
    box.innerHTML = `<div class="rd-empty">还没有可执行的行动——先选/建一个目标岗位并解析 JD，这里会自动出现今天该做的事。</div>`;
    return;
  }
  box.innerHTML = blocks.join("");
}

/**
 * 开始一件事（data-rd-start 的值：'review' 或今日行动下标）。
 * 深链能力复用现有实现：题目走 gotoChallenge（切 Tab + 加载 + 滚动 + 自动开编辑器），
 * 其余资源走 rdGoto（按 type 切 Tab）。都没有才落到专项练习。
 */
function rdStartItem(v) {
  const val = String(v);
  if (val === "practice") {
    const practice = _rdState.nextPractice;
    if (practice?.challengeId) void gotoChallenge(practice.challengeId, practice.mode);
    return;
  }
  if (val.startsWith("retest:")) {
    rdOpenRetest(val.slice(7));
    return;
  }
  if (val === "review") {
    // 服务型 P0：直接在首页弹窗抽查（不要求用户切到「复习」Tab 再自己找卡）
    rdOpenQuiz();
    return;
  }
  const idx = Number(v);
  const it = Number.isInteger(idx) && idx >= 0 ? _rdState.today[idx] : null;
  if (!it) return;
  const res = it?.resource && typeof it.resource === "object" ? it.resource : null;
  const type = String(res?.type ?? "").trim().toLowerCase();
  const resId = rdText(res?.id, "");
  if (type === "challenge" && resId && resId !== "—" && typeof gotoChallenge === "function") {
    // 题库题：直接打开该题的判题编辑器（最深的一跳）
    Promise.resolve(gotoChallenge(resId, res?.mode)).catch(() => { /* 打开失败不阻断，下面兜底 */ });
    return;
  }
  const target = rdResourceTab(res);
  if (target && typeof switchTab === "function") { switchTab(target.tab); return; }
  // 无资源/资源不可跳：去专项练习自己挑（给一条路，而不是死按钮）
  if (typeof switchTab === "function") switchTab("practice");
}

// ============ 数据加载 ============
/**
 * 目标 Tab 是否真实存在（决定资源能不能点：跳到一个不存在的 Tab 就是"点了没反应"）。
 * 判据只用 DOM 事实（section 容器 + 切换按钮），**不查 panel-core 的 TAB_LABELS 注册表**：
 * 本项目历史上踩过"注册表与 DOM 不同步 → 静默失效"的坑，以 DOM 为准最诚实；
 * 也避免为了读一个常量去改共享的 eslint 全局表。
 */
function rdTabExists(tab) {
  if (!tab || tab === RD_TAB) return false;
  return !!(document.getElementById("tab-" + tab) && document.querySelector(`.tab[data-tab="${tab}"]`));
}
/** 跳转到资源所在 Tab（目标不存在时 rdRenderToday 不会渲染成按钮，所以这里只需处理存在的情况） */
function rdGoto(tab) {
  if (!rdTabExists(tab)) { rdRenderError(`资源指向的「${rdText(tab)}」Tab 不存在，无法跳转`); return; }
  try { if (typeof switchTab === "function") switchTab(tab); }
  catch (e) { rdRenderError("跳转失败：" + rdText(e?.message, String(e))); }
}
/** 当前岗位的题目参数（roleId 为空时省略参数，由后端决定默认岗位） */
function rdQuery(extra = {}) {
  const q = new URLSearchParams();
  if (_rdState.roleId) q.set("roleId", _rdState.roleId);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? "?" + s : "";
}
function rdSetBusy(on) {
  _rdState.busy = !!on;
  for (const id of ["rd-refresh", "rd-add-role", "rd-extract", "rd-quick"]) {
    const b = rdEl(id);
    if (b) b.disabled = !!on;
  }
}
/** 表单区提示（保存/解析结果、degraded 显式提示都落在这里） */
function rdFormMsg(kind, text) {
  const box = rdEl("rd-form-msg");
  if (!box) return;
  box.innerHTML = text
    ? `<div class="rd-alert ${kind === "err" ? "rd-alert-err" : kind === "ok" ? "rd-alert-ok" : "rd-alert-warn"}" style="margin-top:8px;">${rdEsc(text)}</div>`
    : "";
}
function rdExtractHint(text) {
  const box = rdEl("rd-extract-hint");
  if (box) box.textContent = text || "";
}
/**
 * 加载全量数据（岗位列表 → 当前岗位的 缺口/今日/就绪度）——**接线主入口**（panel-core 的 switchTab 调它）。
 * 并发拉取但各自容错：单条失败只显示对应错误，不阻塞其它区块（AC8：三态都能渲染出进度条与清单）。
 * 幂等且**带缓存**：
 *   - 面板不在页面上 / 已有一轮在跑 → 直接返回（switchTab 与 tabchange 双入口不会双发请求）；
 *   - 已成功拉过且没被失效（`_rdState.loaded`）→ 重渲染缓存、不再打后端。
 *     这一条很重要：panel-core 的 switchTab **每次**切到本 Tab 都会调 loadReadiness()，
 *     没有缓存就会"每切一次打 4 个接口"（本面板是读多写少的视图，没必要）；
 *   - 用户点「🔄 刷新」或写入成功后缓存被置失效 → 传 force=true 强制重拉。
 * @param {boolean} force 跳过"已加载"缓存，强制重新请求
 */
let practiceRevision = 0;
window.addEventListener("practice-attempt-recorded", () => {
  practiceRevision += 1;
  _rdState.loaded = false;
});

let rdReflowDone = false;
let rdReflowInFlight = null;
/**
 * 联机评分回流。
 * - 首屏自动加载：每次页面生命周期只消费一次（避免切 Tab 反复打同步服务）；
 * - 用户点「🔄 刷新」：**强制再消费一次**——手机可能刚补传，窗口一直开着、页面没重载时
 *   不能只读缓存，否则"评分已到服务端、推荐却没变"（本轮修复的真实问题）。
 * - 并发去重：首屏与刷新同时触发时只发一个请求。
 * 失败不阻断就绪度渲染（未配置同步服务 → 静默，重启后可再试）。
 */
async function rdSyncReflow(force = false) {
  if (!force && rdReflowDone) return;
  if (rdReflowInFlight) return rdReflowInFlight;
  rdReflowDone = true;
  rdReflowInFlight = (async () => {
    try { await rdFetch("/api/sync/reflow", { method: "POST" }); } catch { /* 未配置同步服务 → 静默 */ }
    finally { rdReflowInFlight = null; }
  })();
  return rdReflowInFlight;
}

async function loadReadiness(force = false) {
  if (!rdHasMount()) return;                 // 面板不在页面上（Lead 未接线）→ 静默不做
  if (_rdState.loading) return;              // 去重：switchTab 与 tabchange 两个入口同时进来也只发一轮
  if (_rdState.loaded && !force) {           // 已加载且未失效 → 只重渲染，不重复请求
    rdRenderRoles(); rdRenderRecommend(); rdRenderReadiness(); rdRenderGaps(); rdRenderToday(); rdRenderHero();
    return;
  }
  _rdState.loading = true;
  _rdState.gen += 1;
  const gen = _rdState.gen;
  const startedAtPracticeRevision = practiceRevision;
  rdRenderError("");
  try {
    await rdSyncReflow(force);
    const [rolesR, practiceR] = await Promise.all([
      rdFetch("/api/readiness/roles"),
      rdFetch("/api/practice/next"),
    ]);
    if (gen !== _rdState.gen) return;
    _rdState.nextPractice = practiceR.ok ? practiceR.json?.practice ?? null : null;        // 过期响应丢弃（用户已切岗位/又刷新了一次）
    if (!rolesR.ok) {
      _rdState.roles = [];
      _rdState.recommended = [];
      rdRenderRoles();
      rdRenderRecommend();
      rdRenderError(rolesR.error);
      _rdState.candidates = [];
      rdRenderReadiness(); rdRenderGaps(); rdRenderCandidates(); rdRenderToday(); rdRenderHero(); // 空态也要渲染（不留"加载中…"）
      return;
    }
    const roles = Array.isArray(rolesR.json.roles) ? rolesR.json.roles : [];
    _rdState.roles = roles;
    // 推荐候选：优先用 /roles 出参里的 candidates（契约字段，来自 lib/job-match 的推荐岗位）；
    // 兼容 recommended 命名；两者都缺失时回落现有 /api/jobs/recommended
    // （回落失败静默——推荐只是便利入口，不该在错误槽里刷一条红字干扰主线）
    const recInline = Array.isArray(rolesR.json.candidates) ? rolesR.json.candidates
      : (Array.isArray(rolesR.json.recommended) ? rolesR.json.recommended : null);
    if (recInline) { _rdState.recommended = recInline; rdRenderRecommend(); }
    else {
      const recR = await rdFetch("/api/jobs/recommended");
      if (gen !== _rdState.gen) return;
      _rdState.recommended = recR.ok && Array.isArray(recR.json.recommended) ? recR.json.recommended : [];
      rdRenderRecommend();
    }
    const ids = roles.filter((r) => r && rdText(r.id, "") !== "").map((r) => String(r.id));
    if (!ids.includes(_rdState.roleId)) _rdState.roleId = ids[0] || ""; // 岗位被归档/首刷 → 落到第一条
    _rdState.role = roles.find((r) => String(r?.id) === _rdState.roleId) || null;
    rdRenderRoles();
    if (!roles.length) {
      // 空库：无目标岗位——不是错误，明确引导新增（AC8 的"可渲染"分支）
      _rdState.readiness = null; _rdState.history = []; _rdState.gaps = []; _rdState.summary = null; _rdState.today = []; _rdState.candidates = [];
      // 复习卡/到期复测是全局的（不依赖目标岗位）——即使还没设岗位，"今天该复习/复测"也成立
      await Promise.all([rdSyncDue(), rdSyncRetest()]);
      rdRenderReadiness(); rdRenderGaps(); rdRenderCandidates(); rdRenderToday(); rdRenderHero();
      const at = rdEl("rd-updated"); if (at) at.textContent = new Date().toLocaleTimeString("zh-CN") + " 更新";
      return;
    }
    const q = rdQuery();
    const errors = [];
    const [readyR, gapsR, todayR, dueR, retestR, candR] = await Promise.all([
      rdFetch("/api/readiness/readiness" + q),
      rdFetch("/api/readiness/gaps" + q),
      rdFetch("/api/readiness/today" + q + (q ? "&" : "?") + "limit=20"),
      // 到期复习数（服务型推送）：失败不影响就绪度主流程，静默降级为 0
      rdFetch("/api/review/due"),
      rdFetch("/api/retest/due?limit=1"),
      // 岗位缺口候选题（增强）：失败静默降级为空，不阻断主流程
      rdFetch("/api/candidates/list" + q),
    ]);
    if (gen !== _rdState.gen) return;
    _rdState.dueCount = rdDueOf(dueR);
    _rdState.dueCards = dueR.ok && Array.isArray(dueR.json?.due) ? dueR.json.due : [];
    _rdState.retestTasks = retestR.ok && Array.isArray(retestR.json?.tasks) ? retestR.json.tasks : [];
    _rdState.candidates = candR.ok && Array.isArray(candR.json?.candidates) ? candR.json.candidates : [];
    if (readyR.ok) {
      _rdState.readiness = readyR.json.readiness || null;
      _rdState.history = Array.isArray(readyR.json.history) ? readyR.json.history : [];
    } else { _rdState.readiness = null; _rdState.history = []; errors.push(readyR.error); }
    if (gapsR.ok) {
      _rdState.gaps = Array.isArray(gapsR.json.gaps) ? gapsR.json.gaps : [];
      _rdState.summary = gapsR.json.summary || null;
    } else { _rdState.gaps = []; _rdState.summary = null; errors.push(gapsR.error); }
    if (todayR.ok) {
      _rdState.today = Array.isArray(todayR.json.items) ? todayR.json.items : [];
      _rdState.generatedAt = todayR.json.generatedAt || "";
      // 全量重载（刷新/切岗位）会重拉清单 → 旧的 15 分钟高亮已过时，清掉（点「⏱」按钮重新生成）
      _rdState.quickPick = null;
    } else { _rdState.today = []; _rdState.generatedAt = ""; errors.push(todayR.error); }
    rdRenderReadiness(); rdRenderGaps(); rdRenderCandidates(); rdRenderToday(); rdRenderHero();
    rdRenderError(errors.join("；"));
    const at = rdEl("rd-updated");
    if (at) at.textContent = new Date().toLocaleTimeString("zh-CN") + " 更新";
    _rdState.loaded = errors.length === 0 && practiceRevision === startedAtPracticeRevision;
    rdMaybeAutoQuiz(); // 到点抽查：每天首次进入就绪度页、且有到期卡时主动弹一次
  } catch (e) {
    // 兜底：上面的 rdFetch 已吞掉错误，这里只防"渲染期异常"（绝不冒泡成未捕获错误 → 面板弹错误通知）
    if (gen === _rdState.gen) rdRenderError("加载就绪度失败：" + rdText(e?.message, String(e)));
  } finally {
    _rdState.loading = false;
  }
}

// ============ 交互动作 ============
/**
 * 「⏱ 只有 15 分钟」（工单「按岗位备考」）：
 * 带 minutes=15 重拉今日清单，服务端选预算内可执行的一项，前端高亮 + 顶部给结论。
 * 不改清单本身（items 原样回传）——选完仍能看到全量，只是把"现在就做这件"标出来。
 */
async function rdQuickPick() {
  if (_rdState.busy || !_rdState.roleId) return;
  rdSetBusy(true);
  try {
    const q = rdQuery();
    const r = await rdFetch("/api/readiness/today" + q + (q ? "&" : "?") + "limit=20&minutes=15");
    if (r.ok) {
      _rdState.today = Array.isArray(r.json.items) ? r.json.items : _rdState.today;
      _rdState.quickPick = r.json.quickPick && r.json.quickPick.item ? r.json.quickPick : null;
      rdRenderToday();
      if (!_rdState.quickPick) rdFormMsg("warn", "清单里没有可执行项（可能都已完成）——先做题/复习攒一条证据再回来。");
    } else {
      rdFormMsg("err", r.error || "15 分钟选择失败——稍后再试");
    }
  } catch (e) {
    rdFormMsg("err", "15 分钟选择失败：" + rdText(e?.message, String(e)));
  } finally {
    rdSetBusy(false);
  }
}

/** 新增目标岗位（company + title 必填；jdText 可选，后端留空也接受） */
async function rdAddRole() {
  if (_rdState.busy) return;
  const company = String(rdEl("rd-new-company")?.value || "").trim();
  const title = String(rdEl("rd-new-title")?.value || "").trim();
  const jdText = String(rdEl("rd-new-jd")?.value || "");
  if (!company || !title) { rdFormMsg("warn", "公司与岗位名都要填（JD 正文可以先留空，之后补）。"); return; }
  rdSetBusy(true);
  rdFormMsg("", "");
  try {
    const r = await rdFetch("/api/readiness/roles", {
      method: "POST",
      body: { company, title, jdText, ...(_rdState.sourceJobId ? { sourceJobId: _rdState.sourceJobId } : {}) },
    });
    if (!r.ok) { rdFormMsg("err", "保存失败：" + r.error); return; }
    const id = r.json?.role?.id;
    rdFormMsg("ok", `已保存：${company} · ${title}${rdText(id, "") ? "（id " + rdText(id) + "）" : ""}。下一步点「🧠 解析考点」。`);
    _rdState.roleId = rdText(id, "") || _rdState.roleId;   // 新岗位即选中（解析考点要它的 id）
    _rdState.loaded = false;
    await loadReadiness();
    // 表单**不清空**：用户常常先存岗位再补 JD，清空会让人重贴一遍（且 JD 正文是长文本，重贴成本高）
  } finally { rdSetBusy(false); }
}
/**
 * 解析 JD 考点（POST /api/readiness/extract）。
 * 降级硬要求（设计文档 §7.4）：degraded=true 时必须**显式**提示"规则抽取（LLM 不可用）：<reason>"——不得静默。
 */
async function rdExtract() {
  if (_rdState.busy) return;
  const roleId = _rdState.roleId;
  if (!roleId) { rdFormMsg("warn", "先保存一个目标岗位（或在上方下拉里选一个），再解析考点。"); return; }
  rdSetBusy(true);
  rdFormMsg("", "");
  const degradedBox = rdEl("rd-extract-degraded");
  if (degradedBox) degradedBox.innerHTML = "";
  rdExtractHint("解析中…（LLM 不可用时会自动退化为规则抽取）");
  try {
    const r = await rdFetch("/api/readiness/extract", { method: "POST", body: { roleId } });
    if (!r.ok) { rdFormMsg("err", "解析失败：" + r.error); rdExtractHint(""); return; }
    const pts = Array.isArray(r.json?.points) ? r.json.points : [];
    rdExtractHint(`解析完成：${pts.length} 个考点`);
    if (r.json?.degraded === true) {
      const reason = rdText(r.json?.reason, "未返回原因");
      if (degradedBox) {
        degradedBox.innerHTML = `<div class="rd-alert rd-alert-warn" role="status" style="margin-top:8px;">⚠️ 规则抽取（LLM 不可用）：${rdEsc(reason)}</div>
          <div class="rd-muted" style="margin-top:4px;">已用技能词表关键词匹配兜底，考点可能少于人工/LLM 抽取结果；补好 LLM 配置后重新点「解析考点」即可。</div>`;
      }
    }
    if (!pts.length) rdFormMsg("warn", "解析完成但没有得到考点——JD 正文可能太短，或词表未命中。");
    else rdFormMsg("ok", `已抽到 ${pts.length} 个考点，正在刷新缺口与今日清单…`);
    _rdState.loaded = false;
    await loadReadiness();
  } finally { rdSetBusy(false); }
}
/**
 * 勾选今日待办（乐观更新；失败回滚，绝不假装成功）。
 * 口径：勾选是"今日待办打勾"，不是"标记已掌握"——
 * `readiness_gaps.state` 由证据推导（judgePoint），不写它以免造出"没做也显示掌握"的假进度。
 * 数据链路审计 S2：后端已补 /api/readiness/today/complete（daily_action_log 按 role+point+day 落库），
 * 勾选真实持久化并纳入 gaps 缓存指纹；乐观更新/回滚逻辑保持，失败如实提示。
 */
async function rdToggleDone(point, checked, inputEl) {
  if (!point) return;
  _rdState.pending[point] = { done: checked };   // {done} 而非 true：重渲染时勾选态跟乐观值走
  // 先做本地乐观更新：点击立即有反馈，失败再回滚
  const it = _rdState.today.find((x) => rdText(x?.point, "") === point);
  if (it) it.done = checked;
  rdRenderToday(); rdRenderHero();
  try {
    const r = await rdFetch("/api/readiness/today/complete", { method: "POST", body: { point, done: checked, roleId: _rdState.roleId || undefined } });
    if (!r.ok) {
      if (it) it.done = !checked;                                 // 回滚
      rdFormMsg("err", "打勾未写入后端：" + r.error + "（界面已回滚，请重试）");
    } else {
      rdFormMsg("ok", checked ? `已记录今日行动：${point}` : `已取消今日行动：${point}`);
    }
  } finally {
    delete _rdState.pending[point];
    rdRenderToday(); rdRenderHero();
    if (inputEl && inputEl.isConnected && inputEl.disabled) inputEl.disabled = false;
  }
}
/** 岗位下拉切换（切换即重拉该岗位的缺口/今日/就绪度） */
function rdOnRoleChange(id) {
  _rdState.roleId = String(id || "");
  _rdState.loaded = false;
  _rdState.showAllGaps = false;
  rdFormMsg("", "");
  const box = rdEl("rd-extract-degraded"); if (box) box.innerHTML = "";
  rdExtractHint("");
  // 岗位名回填到表单（方便"在已有岗位上补 JD 再解析"）
  const role = (_rdState.roles || []).find((r) => String(r?.id) === _rdState.roleId);
  const c = rdEl("rd-new-company"), t = rdEl("rd-new-title");
  if (role && c && !c.value) c.value = rdText(role.company, "");
  if (role && t && !t.value) t.value = rdText(role.title, "");
  loadReadiness();
}

// ============ 事件绑定（挂载一次；用 data-* 委托避免重复 addEventListener） ============
let _rdBound = false;
function rdBind() {
  if (_rdBound) return;
  const wrap = rdEl("rd-wrap");
  if (!wrap) return;
  _rdBound = true;
  // 统一委托：动态重渲染的按钮/复选框不需要重新绑定（防"渲染一次绑一次"的监听泄漏）
  wrap.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const start = t.closest("[data-rd-start]");
    if (start) { rdStartItem(start.dataset.rdStart); return; }
    const goto = t.closest("[data-rd-goto]");
    if (goto) { rdGoto(goto.dataset.rdGoto); return; }
    const rec = t.closest("[data-rd-rec]");
    if (rec) { rdApplyRecommend(rec.dataset.rdRec); return; }
    const adopt = t.closest("[data-rd-adopt]");
    if (adopt) { void rdAdoptCandidate(adopt.dataset.rdAdopt, adopt.dataset.rdChallenge); return; }
    const genCand = t.closest("[data-rd-gen-candidates]");
    if (genCand) { void rdGenerateCandidates(genCand.dataset.rdGenCandidates); return; }
    if (t.closest("#rd-refresh")) { _rdState.loaded = false; loadReadiness(true); return; }
    if (t.closest("#rd-quick")) { rdQuickPick(); return; }
    if (t.closest("#rd-add-role")) { rdAddRole(); return; }
    if (t.closest("#rd-extract")) { rdExtract(); return; }
    if (t.closest("#rd-gaps-toggle")) { _rdState.showAllGaps = !_rdState.showAllGaps; rdRenderGaps(); return; }
  });
  // 定点复测弹窗事件（body 层，独立委托）
  const retestOv = rdEl("retest-overlay");
  if (retestOv && retestOv.dataset.bound !== "1") {
    retestOv.dataset.bound = "1";
    retestOv.addEventListener("click", (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t) return;
      if (t === retestOv || t.closest("#retest-close") || t.closest("#retest-cancel")) { retestOv.classList.add("hidden"); return; }
      if (t.closest("#retest-submit")) { rdSubmitRetest(); return; }
      if (t.closest("#retest-history")) { void rdLoadRetestHistory(); return; }
      if (t.closest("#retest-deepdive")) { void rdLoadRetestDeepdive(); return; }
      if (t.closest("#retest-dismiss")) { void rdCloseRetestTask(); return; }
    });
  }
  // 抽查弹窗事件（弹窗在 body 层、不在 wrap 内，所以不能靠上面的委托）。幂等：只绑一次。
  const quizOv = rdEl("rd-quiz-overlay");
  if (quizOv && quizOv.dataset.bound !== "1") {
    quizOv.dataset.bound = "1";
    quizOv.addEventListener("click", (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t) return;
      if (t === quizOv || t.closest("#rd-quiz-close")) { rdCloseQuiz(); return; }
      if (t.closest("#rd-quiz-reveal")) { _rdQuiz.revealed = true; rdRenderQuiz(); return; }
      if (t.closest("#rd-quiz-finish")) { rdCloseQuiz(); return; }
      const grade = t.closest("[data-rd-grade]");
      if (grade) { rdGradeQuiz(grade.dataset.rdGrade); return; }
    });
  }
  wrap.addEventListener("change", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    if (t.id === "rd-role-select") { rdOnRoleChange(t.value); return; }
    const point = t.dataset ? t.dataset.point : "";
    if (point !== undefined && point !== "" && t.classList?.contains("rd-check")) rdToggleDone(point, !!t.checked, t);
  });
}
/** 上电（幂等）：挂骨架 → 绑事件 → 若已经停在就绪度 Tab 就拉一次数据 */
function rdUp() {
  if (!rdHasMount()) return false;
  rdMount();
  rdBind();
  return true;
}

// ============ 自启动 + Tab 门控 ============
// 为什么自启动：Tab 接线（panel.html 的 section/按钮 + switchTab 分支）归 Lead，本文件不能被接线时序绑死——
// 面板一加载就尝试上电（DOMContentLoaded 已过就立刻试），并按 mianshi:tabchange 门控拉取（非当前 Tab 不发请求）。
(function rdAutoInit() {
  const boot = () => {
    try {
      const ok = rdUp();
      if (!ok) return;                                  // 还没挂上（Lead 未接线）——不报错，等 Lead 接线后由 switchTab 调 loadReadiness
      // 页面初始 Tab 就是「就绪度」时（Lead 把 readiness 设为默认或用户刷新停在它上面）立刻拉一次
      const active = document.querySelector(`.tab[data-tab="${RD_TAB}"]`)?.classList.contains("active")
        || rdEl(RD_PANEL_ID)?.classList.contains("active");
      if (active) { _rdState.active = true; loadReadiness(); }
    } catch (e) {
      // 自启动失败不得冒泡（否则 panel-core 的全局错误捕获会弹"面板错误"通知，把一个可选 Tab 的问题放大成全局告警）
      try { console.warn("[readiness] 面板自启动失败：", e?.message || e); } catch { /* ignore */ }
    }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();

// Tab 门控：切到「就绪度」→ 首次（或上次加载失败后）拉数据；切走 → 不再发请求（与 panel-rest 的轮询门控同一约定）
window.addEventListener("mianshi:tabchange", (e) => {
  const tab = e?.detail?.tab;
  if (tab !== RD_TAB) { _rdState.active = false; return; }
  _rdState.active = true;
  if (!rdUp()) return;
  if (!_rdState.loaded) loadReadiness();
  else { rdRenderRoles(); rdRenderRecommend(); rdRenderReadiness(); rdRenderGaps(); rdRenderToday(); rdRenderHero(); } // 已有数据：重新渲染（不重复打后端）
});

// ============ 对外入口（Lead 接线用；经典脚本共享全局，不导出模块） ============
// panel-core.js 的 switchTab("readiness") 只需要调用 window.loadReadiness()（等效裸调 loadReadiness()）。
// 其余函数一并暴露，便于后续扩展（如"从校招 Tab 直接把某岗位设为目标岗位"时复用 rdAddRole）+ 便于测试注入。
window.panelReadiness = {
  load: loadReadiness,          // 接线主入口：切到本 Tab 时调（内部有 loading 去重 + 首拉判定，可重复调）
  mount: rdUp,                  // 手动上电（挂骨架 + 绑事件）；自启动已调用过，重复调是幂等的
  state: _rdState,              // 只读观测用（测试断言 / 排查）
  hasMount: rdHasMount,         // 容器是否已就绪（Lead 可用它判断"面板是否真的挂上了"）
};
