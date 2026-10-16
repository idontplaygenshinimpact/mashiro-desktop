<!-- 🟢 Vue 版「就绪度」面板（迭代：目标岗位驱动的就绪度闭环） -->
<!-- 数据源：与原生 panel-readiness.js / React 版完全相同的 7 条 HTTP 路由（/api/readiness/*）——三态只换渲染层 -->
<!-- 🟢 Vue 特性：ref 响应式 + computed 派生（排序后的缺口/就绪度百分比只在依赖变化时重算）+ watch 侦听岗位切换 + onUnmounted 对称卸载 -->
<!-- 契约纪律（三态同一套）：字段全部可选链 + `??`，缺失渲染「—」/「暂无数据」，绝不让 undefined/NaN 进 DOM -->
<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
// 基址单一来源：复用渲染层统一 client 的 getApiBase（与另两态同源，不各自硬编码端口）。
// 本面板自己发请求的理由：需要"超时 + 可中断"（后端未接线时不能永远停在"加载中…"，卸载时要中断在途请求）。
import { getApiBase } from "../../../api-client.mjs";

const GAP_LIMIT = 30;      // 缺口首屏条数（超出给「展开全部」）
const TIMEOUT_MS = 12000;  // 请求超时兜底

const loading = ref(false);
const busy = ref(false);
const roles = ref([]);
const recommended = ref([]);   // 推荐候选岗位（/roles 出参的 recommended，缺失回落 /api/jobs/recommended）
const roleId = ref("");
const readiness = ref(null);
const historyRaw = ref([]);    // GET /readiness 的 history（近 14 天快照，用于趋势行）
const gaps = ref([]);
const summary = ref(null);
const today = ref([]);
const generatedAt = ref("");
const errs = ref([]);
const msg = ref("");
const msgKind = ref("");
const degraded = ref("");       // 非空 = extract 走了规则抽取（LLM 不可用），必须显式提示（设计文档 §7.4）
const updatedAt = ref("");
const showAll = ref(false);
const form = ref({ company: "", title: "", jd: "" });
const sourceJobId = ref("");   // 从推荐点进来时的来源岗位 id（保存时回传 sourceJobId，便于后端关联 job_posts）

const controllers = new Set();  // 在途请求句柄：onUnmounted 统一 abort（对称卸载）
const timers = new Set();       // 超时定时器：onUnmounted 统一 clear
let live = true;                // 卸载后不再写响应式状态
let gen = 0;                    // 请求代际：切岗位/刷新递增，过期响应丢弃

/** 数字字段 → 展示串（缺失是「—」，不是 "undefined"） */
function fmtNum(v, digits = 0) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n.toFixed(digits) : "—";
}
/** 比率 0..1 → 数字；缺失返回 null（调用方渲染「暂无数据」而不是 0%） */
function ratioOf(v) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}
/** 文本字段 → 展示串（空白/占位符统一「—」） */
function txt(v, placeholder = "—") {
  if (v === null || v === undefined) return placeholder;
  const s = String(v).trim();
  return !s || s === "undefined" || s === "null" || s === "None" ? placeholder : s;
}
/** 从 resource 里挑第一个可读字段（形状未定，容错但不编造） */
function meta(res, keys) {
  if (!res || typeof res !== "object") return "";
  for (const k of keys) {
    const v = res[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}
const STATE_CHIP = {
  weak: { label: "薄弱", color: "#a32020", bg: "rgba(200,60,60,.14)", bold: true },
  mastered: { label: "已掌握", color: "#1f6b3f", bg: "rgba(31,107,63,.14)", bold: false },
  learning: { label: "学习中", color: "#3a5bd5", bg: "rgba(58,91,213,.13)", bold: false },
  unknown: { label: "无证据", color: "#4a4763", bg: "rgba(90,86,120,.13)", bold: false },
};
const stateOf = (g) => {
  const s = String(g?.state ?? "").toLowerCase();
  return STATE_CHIP[s] || { label: txt(g?.state), color: "#4a4763", bg: "rgba(90,86,120,.13)", bold: false };
};
// 资源 → 可跳转 Tab：契约 ResourceSchema.type = challenge|card|paragraph|plan
// （题库题→专项练习、复习卡→复习、知识段落→知识库、清单条目→清单）
const RESOURCE_TAB = { challenge: "practice", card: "review", paragraph: "kb", plan: "study" };
/** 只认"已存在的 Tab"（section + 按钮都在），否则不给跳转入口（避免点了没反应） */
function tabExists(tab) {
  return !!(tab && tab !== "readiness" && document.getElementById("tab-" + tab));
}
function resourceTab(res) {
  if (!res || typeof res !== "object") return "";
  const t = String(res.type ?? "").trim().toLowerCase();
  const alias = meta(res, ["tab", "route", "kind"]);
  const tab = RESOURCE_TAB[t] || (tabExists(t) ? t : "") || (tabExists(alias) ? alias : "");
  return tabExists(tab) ? tab : "";
}
/** parts.<key> 契约：{value,numerator,denominator,weight,available,contribution,label}（不是裸数字） */
function partInfo(parts, key, fallbackLabel) {
  const p = parts && typeof parts[key] === "object" && parts[key] ? parts[key] : null;
  return {
    label: txt(p?.label, fallbackLabel),
    value: p ? ratioOf(p.value) : null,
    numerator: p?.numerator ?? null,
    denominator: p?.denominator ?? null,
  };
}
/** 毫秒时间戳 → 本地时间串（后端 generatedAt 是 Date.now() 数字） */
function timeText(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "—";
  try { return new Date(n).toLocaleString("zh-CN"); } catch { return "—"; }
}

/** 统一请求：超时 + 中断 + JSON 容错 + {ok:false,error} 也算失败；永不抛 */
async function call(path, { method = "GET", body } = {}) {
  const c = new AbortController();
  controllers.add(c);
  const timer = setTimeout(() => c.abort(), TIMEOUT_MS);
  timers.add(timer);
  try {
    const res = await fetch(getApiBase() + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: c.signal,
    });
    let j = null;
    try { j = await res.json(); } catch { /* 非 JSON 响应 → 下面按状态码报错 */ }
    if (!res.ok) return { ok: false, error: `${txt(j?.error ?? j?.message, `HTTP ${res.status}`)}（${path}）` };
    if (!j || typeof j !== "object") return { ok: false, error: `后端返回非 JSON 数据（${path}）` };
    if (j.ok === false) return { ok: false, error: txt(j.error ?? j.message, "后端返回 ok:false") + `（${path}）` };
    return { ok: true, json: j };
  } catch (e) {
    const aborted = e?.name === "AbortError";
    return { ok: false, error: aborted ? `请求超时（>${TIMEOUT_MS / 1000}s，后端可能未接线）：${path}` : `网络异常：${txt(e?.message, String(e))}（${path}）` };
  } finally {
    clearTimeout(timer);
    timers.delete(timer);
    controllers.delete(c);
  }
}

/** 拉一轮：岗位列表 → 当前岗位的 就绪度/缺口/今日（各自动容错，单条失败不阻塞其它区块） */
async function load(wantRoleId) {
  gen += 1;
  const my = gen;
  loading.value = true;
  const collected = [];
  try {
    const rolesR = await call("/api/readiness/roles");
    if (!live || my !== gen) return; // 卸载 / 已被更新的一轮取代 → 丢弃
    if (!rolesR.ok) {
      roles.value = [];
      recommended.value = [];
      errs.value = [rolesR.error];
      readiness.value = null; historyRaw.value = []; gaps.value = []; summary.value = null; today.value = []; generatedAt.value = "";
      return;
    }
    const all = Array.isArray(rolesR.json.roles) ? rolesR.json.roles : [];
    roles.value = all.filter((r) => r && txt(r.id, "") !== "");
    // 推荐候选：优先用 /roles 出参里的 recommended（api-dev 新增）；缺失时回落现有 /api/jobs/recommended
    // （回落失败静默：推荐只是便利入口，不该往红字错误槽里塞干扰项）
    const recInline = Array.isArray(rolesR.json.candidates) ? rolesR.json.candidates : (Array.isArray(rolesR.json.recommended) ? rolesR.json.recommended : null);
    if (recInline) recommended.value = recInline;
    else {
      const recR = await call("/api/jobs/recommended");
      if (!live || my !== gen) return;
      recommended.value = recR.ok && Array.isArray(recR.json.recommended) ? recR.json.recommended : [];
    }
    let rid = String(wantRoleId ?? roleId.value ?? "");
    if (!roles.value.some((r) => String(r.id) === rid)) rid = roles.value[0] ? String(roles.value[0].id) : "";
    roleId.value = rid;
    updatedAt.value = new Date().toLocaleTimeString("zh-CN");
    if (!rid) { readiness.value = null; historyRaw.value = []; gaps.value = []; summary.value = null; today.value = []; generatedAt.value = ""; errs.value = []; return; }
    const q = "?roleId=" + encodeURIComponent(rid);
    const [readyR, gapsR, todayR] = await Promise.all([
      call("/api/readiness/readiness" + q),
      call("/api/readiness/gaps" + q),
      call("/api/readiness/today" + q + "&limit=20"),
    ]);
    if (!live || my !== gen) return;
    readiness.value = readyR.ok ? (readyR.json.readiness ?? null) : null;
    historyRaw.value = readyR.ok && Array.isArray(readyR.json.history) ? readyR.json.history : [];
    gaps.value = gapsR.ok && Array.isArray(gapsR.json.gaps) ? gapsR.json.gaps : [];
    summary.value = gapsR.ok ? (gapsR.json.summary ?? null) : null;
    today.value = todayR.ok && Array.isArray(todayR.json.items) ? todayR.json.items : [];
    generatedAt.value = todayR.ok ? String(todayR.json.generatedAt ?? "") : "";
    if (!readyR.ok) collected.push(readyR.error);
    if (!gapsR.ok) collected.push(gapsR.error);
    if (!todayR.ok) collected.push(todayR.error);
    errs.value = collected;
  } finally {
    if (live && my === gen) loading.value = false;
  }
}
onMounted(() => load());
// 🟢 Vue 特色：watch 侦听岗位切换 → 自动重拉该岗位的数据（下拉 @change 只改状态，取数逻辑收敛在一处）
watch(roleId, (nv, ov) => {
  if (nv && nv !== ov) { showAll.value = false; msg.value = ""; degraded.value = ""; load(nv); }
});

/** 新增目标岗位 */
async function addRole() {
  if (busy.value) return;
  const company = String(form.value.company || "").trim();
  const title = String(form.value.title || "").trim();
  if (!company || !title) { msgKind.value = "warn"; msg.value = "公司与岗位名都要填（JD 正文可以先留空，之后补）。"; return; }
  busy.value = true; msg.value = ""; msgKind.value = "";
  try {
    const r = await call("/api/readiness/roles", { method: "POST", body: { company, title, jdText: form.value.jd, ...(sourceJobId.value ? { sourceJobId: sourceJobId.value } : {}) } });
    if (!live) return;
    if (!r.ok) { msgKind.value = "err"; msg.value = "保存失败：" + r.error; return; }
    const id = txt(r.json?.role?.id, "");
    msgKind.value = "ok";
    msg.value = `已保存：${company} · ${title}。下一步点「🧠 解析考点」。`;
    await load(id || roleId.value);
  } finally { if (live) busy.value = false; }
}

/** 解析 JD 考点：degraded=true 时必须显式提示"规则抽取（LLM 不可用）：<reason>"（硬要求，不得静默） */
async function extract() {
  if (busy.value) return;
  if (!roleId.value) { msgKind.value = "warn"; msg.value = "先保存一个目标岗位（或在上方下拉里选一个），再解析考点。"; return; }
  busy.value = true; msg.value = ""; msgKind.value = ""; degraded.value = "";
  try {
    const r = await call("/api/readiness/extract", { method: "POST", body: { roleId: roleId.value } });
    if (!live) return;
    if (!r.ok) { msgKind.value = "err"; msg.value = "解析失败：" + r.error; return; }
    const pts = Array.isArray(r.json?.points) ? r.json.points : [];
    degraded.value = r.json?.degraded === true ? txt(r.json?.reason, "未返回原因") : "";
    msgKind.value = pts.length ? "ok" : "warn";
    msg.value = pts.length ? `已抽到 ${pts.length} 个考点，正在刷新缺口与今日清单…` : "解析完成但没有得到考点——JD 正文可能太短，或词表未命中。";
    await load(roleId.value);
  } finally { if (live) busy.value = false; }
}

/**
 * 打勾今日待办（乐观更新；失败回滚，绝不假装成功）。
 * 口径（Lead 裁决）：勾选是**纯本地**的"今日待办打勾"，不是"标记已掌握"——gaps.state 由证据推导
 * （lib/readiness.ts 的 judgePoint），没有可写字段，写它会造出"没做也显示掌握"的假进度。
 * 仍尝试 POST /api/readiness/today/complete：本轮后端未提供该路由 → 返回可读错误并回滚；
 * 将来补上该路由（含每日归档）时，这段乐观更新/回滚逻辑无需改动即可生效。
 */
async function toggleDone(item, checked) {
  const key = txt(item?.point, "");
  if (!key) return;
  const target = today.value.find((x) => txt(x?.point, "") === key);
  if (target) target.done = checked;                       // 乐观更新（ref 数组元素可变，模板立即反映）
  const r = await call("/api/readiness/today/complete", { method: "POST", body: { point: key, done: checked, roleId: roleId.value || undefined } });
  if (!live) return;
  if (!r.ok) {
    if (target) target.done = !checked;                    // 回滚
    msgKind.value = "err"; msg.value = "打勾未写入后端：" + r.error + "（界面已回滚——本轮后端未提供该路由，勾选只在本地有效）";
  } else { msgKind.value = "ok"; msg.value = checked ? `已打勾（本地）：${key}` : `已取消打勾：${key}`; }
}

/** 资源跳转：只在目标 Tab 真实存在时给入口（跳转前再校验一次，防"Tab 不存在"静默无效） */
function goto(tab) {
  if (!document.getElementById("tab-" + tab)) { msgKind.value = "warn"; msg.value = `资源指向的「${txt(tab)}」Tab 不存在，无法跳转。`; return; }
  try { window.switchTab?.(tab); } catch (e) { msgKind.value = "err"; msg.value = "跳转失败：" + txt(e?.message, String(e)); }
}

// 🟢 computed 缓存：只在依赖变化时重算
const gapsSorted = computed(() => {
  const all = Array.isArray(gaps.value) ? gaps.value.slice() : [];
  all.sort((a, b) => {
    const pa = Number(a?.priority), pb = Number(b?.priority);
    const va = Number.isFinite(pa) ? pa : -Infinity, vb = Number.isFinite(pb) ? pb : -Infinity;
    return vb !== va ? vb - va : String(a?.point ?? "").localeCompare(String(b?.point ?? ""));
  });
  return all;
});
const gapsShown = computed(() => (showAll.value ? gapsSorted.value : gapsSorted.value.slice(0, GAP_LIMIT)));
const progress = computed(() => {
  const parts = readiness.value?.parts && typeof readiness.value.parts === "object" ? readiness.value.parts : {};
  const blocks = [
    partInfo(parts, "jdCoverage", "JD 覆盖"),
    partInfo(parts, "interviewDim", "面试维度"),
    partInfo(parts, "weakCleared", "薄弱点清零"),
  ];
  const score = Number(readiness.value?.score);
  // score 为 null（或缺失）＝三块全无数据 → 「暂无数据」，不显示 0%（0% 与"没数据"必须区分）
  const pct = Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null;
  return { pct, blocks, hasParts: blocks.some((b) => b.value !== null), coverage: ratioOf(readiness.value?.coverage) };
});
const history = computed(() => (Array.isArray(historyRaw.value) ? historyRaw.value.filter((h) => h && Number.isFinite(Number(h.score))) : []));
/** 推荐候选 → 预填表单（只预填，不静默新建目标岗位：静默写入会凭空多一条岗位，且名称可能与真实岗位有出入） */
function applyRecommend(r) {
  if (!r) return;
  const jd = txt(r.jdText ?? r.jd_text, "");
  form.value.company = txt(r.company, "") === "—" ? "" : txt(r.company, "");
  form.value.title = txt(r.title, "") === "—" ? "" : txt(r.title, "");
  form.value.jd = jd === "—" ? "" : jd;
  // 记住来源岗位 id：保存时回传 sourceJobId（契约 CreateRoleInput 支持），后端可据此关联 job_posts
  sourceJobId.value = txt(r.id, "") === "—" ? "" : txt(r.id);
  msgKind.value = "warn";
  msg.value = jd === "—"
    ? `已预填「${txt(r.company)} · ${txt(r.title)}」——该岗位在库里没有 JD 正文，请手动粘贴后再保存+解析考点。`
    : `已预填「${txt(r.company)} · ${txt(r.title)}」（含 JD 正文）——确认无误后点「💾 保存岗位」。`;
}
/** 缺口行展示名：display（人类可读原词）优先，与 point（归一化原子词）不同时两个都显示 */
function pointLabel(g) {
  const disp = txt(g?.display, "");
  const point = txt(g?.point, "");
  return disp !== "—" && disp !== point ? `${disp}（${point}）` : txt(g?.display ?? g?.point);
}
/** 今日清单行的展示名与请求键：display 用于展示，point（归一化词）是勾选完成请求要回传的键 */
const todayLabel = (it, i) => (txt(it?.display, "") !== "—" ? txt(it.display) : txt(it?.point, `第 ${i + 1} 项`));
const todayKey = (it, i) => txt(it?.point, "") || todayLabel(it, i);

// 对称卸载：中断在途请求 + 清超时定时器（Vue 的响应式订阅由框架自己回收，这里只管请求与定时器）
onUnmounted(() => {
  live = false;
  gen += 1;
  for (const c of controllers) { try { c.abort(); } catch { /* 已结束 */ } }
  controllers.clear();
  for (const t of timers) clearTimeout(t);
  timers.clear();
});
</script>

<template>
  <div class="rdu-wrap">
    <!-- 顶部：目标岗位选择器 + 刷新 -->
    <div class="rdu-card">
      <div class="rdu-toolbar">
        <span class="rdu-field">
          <label class="rdu-label" for="rdv-role">🎯 目标岗位</label>
          <select id="rdv-role" class="rdu-input" style="min-width:220px" aria-label="选择目标岗位" :disabled="!roles.length" v-model="roleId">
            <option v-if="!roles.length" value="">（暂无目标岗位）</option>
            <option v-for="r in roles" :key="r.id" :value="String(r.id)">
              {{ [txt(r.company, ""), txt(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）" }}{{ Number.isFinite(Number(r.pointCount)) ? `（${Number(r.pointCount)} 考点）` : "" }}{{ ratioOf(r.readiness) === null ? "" : ` · 就绪 ${Math.round(ratioOf(r.readiness) * 100)}%` }}
            </option>
          </select>
        </span>
        <button type="button" class="rdu-btn" :disabled="loading" @click="load(roleId)">{{ loading ? "刷新中…" : "🔄 刷新" }}</button>
        <span v-if="updatedAt" class="rdu-muted">{{ updatedAt }} 更新</span>
      </div>
      <!-- 推荐候选（"从推荐里选一个设为目标"）：点一下把公司/岗位/JD 预填到下面表单 -->
      <div v-if="recommended.length" style="margin-top:8px">
        <div class="rdu-muted" style="margin-bottom:4px">💡 推荐候选（点一下把公司/岗位/JD 预填到下面的新增表单，确认后再保存）：</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button v-for="(r, i) in recommended.filter((x) => x && (txt(x.company, '') !== '—' || txt(x.title, '') !== '—')).slice(0, 5)" :key="String(r?.id ?? i)"
                  type="button" class="rdu-btn" :title="`预填到下方新增表单：${[txt(r.company, ''), txt(r.title, '')].filter(Boolean).join(' · ') || '（未命名岗位）'}`"
                  @click="applyRecommend(r)">
            {{ [txt(r.company, ""), txt(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）" }}{{ (r?.score ?? r?.match ?? r?.matchScore ?? "") === "" ? "" : ` · 匹配 ${r?.score ?? r?.match ?? r?.matchScore}` }}
          </button>
        </div>
      </div>
      <div v-if="errs.length" class="rdu-alert rdu-alert-err" role="alert" aria-live="polite">
        ⚠️ {{ errs.join("；") }}
        <div class="rdu-muted">若后端就绪度路由尚未接线，这条提示属预期现象；接线后点「🔄 刷新」重试。</div>
      </div>
    </div>

    <!-- 就绪度：百分比 + 三部分拆解（缺数据「暂无数据」，不是 0%） -->
    <div class="rdu-card">
      <b class="rdu-title">📈 就绪度</b>
      <div v-if="!readiness" class="rdu-empty">暂无数据——选/建一个目标岗位并解析 JD 后，这里显示就绪度。</div>
      <template v-else>
        <div class="rdu-score-line">
          <template v-if="progress.pct === null"><span class="rdu-nodata">暂无数据</span></template>
          <template v-else>
            <span class="rdu-score">{{ progress.pct }}%</span>
            <span class="rdu-muted">就绪度{{ progress.coverage === null ? "" : `（数据覆盖 ${Math.round(progress.coverage * 100)}%）` }}</span>
          </template>
        </div>
        <div class="rdu-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"
             :aria-valuenow="progress.pct === null ? undefined : progress.pct"
             :aria-label="progress.pct === null ? '就绪度暂无数据' : `目标岗位就绪度 ${progress.pct}%`">
          <i v-if="progress.pct !== null" class="rdu-fill" :style="{ width: progress.pct + '%' }"></i>
        </div>
        <div class="rdu-split">
          <div v-for="b in progress.blocks" :key="b.label" class="rdu-part">
            <div class="rdu-muted">{{ b.label }}</div>
            <!-- 面试维度为 null 有确定语义：没有面试记录（不是 0 分），如实写出来 -->
            <div class="rdu-part-val">{{ b.value === null ? (/面试|interview/i.test(b.label) ? "无面试记录" : "暂无数据") : Math.round(b.value * 100) + "%" }}</div>
            <div class="rdu-muted">{{ b.numerator === null || b.denominator === null ? "" : `${fmtNum(b.numerator, 0)}/${fmtNum(b.denominator, 0)}` }}</div>
          </div>
        </div>
        <div v-if="history.length >= 2" class="rdu-muted" style="margin-top:8px">
          近 {{ history.length }} 天：{{ history.slice(-14).map((h) => `${txt(String(h.date ?? "").slice(5))} ${Math.round(Number(h.score))}%`).join(" · ") }}
        </div>
        <div v-if="!progress.hasParts" class="rdu-muted" style="margin-top:6px">三部分拆解缺失（后端未回传 parts，界面不自行编数）。</div>
        <div v-if="txt(readiness.formula, '') !== '—'" class="rdu-muted" style="margin-top:8px">口径：{{ txt(readiness.formula) }}</div>
      </template>
    </div>

    <!-- 缺口列表：priority 降序 + weak 红标 + evidence -->
    <div class="rdu-card">
      <b class="rdu-title">🧩 缺口（按 priority 降序 · weak 红标）</b>
      <div v-if="!gapsSorted.length" class="rdu-empty">暂无数据——还没有缺口记录（先在下面新增岗位并解析考点）。</div>
      <template v-else>
        <div class="rdu-chips">
          <span class="rdu-chip" style="color:#5d48b8;background:rgba(255,255,255,.85);border:1px solid rgba(109,79,216,.25)">共 {{ fmtNum(summary?.total, 0) }}</span>
          <span class="rdu-chip" style="color:#1f6b3f;background:rgba(31,107,63,.14)">已掌握 {{ fmtNum(summary?.mastered, 0) }}</span>
          <span class="rdu-chip" style="color:#a32020;background:rgba(200,60,60,.14)">薄弱 {{ fmtNum(summary?.weak, 0) }}</span>
        </div>
        <div v-for="(g, i) in gapsShown" :key="txt(g?.point, '') + '#' + i" class="rdu-row">
          <span class="rdu-chip" :style="{ color: stateOf(g).color, background: stateOf(g).bg, fontWeight: stateOf(g).bold ? 700 : 400 }">{{ stateOf(g).label }}</span>
          <span v-if="Number(g?.need) === 1" class="rdu-chip" style="color:#5d48b8;background:rgba(138,90,220,.12)">岗位要求</span>
          <!-- dictMiss：归一化词典未覆盖（与"无证据"是两件事），如实标出来 -->
          <span v-if="g?.dictMiss === true" class="rdu-chip" style="color:#4a4763;background:rgba(90,86,120,.13)" title="归一化词典未覆盖该考点，比对可能不准">词典未覆盖</span>
          <span class="rdu-row-main">
            <!-- display 是后端给的人类可读原词，point 是归一化原子词（排查"匹配不上"时靠这个对照） -->
            <span class="rdu-point">{{ pointLabel(g) }}</span>
            <div class="rdu-evidence">{{ g?.evidence ? `依据：${String(g.evidence)}` : "依据：—（尚无证据）" }}</div>
          </span>
          <span class="rdu-prio">priority {{ fmtNum(g?.priority, 2) }}</span>
        </div>
        <button v-if="gapsSorted.length > GAP_LIMIT" type="button" class="rdu-btn" style="margin-top:8px" @click="showAll = !showAll">
          {{ showAll ? "收起" : `展开全部 ${gapsSorted.length} 条` }}
        </button>
      </template>
    </div>

    <!-- 今日行动清单：reason + resource + 打勾（本地待办，不是"已掌握"） -->
    <div class="rdu-card">
      <b class="rdu-title">✅ 今日行动清单</b>
      <!-- 诚实性说明（Lead 裁决口径）：不给"没做也显示掌握"的假进度——勾选只在本地 -->
      <div class="rdu-muted" style="margin-top:4px">勾选仅标记今日待办（本地，刷新/重启不保留）；真正完成请去做题或复习，就绪度会随证据自动更新。</div>
      <div v-if="!today.length" class="rdu-empty">暂无数据——今日清单为空（岗位解析出考点后会自动生成）。</div>
      <template v-else>
        <div class="rdu-muted">{{ timeText(generatedAt) !== "—" ? `生成时间：${timeText(generatedAt)} · ` : "" }}共 {{ today.length }} 项</div>
        <div v-for="(it, i) in today" :key="todayKey(it, i) + '#' + i" class="rdu-row">
          <input :id="`rdv-today-${i}`" type="checkbox" class="rdu-check" :checked="!!it?.done"
                 :aria-label="`标记今日待办「${todayLabel(it, i)}」`" @change="toggleDone(it, $event.target.checked)" />
          <span class="rdu-row-main">
            <label :for="`rdv-today-${i}`" class="rdu-point" :class="{ 'rdu-done': !!it?.done }">{{ todayLabel(it, i) }}</label>
            <div v-if="it?.action" class="rdu-evidence">行动：{{ String(it.action) }}</div>
            <div class="rdu-evidence">理由：{{ txt(it?.reason, "—（后端未给出 reason）") }}</div>
            <div class="rdu-evidence">
              资源：
              <template v-if="it?.resource && typeof it.resource === 'object'">
                <button v-if="resourceTab(it.resource)" type="button" class="rdu-btn rdu-btn-mini"
                        :title="`跳转到「${resourceTab(it.resource)}」Tab${txt(it.resource.id, '') === '—' ? '' : '，资源 ' + txt(it.resource.id)}`"
                        @click="goto(resourceTab(it.resource))">
                  {{ txt(it.resource.label, resourceTab(it.resource)) }}{{ txt(it.resource.id, "") === "—" ? "" : `（${txt(it.resource.id)}）` }} →
                </button>
                <template v-else>{{ txt(it.resource.label, `资源 ${txt(it.resource.id)}`) }}</template>
              </template>
              <template v-else>—（后端未给出资源）</template>
            </div>
          </span>
        </div>
      </template>
    </div>

    <!-- 新增岗位 + 解析考点 -->
    <div class="rdu-card">
      <b class="rdu-title">➕ 新增目标岗位</b>
      <div class="rdu-muted" style="margin-top:4px">粘贴 JD 正文后先「保存岗位」，再点「解析考点」（解析走 LLM，失败会退化为规则抽取并如实告知）。</div>
      <div class="rdu-form-grid">
        <span class="rdu-field">
          <label class="rdu-label" for="rdv-company">公司</label>
          <input id="rdv-company" class="rdu-input" v-model="form.company" placeholder="如：字节跳动" aria-label="公司名称" />
        </span>
        <span class="rdu-field">
          <label class="rdu-label" for="rdv-title">岗位名</label>
          <input id="rdv-title" class="rdu-input" v-model="form.title" placeholder="如：前端开发工程师" aria-label="岗位名称" />
        </span>
      </div>
      <label class="rdu-label" for="rdv-jd">JD 正文</label>
      <textarea id="rdv-jd" class="rdu-input rdu-textarea" v-model="form.jd" aria-label="JD 正文" placeholder="把招聘网站的 JD 全文粘进来（越完整，抽出的考点越准）"></textarea>
      <div class="rdu-toolbar" style="margin-top:8px">
        <button type="button" class="rdu-btn rdu-btn-primary" :disabled="busy" @click="addRole">💾 保存岗位</button>
        <button type="button" class="rdu-btn" :disabled="busy" @click="extract">🧠 解析考点</button>
        <span v-if="busy" class="rdu-muted">提交中…</span>
      </div>
      <!-- 降级必须显式提示：规则抽取（LLM 不可用）：<reason> -->
      <div v-if="degraded" class="rdu-alert rdu-alert-warn" role="status">
        ⚠️ 规则抽取（LLM 不可用）：{{ degraded }}
        <div class="rdu-muted">已用技能词表关键词匹配兜底，考点可能少于人工/LLM 抽取结果；补好 LLM 配置后重新点「解析考点」即可。</div>
      </div>
      <div v-if="msg" class="rdu-alert" role="status" aria-live="polite"
           :class="msgKind === 'err' ? 'rdu-alert-err' : msgKind === 'ok' ? 'rdu-alert-ok' : 'rdu-alert-warn'">{{ msg }}</div>
    </div>

    <div class="rdu-muted">🟢 Vue 特性：ref + computed 响应式派生（排序/百分比只在依赖变化时重算）+ watch 侦听岗位切换 + onUnmounted 中断在途请求</div>
  </div>
</template>

<!-- 样式内联在本文件（scoped）：不改共享的 panel.css（那是 Lead 的写入范围），三态也各有自己的样式表口径 -->
<style scoped>
.rdu-wrap { display: flex; flex-direction: column; gap: 10px; padding: 12px; font-size: 13px; color: #2d2a45; }
.rdu-card { background: linear-gradient(135deg, rgba(109,79,216,.08), rgba(109,79,216,.03)); border: 1px solid rgba(109,79,216,.18); border-radius: 10px; padding: 12px; }
.rdu-title { font-size: 13px; font-weight: 700; color: #2d2a45; }
.rdu-muted { font-size: 11px; color: #5a5678; }
.rdu-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
.rdu-field { display: flex; flex-direction: column; gap: 3px; }
.rdu-label { font-size: 11px; color: #5a5678; display: block; }
.rdu-input { background: rgba(255,255,255,.9); color: #2d2a45; border: 1px solid rgba(109,79,216,.25); border-radius: 6px; padding: 7px 10px; font-size: 12px; min-height: 32px; font-family: inherit; }
.rdu-textarea { width: 100%; min-height: 96px; line-height: 1.6; resize: vertical; }
.rdu-input:focus-visible, .rdu-btn:focus-visible { outline: 2px solid rgba(109,79,216,.55); outline-offset: 1px; }
.rdu-btn { min-height: 32px; min-width: 44px; background: rgba(255,255,255,.85); color: #5d48b8; border: 1px solid rgba(109,79,216,.25); border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 12px; }
.rdu-btn:hover { background: rgba(109,79,216,.12); }
.rdu-btn:disabled { opacity: .55; cursor: not-allowed; }
.rdu-btn-primary { background: linear-gradient(135deg,#8a5adc,#6d4fd8); color: #fff; border: none; font-weight: 700; }
.rdu-btn-mini { min-height: 24px; padding: 2px 8px; }
.rdu-score-line { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin: 6px 0 4px; }
.rdu-score { font-size: 30px; font-weight: 700; color: #6d4fd8; }
.rdu-nodata { font-size: 18px; color: #5a5678; }
.rdu-chip { display: inline-block; border-radius: 4px; padding: 1px 7px; font-size: 11px; white-space: nowrap; }
.rdu-chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
.rdu-track { position: relative; height: 10px; border-radius: 5px; background: rgba(109,79,216,.10); overflow: hidden; margin: 4px 0 8px; }
.rdu-fill { display: block; height: 100%; background: linear-gradient(90deg,#8a5adc,#6d4fd8); }
.rdu-split { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
.rdu-part { background: rgba(255,255,255,.72); border: 1px solid rgba(109,79,216,.14); border-radius: 8px; padding: 8px 10px; }
.rdu-part-val { font-size: 16px; font-weight: 700; color: #2d2a45; }
.rdu-row { display: flex; gap: 8px; align-items: flex-start; background: rgba(109,79,216,.05); border: 1px solid rgba(109,79,216,.16); border-radius: 8px; padding: 8px 10px; margin-top: 6px; }
.rdu-row:hover { background: rgba(109,79,216,.09); }
.rdu-row-main { flex: 1; min-width: 0; }
.rdu-point { font-weight: 700; color: #2d2a45; word-break: break-word; cursor: pointer; }
.rdu-done { text-decoration: line-through; color: #5a5678; }
.rdu-evidence { font-size: 11px; color: #4a4763; margin-top: 3px; word-break: break-word; }
.rdu-prio { font-size: 11px; color: #5a5678; white-space: nowrap; }
.rdu-check { width: 22px; height: 22px; margin: 2px 2px 0 0; accent-color: #6d4fd8; flex: none; cursor: pointer; }
.rdu-alert { border-radius: 8px; padding: 8px 10px; font-size: 12px; line-height: 1.6; margin-top: 8px; }
.rdu-alert-warn { background: rgba(200,150,40,.16); color: #7a5a12; border: 1px solid rgba(200,150,40,.4); }
.rdu-alert-err { background: rgba(200,60,60,.12); color: #8f2f2f; border: 1px solid rgba(200,60,60,.35); }
.rdu-alert-ok { background: rgba(31,107,63,.12); color: #1f6b3f; border: 1px solid rgba(31,107,63,.3); }
.rdu-empty { color: #5a5678; font-size: 12px; padding: 10px 0; text-align: center; }
.rdu-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px; margin: 8px 0; }
</style>

