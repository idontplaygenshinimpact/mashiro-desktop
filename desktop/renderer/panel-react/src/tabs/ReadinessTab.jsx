// ⚛️ React 版「就绪度」面板（迭代：目标岗位驱动的就绪度闭环）
// 数据源：与原生版 panel-readiness.js 完全相同的 7 条 HTTP 路由（/api/readiness/*）——
// 三态换渲染层不换业务层，接口口径必须一致（原生/React/Vue 谁都不能自己造字段）。
// ⚛️ React 特性：useReducer 状态机（load/roles/chunk/err/busy）+ useMemo 派生（排序后的缺口/就绪度百分比）
//   + 双向卸载对称（AbortController 中断在途请求 + 卸载后不再 setState）。
// 契约纪律（与原生版同一套，别各写各的）：字段全部可选链 + `??`，缺失渲染「—」或「暂无数据」，
// 绝不让 undefined/NaN/[object Object] 进 DOM（面板脏字面量护栏会查）。
import { useEffect, useMemo, useReducer, useRef } from "react";
// 基址单一来源：复用渲染层统一 client 的 getApiBase（与原生面板 API_BASE 同源，不各自硬编码 8899）。
// 为什么不用 api()：本面板需要**超时 + 可中断**（后端未接线时不能永远停在"加载中…"，
// 卸载时要能中断在途请求），api() 的选项里没有 signal；其超时/中断能力由下面 rdCall 补齐，
// 基址仍走 getApiBase() —— 端口解析口径与另两态完全一致。
import { getApiBase } from "../../../api-client.mjs";

const GAP_LIMIT = 30;   // 缺口首屏条数（超出给「展开全部」）
const TIMEOUT_MS = 12000; // 请求超时兜底：后端未接线时不会永远停在"加载中…"

/** 数字字段 → 展示串（缺失是「—」，不是 "undefined"） */
function num(v, digits = 0) {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n.toFixed(digits) : "—";
}
/** 比率 0..1 → 百分比数字；缺失返回 null（调用方渲染「暂无数据」而不是 0%） */
function ratio(v) {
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
  weak: { label: "薄弱", color: "#a32020", bg: "rgba(200,60,60,.14)" },
  mastered: { label: "已掌握", color: "#1f6b3f", bg: "rgba(31,107,63,.14)" },
  learning: { label: "学习中", color: "#3a5bd5", bg: "rgba(58,91,213,.13)" },
  unknown: { label: "无证据", color: "#4a4763", bg: "rgba(90,86,120,.13)" },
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
    value: p ? ratio(p.value) : null,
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

function reducer(st, act) {
  switch (act.type) {
    case "start": return { ...st, loading: true, gen: act.gen };
    case "roles": return { ...st, roles: act.roles, roleId: act.roleId, role: act.role, updatedAt: act.at };
    case "rec": return { ...st, recommended: act.recommended };
    case "chunk": return { ...st, readiness: act.readiness, history: act.history ?? st.history, gaps: act.gaps, summary: act.summary, today: act.today, generatedAt: act.generatedAt };
    // 勾选完成只改某一项的 done：不做整块 chunk 覆盖（否则"乐观更新 → 回滚"会把这期间刷出来的新数据冲掉）
    case "done": return { ...st, today: st.today.map((x) => (txt(x?.point, "") === act.point ? { ...x, done: act.done } : x)) };
    case "errs": return { ...st, errs: act.errs };
    case "loaded": return { ...st, loading: false, loaded: act.loaded };
    case "busy": return { ...st, busy: act.busy };
    case "gone": return { ...st, readiness: null, history: [], gaps: [], summary: null, today: [], generatedAt: "", errs: [] };
    case "msg": return { ...st, msg: act.msg, msgKind: act.kind, degraded: act.degraded ?? st.degraded };
    case "degraded": return { ...st, degraded: act.degraded };
    default: return st;
  }
}

export function ReadinessTab() {
  const [st, dispatch] = useReducer(reducer, {
    gen: 0, loading: false, loaded: false, busy: false,
    roles: [], roleId: "", role: null, recommended: [],
    readiness: null, history: [], gaps: [], summary: null, today: [], generatedAt: "",
    errs: [], msg: "", msgKind: "", degraded: null, updatedAt: "", showAll: false,
  });
  // 表单受控输入（公司/岗位/JD）：React 的受控组件天然对称卸载，不需要命令式清理
  const [form, setForm] = useReducer((s, p) => ({ ...s, ...p }), { company: "", title: "", jd: "" });
  const [showAll, setShowAll] = useReducer((_s, v) => v, false);
  const alive = useRef(true);          // 卸载后不再 setState（React 18 已不报警，但状态机不该被死组件污染）
  const ctl = useRef(null);            // 在途请求的中断句柄（对称卸载：卸载即 abort）
  const timers = useRef([]);           // 超时定时器：卸载时逐个清理（对称卸载）
  const genRef = useRef(0);            // 请求代际：切岗位/刷新时递增，过期响应丢弃（防旧数据覆盖新选择）
  const roleIdRef = useRef("");        // 当前岗位 id 的即时值（异步回调里 st 可能是旧闭包，用 ref 取最新）
  const sourceJobRef = useRef("");     // 从推荐点进来时的来源岗位 id（保存时回传 sourceJobId）

  useEffect(() => () => {
    alive.current = false;
    ctl.current?.abort();
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  }, []);

  /** 统一请求（基址来自 getApiBase）：超时 + 中断 + JSON 容错 + 把 {ok:false,error} 也当失败；永不抛 */
  async function call(path, { method = "GET", body } = {}) {
    const c = new AbortController();
    ctl.current = c;
    const timer = setTimeout(() => c.abort(), TIMEOUT_MS);
    timers.current.push(timer);
    try {
      const res = await fetch(getApiBase() + path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: c.signal,
      });
      let j = null;
      try { j = await res.json(); } catch { /* 非 JSON 响应（网关错误页等）→ 下面按状态码报错 */ }
      if (!res.ok) return { ok: false, error: `${txt(j?.error ?? j?.message, `HTTP ${res.status}`)}（${path}）` };
      if (!j || typeof j !== "object") return { ok: false, error: `后端返回非 JSON 数据（${path}）` };
      if (j.ok === false) return { ok: false, error: txt(j.error ?? j.message, "后端返回 ok:false") + `（${path}）` };
      return { ok: true, json: j };
    } catch (e) {
      const aborted = e?.name === "AbortError";
      return { ok: false, error: aborted ? `请求超时（>${TIMEOUT_MS / 1000}s，后端可能未接线）：${path}` : `网络异常：${txt(e?.message, String(e))}（${path}）` };
    } finally {
      clearTimeout(timer);
      timers.current = timers.current.filter((t) => t !== timer);
    }
  }

  /** 拉一轮：岗位列表 → 当前岗位的 就绪度/缺口/今日（各自动容错，单条失败不阻塞其它区块） */
  async function load(roleId) {
    genRef.current += 1;
    const gen = genRef.current;
    dispatch({ type: "start", gen });
    const errs = [];
    const rolesR = await call("/api/readiness/roles");
    if (!alive.current || gen !== genRef.current) return; // 卸载 / 已被更新的一轮取代 → 丢弃
    if (!rolesR.ok) {
      dispatch({ type: "errs", errs: [rolesR.error] });
      dispatch({ type: "gone" });
      dispatch({ type: "loaded", loaded: false });
      return;
    }
    if (!rolesR.ok) {
      dispatch({ type: "errs", errs: [rolesR.error] });
      dispatch({ type: "rec", recommended: [] });
      dispatch({ type: "gone" });
      dispatch({ type: "loaded", loaded: false });
      return;
    }
    const roles = Array.isArray(rolesR.json.roles) ? rolesR.json.roles : [];
    // 推荐候选：优先用 /roles 出参里的 candidates（契约字段，来自 lib/job-match 的推荐岗位）；
    // 兼容 recommended 命名；两者都缺失时回落现有 /api/jobs/recommended。
    // 回落失败静默——推荐只是便利入口，不该往红字错误槽里塞干扰项。
    const recInline = Array.isArray(rolesR.json.candidates) ? rolesR.json.candidates
      : (Array.isArray(rolesR.json.recommended) ? rolesR.json.recommended : null);
    if (recInline) dispatch({ type: "rec", recommended: recInline });
    else {
      const recR = await call("/api/jobs/recommended");
      if (!alive.current || gen !== genRef.current) return;
      dispatch({ type: "rec", recommended: recR.ok && Array.isArray(recR.json.recommended) ? recR.json.recommended : [] });
    }
    const usable = roles.filter((r) => r && txt(r.id, "") !== "");
    let rid = String(roleId ?? roleIdRef.current ?? "");
    if (!usable.some((r) => String(r.id) === rid)) rid = usable[0] ? String(usable[0].id) : "";
    const role = usable.find((r) => String(r.id) === rid) || null;
    roleIdRef.current = rid; // 同步"当前岗位"，后续 addRole/extract 用 ref 取最新值（不依赖旧闭包）
    dispatch({ type: "roles", roles, roleId: rid, role, at: new Date().toLocaleTimeString("zh-CN") });
    if (!usable.length) { dispatch({ type: "gone" }); dispatch({ type: "loaded", loaded: true }); return; }
    const q = "?roleId=" + encodeURIComponent(rid);
    const [readyR, gapsR, todayR] = await Promise.all([
      call("/api/readiness/readiness" + q),
      call("/api/readiness/gaps" + q),
      call("/api/readiness/today" + q + "&limit=20"),
    ]);
    if (!alive.current || gen !== genRef.current) return; // 同上：过期响应丢弃
    if (!readyR.ok) errs.push(readyR.error);
    if (!gapsR.ok) errs.push(gapsR.error);
    if (!todayR.ok) errs.push(todayR.error);
    dispatch({
      type: "chunk",
      readiness: readyR.ok ? (readyR.json.readiness ?? null) : null,
      history: readyR.ok && Array.isArray(readyR.json.history) ? readyR.json.history : [],
      gaps: gapsR.ok && Array.isArray(gapsR.json.gaps) ? gapsR.json.gaps : [],
      summary: gapsR.ok ? (gapsR.json.summary ?? null) : null,
      today: todayR.ok && Array.isArray(todayR.json.items) ? todayR.json.items : [],
      generatedAt: todayR.ok ? String(todayR.json.generatedAt ?? "") : "",
    });
    dispatch({ type: "errs", errs });
    dispatch({ type: "loaded", loaded: errs.length === 0 });
  }
  useEffect(() => { load(); /* 首屏挂载即拉（本组件只在就绪度 Tab 挂载 JSDOM/真机都一样） */ }, []);

  // ⚛️ useMemo：缺口排序与就绪度派生只在依赖变化时重算（长列表每帧重排会拖慢交互）
  const gapsSorted = useMemo(() => {
    const all = Array.isArray(st.gaps) ? st.gaps.slice() : [];
    all.sort((a, b) => {
      const pa = Number(a?.priority), pb = Number(b?.priority);
      const va = Number.isFinite(pa) ? pa : -Infinity, vb = Number.isFinite(pb) ? pb : -Infinity;
      return vb !== va ? vb - va : String(a?.point ?? "").localeCompare(String(b?.point ?? ""));
    });
    return all;
  }, [st.gaps]);
  const progress = useMemo(() => {
    const parts = st.readiness?.parts && typeof st.readiness.parts === "object" ? st.readiness.parts : {};
    const blocks = [
      partInfo(parts, "jdCoverage", "JD 覆盖"),
      partInfo(parts, "interviewDim", "面试维度"),
      partInfo(parts, "weakCleared", "薄弱点清零"),
    ];
    const score = Number(st.readiness?.score);
    // score 为 null（或缺失）＝三块全无数据 → 「暂无数据」，不显示 0%（0% 与"没数据"必须区分）
    const pct = Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null;
    return { pct, blocks, hasParts: blocks.some((b) => b.value !== null), coverage: ratio(st.readiness?.coverage) };
  }, [st.readiness]);
  const history = useMemo(() => (Array.isArray(st.history) ? st.history.filter((h) => h && Number.isFinite(Number(h.score))) : []), [st.history]);

  /** 推荐候选 → 预填表单（只预填，不静默新建目标岗位：静默写入会凭空多一条岗位，且名称可能与真实岗位有出入） */
  function applyRecommend(r) {
    if (!r) return;
    const jd = txt(r.jdText ?? r.jd_text, "");
    setForm({ company: txt(r.company, "") === "—" ? "" : txt(r.company, ""), title: txt(r.title, "") === "—" ? "" : txt(r.title, ""), jd: jd === "—" ? "" : jd });
    // 记住来源岗位 id：保存时回传 sourceJobId（契约 CreateRoleInput 支持），后端可据此关联 job_posts
    sourceJobRef.current = txt(r.id, "") === "—" ? "" : txt(r.id);
    dispatch({
      type: "msg", kind: "warn",
      msg: jd === "—"
        ? `已预填「${txt(r.company)} · ${txt(r.title)}」——该岗位在库里没有 JD 正文，请手动粘贴后再保存+解析考点。`
        : `已预填「${txt(r.company)} · ${txt(r.title)}」（含 JD 正文）——确认无误后点「💾 保存岗位」。`,
    });
  }

  async function addRole() {
    if (st.busy) return;
    const company = form.company.trim(), title = form.title.trim();
    if (!company || !title) { dispatch({ type: "msg", kind: "warn", msg: "公司与岗位名都要填（JD 正文可以先留空，之后补）。" }); return; }
    dispatch({ type: "busy", busy: true });
    dispatch({ type: "msg", kind: "", msg: "" });
    try {
      const r = await call("/api/readiness/roles", {
        method: "POST",
        body: { company, title, jdText: form.jd, ...(sourceJobRef.current ? { sourceJobId: sourceJobRef.current } : {}) },
      });
      if (!alive.current) return;
      if (!r.ok) { dispatch({ type: "msg", kind: "err", msg: "保存失败：" + r.error }); return; }
      const id = r.json?.role?.id;
      dispatch({ type: "msg", kind: "ok", msg: `已保存：${company} · ${title}。下一步点「🧠 解析考点」。` });
      await load(txt(id, "") || roleIdRef.current);
    } finally { if (alive.current) dispatch({ type: "busy", busy: false }); }
  }

  /** 解析 JD 考点：degraded=true 时必须显式提示"规则抽取（LLM 不可用）：<reason>"（设计文档 §7.4 硬要求） */
  async function extract() {
    if (st.busy) return;
    const roleId = roleIdRef.current;
    if (!roleId) { dispatch({ type: "msg", kind: "warn", msg: "先保存一个目标岗位（或在上方下拉里选一个），再解析考点。" }); return; }
    dispatch({ type: "busy", busy: true });
    dispatch({ type: "msg", kind: "", msg: "" });
    dispatch({ type: "degraded", degraded: null });
    try {
      const r = await call("/api/readiness/extract", { method: "POST", body: { roleId } });
      if (!alive.current) return;
      if (!r.ok) { dispatch({ type: "msg", kind: "err", msg: "解析失败：" + r.error }); return; }
      const pts = Array.isArray(r.json?.points) ? r.json.points : [];
      const degraded = r.json?.degraded === true ? txt(r.json?.reason, "未返回原因") : null;
      dispatch({ type: "degraded", degraded });
      dispatch({ type: "msg", kind: pts.length ? "ok" : "warn", msg: pts.length ? `已抽到 ${pts.length} 个考点，正在刷新缺口与今日清单…` : "解析完成但没有得到考点——JD 正文可能太短，或词表未命中。" });
      await load(roleId);
    } finally { if (alive.current) dispatch({ type: "busy", busy: false }); }
  }

  /**
   * 打勾今日待办（乐观更新；失败回滚，绝不假装成功）。
   * 口径（Lead 裁决）：勾选是**纯本地**的"今日待办打勾"，不是"标记已掌握"——gaps.state 由证据推导
   * （lib/readiness.ts 的 judgePoint），没有可写字段，写它会造出"没做也显示掌握"的假进度。
   * 仍尝试 POST /api/readiness/today/complete：本轮后端未提供该路由 → 返回可读错误并回滚；
   * 将来补上该路由（含每日归档）时，这段乐观更新/回滚逻辑无需改动即可生效。
   */
  async function toggleDone(point, checked) {
    const key = txt(point, "");
    if (!key) return;
    dispatch({ type: "done", point: key, done: checked }); // 乐观更新：点击立即有反馈
    const r = await call("/api/readiness/today/complete", { method: "POST", body: { point: key, done: checked, roleId: roleIdRef.current || undefined } });
    if (!alive.current) return;
    if (!r.ok) {
      dispatch({ type: "done", point: key, done: !checked }); // 回滚
      dispatch({ type: "msg", kind: "err", msg: "打勾未写入后端：" + r.error + "（界面已回滚——本轮后端未提供该路由，勾选只在本地有效）" });
    } else {
      dispatch({ type: "msg", kind: "ok", msg: checked ? `已打勾（本地）：${key}` : `已取消打勾：${key}` });
    }
  }

  const muted = { fontSize: 11, color: "#5a5678" };
  const chip = (color, bg, text, extra = {}) => (
    <span style={{ display: "inline-block", borderRadius: 4, padding: "1px 7px", fontSize: 11, whiteSpace: "nowrap", color, background: bg, ...extra }}>{text}</span>
  );
  const btn = { minHeight: 32, minWidth: 44, background: "rgba(255,255,255,.85)", color: "#5d48b8", border: "1px solid rgba(109,79,216,.25)", borderRadius: 6, padding: "6px 12px", cursor: "pointer", fontSize: 12 };
  const inputStyle = { background: "rgba(255,255,255,.9)", color: "#2d2a45", border: "1px solid rgba(109,79,216,.25)", borderRadius: 6, padding: "7px 10px", fontSize: 12, minHeight: 32 };
  const card = { background: "linear-gradient(135deg,rgba(109,79,216,.08),rgba(109,79,216,.03))", border: "1px solid rgba(109,79,216,.18)", borderRadius: 10, padding: 12 };
  const gapsShown = showAll ? gapsSorted : gapsSorted.slice(0, GAP_LIMIT);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: 12, fontSize: 13, color: "#2d2a45" }}>
      {/* 顶部：目标岗位选择器 + 就绪度进度条 */}
      <div style={card}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
          <span style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <label htmlFor="rdx-role" style={muted}>🎯 目标岗位</label>
            <select
              id="rdx-role" style={{ ...inputStyle, minWidth: 220 }} value={st.roleId} disabled={!st.roles.filter((r) => txt(r?.id, "") !== "").length}
              aria-label="选择目标岗位"
              onChange={(e) => { dispatch({ type: "msg", kind: "", msg: "" }); dispatch({ type: "degraded", degraded: null }); load(e.target.value); }}
            >
              {st.roles.filter((r) => txt(r?.id, "") !== "").length === 0
                ? <option value="">（暂无目标岗位）</option>
                : st.roles.filter((r) => txt(r?.id, "") !== "").map((r) => {
                  // 岗位摘要自带 readiness/coverage（可为 null = 还没可算的缺口 → 不显示百分比，别把"没数据"说成 0%）
                  const ready = ratio(r.readiness) === null ? "" : ` · 就绪 ${Math.round(ratio(r.readiness) * 100)}%`;
                  return (
                    <option key={String(r.id)} value={String(r.id)}>
                      {[txt(r.company, ""), txt(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）"}
                      {Number.isFinite(Number(r.pointCount)) ? `（${Number(r.pointCount)} 考点）` : ""}{ready}
                    </option>
                  );
                })}
            </select>
          </span>
          <button type="button" style={btn} disabled={st.loading} onClick={() => load(st.roleId)}>{st.loading ? "刷新中…" : "🔄 刷新"}</button>
          {st.updatedAt ? <span style={muted}>{st.updatedAt} 更新</span> : null}
        </div>
        {/* 推荐候选（"从推荐里选一个设为目标"）：点一下把公司/岗位/JD 预填到下面表单 */}
        {st.recommended.length ? (
          <div style={{ marginTop: 8 }}>
            <div style={{ ...muted, marginBottom: 4 }}>💡 推荐候选（点一下把公司/岗位/JD 预填到下面的新增表单，确认后再保存）：</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {st.recommended.filter((r) => r && (txt(r.company, "") !== "—" || txt(r.title, "") !== "—")).slice(0, 5).map((r, i) => {
                const label = [txt(r.company, ""), txt(r.title, "")].filter(Boolean).join(" · ") || "（未命名岗位）";
                const m = r.score ?? r.match ?? r.matchScore; // 契约 CandidateSchema.score 是匹配分
                return (
                  <button key={String(r.id ?? i)} type="button" style={btn} title={`预填到下方新增表单：${label}`} onClick={() => applyRecommend(r)}>
                    {label}{m === null || m === undefined || m === "" ? "" : ` · 匹配 ${String(m)}`}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        {st.errs.length ? (
          <div role="alert" aria-live="polite" style={{ marginTop: 8, borderRadius: 8, padding: "8px 10px", fontSize: 12, lineHeight: 1.6, background: "rgba(200,60,60,.12)", color: "#8f2f2f", border: "1px solid rgba(200,60,60,.35)" }}>
            ⚠️ {st.errs.join("；")}
            <div style={{ ...muted, marginTop: 4 }}>若后端就绪度路由尚未接线，这条提示属预期现象；接线后点「🔄 刷新」重试。</div>
          </div>
        ) : null}
      </div>

      {/* 就绪度：百分比 + 三部分拆解（缺数据「暂无数据」，不是 0%） */}
      <div style={card}>
        <b style={{ fontSize: 13 }}>📈 就绪度</b>
        {!st.readiness ? (
          <div style={{ ...muted, textAlign: "center", padding: "10px 0" }}>暂无数据——选/建一个目标岗位并解析 JD 后，这里显示就绪度。</div>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", margin: "6px 0 4px" }}>
              {progress.pct === null
                ? <span style={{ fontSize: 18, color: "#5a5678" }}>暂无数据</span>
                : <><span style={{ fontSize: 30, fontWeight: 700, color: "#6d4fd8" }}>{progress.pct}%</span>
                  <span style={muted}>就绪度{progress.coverage === null ? "" : `（数据覆盖 ${Math.round(progress.coverage * 100)}%）`}</span></>}
            </div>
            <div
              role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.pct ?? undefined}
              aria-label={progress.pct === null ? "就绪度暂无数据" : `目标岗位就绪度 ${progress.pct}%`}
              style={{ height: 10, borderRadius: 5, background: "rgba(109,79,216,.10)", overflow: "hidden", margin: "4px 0 8px" }}
            >
              {progress.pct === null ? null : <i style={{ display: "block", height: "100%", width: `${progress.pct}%`, background: "linear-gradient(90deg,#8a5adc,#6d4fd8)" }} />}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8 }}>
              {progress.blocks.map((b) => (
                <div key={b.label} style={{ background: "rgba(255,255,255,.72)", border: "1px solid rgba(109,79,216,.14)", borderRadius: 8, padding: "8px 10px" }}>
                  <div style={muted}>{b.label}</div>
                  <div style={{ fontSize: 16, fontWeight: 700 }}>
                    {/* 面试维度为 null 有确定语义：没有面试记录（不是 0 分），如实写出来 */}
                    {b.value === null ? (/面试|interview/i.test(b.label) ? "无面试记录" : "暂无数据") : Math.round(b.value * 100) + "%"}
                  </div>
                  <div style={muted}>
                    {b.numerator === null || b.denominator === null ? "" : `${num(b.numerator, 0)}/${num(b.denominator, 0)}`}
                  </div>
                </div>
              ))}
            </div>
            {history.length >= 2 ? (
              <div style={{ ...muted, marginTop: 8 }}>
                近 {history.length} 天：{history.slice(-14).map((h) => `${txt(String(h.date ?? "").slice(5))} ${Math.round(Number(h.score))}%`).join(" · ")}
              </div>
            ) : null}
            {!progress.hasParts ? <div style={{ ...muted, marginTop: 6 }}>三部分拆解缺失（后端未回传 parts 分子分母，界面不自行编数）。</div> : null}
            {txt(st.readiness.formula, "") !== "—" ? <div style={{ ...muted, marginTop: 8 }}>口径：{txt(st.readiness.formula)}</div> : null}
          </>
        )}
      </div>

      {/* 缺口列表：priority 降序 + weak 红标 + evidence */}
      <div style={card}>
        <b style={{ fontSize: 13 }}>🧩 缺口（按 priority 降序 · weak 红标）</b>
        {!gapsSorted.length ? (
          <div style={{ ...muted, textAlign: "center", padding: "10px 0" }}>暂无数据——还没有缺口记录（先在下面新增岗位并解析考点）。</div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
              {chip("#5d48b8", "rgba(255,255,255,.85)", `共 ${num(st.summary?.total, 0)}`, { border: "1px solid rgba(109,79,216,.25)" })}
              {chip("#1f6b3f", "rgba(31,107,63,.14)", `已掌握 ${num(st.summary?.mastered, 0)}`)}
              {chip("#a32020", "rgba(200,60,60,.14)", `薄弱 ${num(st.summary?.weak, 0)}`)}
            </div>
            {gapsShown.map((g, i) => {
              const s = String(g?.state ?? "").toLowerCase();
              const c = STATE_CHIP[s] || { label: txt(g?.state), color: "#4a4763", bg: "rgba(90,86,120,.13)" };
              // display 是后端给的人类可读原词，point 是归一化原子词（排查"匹配不上"时靠这个对照）
              const disp = txt(g?.display, "");
              const pointLabel = disp !== "—" && disp !== txt(g?.point, "") ? `${disp}（${txt(g?.point)}）` : txt(g?.display ?? g?.point);
              return (
                <div key={txt(g?.point, "") + "#" + i} style={{ display: "flex", gap: 8, alignItems: "flex-start", background: "rgba(109,79,216,.05)", border: "1px solid rgba(109,79,216,.16)", borderRadius: 8, padding: "8px 10px", marginTop: 6 }}>
                  {chip(c.color, c.bg, c.label, s === "weak" ? { fontWeight: 700 } : {})}
                  {Number(g?.need) === 1 ? chip("#5d48b8", "rgba(138,90,220,.12)", "岗位要求") : null}
                  {/* dictMiss：归一化词典未覆盖（与"无证据"是两件事），如实标出来 */}
                  {g?.dictMiss === true ? <span title="归一化词典未覆盖该考点，比对可能不准">{chip("#4a4763", "rgba(90,86,120,.13)", "词典未覆盖")}</span> : null}
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: 700, wordBreak: "break-word" }}>{pointLabel}</span>
                    <div style={{ ...muted, marginTop: 3, color: "#4a4763", wordBreak: "break-word" }}>
                      {g?.evidence ? `依据：${String(g.evidence)}` : "依据：—（尚无证据）"}
                    </div>
                  </span>
                  <span style={{ ...muted, whiteSpace: "nowrap" }}>priority {num(g?.priority, 2)}</span>
                </div>
              );
            })}
            {gapsSorted.length > GAP_LIMIT
              ? <button type="button" style={{ ...btn, marginTop: 8 }} onClick={() => setShowAll(!showAll)}>{showAll ? "收起" : `展开全部 ${gapsSorted.length} 条`}</button>
              : null}
          </>
        )}
      </div>

      {/* 今日行动清单：reason + resource + 打勾（本地待办，不是"已掌握"） */}
      <div style={card}>
        <b style={{ fontSize: 13 }}>✅ 今日行动清单</b>
        {/* 诚实性说明（Lead 裁决口径）：不给"没做也显示掌握"的假进度——勾选只在本地 */}
        <div style={{ ...muted, marginTop: 4 }}>勾选仅标记今日待办（本地，刷新/重启不保留）；真正完成请去做题或复习，就绪度会随证据自动更新。</div>
        {!st.today.length ? (
          <div style={{ ...muted, textAlign: "center", padding: "10px 0" }}>暂无数据——今日清单为空（岗位解析出考点后会自动生成）。</div>
        ) : (
          <>
            <div style={muted}>{timeText(st.generatedAt) !== "—" ? `生成时间：${timeText(st.generatedAt)} · ` : ""}共 {st.today.length} 项</div>
            {st.today.map((it, i) => {
              // 展示用 display（人类可读原词）优先；point 是归一化原子词——勾选完成请求要回传 point
              const point = txt(it?.point, "");
              const shown = txt(it?.display, "") !== "—" ? txt(it?.display) : txt(point, `第 ${i + 1} 项`);
              const key = point || shown;
              const done = !!it?.done; // done 只是本地乐观状态（后端今日清单契约里没有该字段）
              const res = it?.resource && typeof it.resource === "object" ? it.resource : null;
              const target = resourceTab(res);
              const cid = `rdx-today-${i}`;
              return (
                <div key={key + "#" + i} style={{ display: "flex", gap: 8, alignItems: "flex-start", background: "rgba(109,79,216,.05)", border: "1px solid rgba(109,79,216,.16)", borderRadius: 8, padding: "8px 10px", marginTop: 6 }}>
                  <input
                    type="checkbox" id={cid} checked={done} style={{ width: 22, height: 22, margin: "2px 2px 0 0", accentColor: "#6d4fd8", flex: "none", cursor: "pointer" }}
                    aria-label={`标记今日待办「${shown}」`} onChange={(e) => toggleDone(key, e.target.checked)}
                  />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <label htmlFor={cid} style={{ fontWeight: 700, wordBreak: "break-word", textDecoration: done ? "line-through" : "none", color: done ? "#5a5678" : "#2d2a45", cursor: "pointer" }}>{shown}</label>
                    {it?.action ? <div style={{ ...muted, color: "#4a4763" }}>行动：{String(it.action)}</div> : null}
                    <div style={{ ...muted, color: "#4a4763" }}>理由：{txt(it?.reason, "—（后端未给出 reason）")}</div>
                    <div style={{ ...muted, color: "#4a4763" }}>
                      资源：{res
                        ? (target
                          ? <button type="button" style={{ ...btn, minHeight: 24, padding: "2px 8px" }} onClick={() => window.switchTab?.(target)} title={`跳转到「${target}」Tab${txt(res.id, "") === "—" ? "" : "，资源 " + txt(res.id)}`}>{txt(res.label, target)}{txt(res.id, "") === "—" ? "" : `（${txt(res.id)}）`} →</button>
                          : txt(res.label, `资源 ${txt(res.id)}`))
                        : "—（后端未给出资源）"}
                    </div>
                  </span>
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* 新增岗位 + 解析考点 */}
      <div style={card}>
        <b style={{ fontSize: 13 }}>➕ 新增目标岗位</b>
        <div style={{ ...muted, marginTop: 4 }}>粘贴 JD 正文后先「保存岗位」，再点「解析考点」（解析走 LLM，失败会退化为规则抽取并如实告知）。</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: 8, marginTop: 8 }}>
          <span style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <label htmlFor="rdx-company" style={muted}>公司</label>
            <input id="rdx-company" style={inputStyle} value={form.company} placeholder="如：字节跳动" aria-label="公司名称" onChange={(e) => setForm({ company: e.target.value })} />
          </span>
          <span style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <label htmlFor="rdx-title" style={muted}>岗位名</label>
            <input id="rdx-title" style={inputStyle} value={form.title} placeholder="如：前端开发工程师" aria-label="岗位名称" onChange={(e) => setForm({ title: e.target.value })} />
          </span>
        </div>
        <label htmlFor="rdx-jd" style={{ ...muted, display: "block", marginTop: 8 }}>JD 正文</label>
        <textarea
          id="rdx-jd" value={form.jd} aria-label="JD 正文" placeholder="把招聘网站的 JD 全文粘进来（越完整，抽出的考点越准）"
          style={{ ...inputStyle, width: "100%", minHeight: 96, lineHeight: 1.6, resize: "vertical", fontFamily: "inherit" }}
          onChange={(e) => setForm({ jd: e.target.value })}
        />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8, alignItems: "center" }}>
          <button type="button" style={{ ...btn, background: "linear-gradient(135deg,#8a5adc,#6d4fd8)", color: "#fff", border: "none", fontWeight: 700 }} disabled={st.busy} onClick={addRole}>💾 保存岗位</button>
          <button type="button" style={btn} disabled={st.busy} onClick={extract}>🧠 解析考点</button>
          {st.busy ? <span style={muted}>提交中…</span> : null}
        </div>
        {st.degraded ? (
          <div role="status" style={{ marginTop: 8, borderRadius: 8, padding: "8px 10px", fontSize: 12, lineHeight: 1.6, background: "rgba(200,150,40,.16)", color: "#7a5a12", border: "1px solid rgba(200,150,40,.4)" }}>
            ⚠️ 规则抽取（LLM 不可用）：{st.degraded}
            <div style={{ ...muted, marginTop: 4 }}>已用技能词表关键词匹配兜底，考点可能少于人工/LLM 抽取结果；补好 LLM 配置后重新点「解析考点」即可。</div>
          </div>
        ) : null}
        {st.msg ? (
          <div role="status" aria-live="polite" style={{
            marginTop: 8, borderRadius: 8, padding: "8px 10px", fontSize: 12, lineHeight: 1.6,
            background: st.msgKind === "err" ? "rgba(200,60,60,.12)" : st.msgKind === "ok" ? "rgba(31,107,63,.12)" : "rgba(200,150,40,.16)",
            color: st.msgKind === "err" ? "#8f2f2f" : st.msgKind === "ok" ? "#1f6b3f" : "#7a5a12",
            border: `1px solid ${st.msgKind === "err" ? "rgba(200,60,60,.35)" : st.msgKind === "ok" ? "rgba(31,107,63,.3)" : "rgba(200,150,40,.4)"}`,
          }}>{st.msg}</div>
        ) : null}
      </div>

      <div style={muted}>⚛️ React 特性：useReducer 状态机（roles/chunk/errs/busy）+ useMemo 派生排序与就绪度 + AbortController 对称卸载</div>
    </div>
  );
}
