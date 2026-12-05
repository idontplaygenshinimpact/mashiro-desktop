// Mashiro 移动复习端（今日 / 复习卡 / 记录 / 设置）
// 同步内核（增量游标 / 操作去重 / 冲突处理 / IndexedDB 队列）沿用原有实现，只重做交互层。
const get = (id) => document.getElementById(id);
const native = window.Capacitor?.isNativePlatform?.() === true;
let base = native ? localStorage.getItem("mashiro-sync-url") || "" : location.origin;
// 凭据与地址都持久化：Android 强制停止应用会清 sessionStorage（导致必须重输 token、用户以为队列丢了），
// 改用 localStorage——离线队列本身在 IndexedDB，两者同生命周期，强制停止后重开可直接续传。
let token = localStorage.getItem("mashiro-sync-token") || sessionStorage.getItem("mashiro-sync-token") || "";

/** 本地卡组（与 IndexedDB 中 decks[base] 同构） */
let state = { cursor: 0, cards: [], pending: [] };
/** 当前复习会话；null=未开始。ids 是开始时的到期快照，保证一轮内不重复、不跳卡 */
let session = null;
let busy = false;
let ready = false;
let syncAfterCurrent = false;
let retryTimer;
/** 同步状态：idle | syncing | ok | offline | error */
let syncState = "idle";
let syncError = "";
/** 短面试会话（localStorage 存 sessionId，退出/强杀后能续接） */
let si = null; // { session, index, submitting, result, replaySubmission }

const RATING_LABELS = ["忘记了", "模糊", "记得", "很熟悉"];

// ---------- 本地存储 ----------
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("mashiro-card-sync", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("decks");
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function updateDeck(update = () => {}) {
  const db = await database;
  const key = base;
  return new Promise((resolve, reject) => {
    let value;
    const tx = db.transaction("decks", "readwrite");
    const store = tx.objectStore("decks");
    const read = store.get(key);
    read.onsuccess = () => {
      value = read.result || { cursor: 0, cards: [], pending: [] };
      update(value);
      store.put(value, key);
    };
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

function mergeCard(deck, card) {
  const i = deck.cards.findIndex((old) => old.id === card.id);
  if (i < 0) deck.cards.push(card);
  else if (deck.cards[i].version <= card.version) deck.cards[i] = card;
}

// ---------- 展示工具 ----------
/** 把 practice:ch_xxx · 牛客 TOP101 这类内部 ID 转成人能读的来源 */
function sourceLabel(sourceId) {
  const raw = String(sourceId || "").trim();
  if (!raw) return "来源未知";
  const [head, ...rest] = raw.split("·").map((s) => s.trim());
  const site = rest.join(" · ");
  let kind = "卡片";
  if (head.startsWith("practice:")) kind = "原题";
  else if (head.startsWith("review:")) kind = "手动添加";
  return site ? `${site} · ${kind}` : kind;
}

function formatDue(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return `今天 ${hm}`;
  const diffDays = Math.round((new Date(d.toDateString()) - new Date(now.toDateString())) / 86400000);
  if (diffDays === 1) return `明天 ${hm}`;
  if (diffDays > 1 && diffDays <= 7) return `${diffDays} 天后`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function shortQuestion(text, max = 40) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

const sortedCards = () => state.cards.slice().sort((a, b) => a.nextDueAt - b.nextDueAt || a.id.localeCompare(b.id));
const pendingCardIds = () => new Set(state.pending.map((op) => op.cardId));
/** 到期且没有待同步评分的卡（有待同步评分的卡等回包再判断，避免重复出题） */
function dueCards() {
  const pending = pendingCardIds();
  return sortedCards().filter((card) => card.nextDueAt <= Date.now() && !pending.has(card.id));
}

function currentCard() {
  if (!session) return null;
  const id = session.ids[session.index];
  return state.cards.find((card) => card.id === id) || null;
}

// ---------- 渲染 ----------
function setTab(name) {
  for (const tab of document.querySelectorAll(".tab")) tab.hidden = tab.id !== "tab-" + name;
  for (const btn of document.querySelectorAll(".tab-btn")) {
    const active = btn.dataset.tab === name;
    btn.setAttribute("aria-current", active ? "page" : "false");
  }
  // 短面试不是底部 Tab：进入时保持「今日」高亮（它从今日发起）
  if (name === "interview") {
    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.setAttribute("aria-current", btn.dataset.tab === "today" ? "page" : "false");
    }
  }
}

function renderBadge() {
  const badge = get("sync-badge");
  const connected = Boolean(base && token);
  if (!connected) { badge.hidden = true; return; }
  badge.hidden = false;
  badge.className = "badge";
  if (!navigator.onLine) {
    badge.textContent = state.pending.length ? `离线 · 待同步 ${state.pending.length}` : "离线";
    badge.classList.add("is-offline");
    return;
  }
  if (syncState === "syncing") { badge.textContent = "同步中…"; return; }
  if (syncState === "error") { badge.textContent = "同步失败"; badge.classList.add("is-error"); return; }
  if (state.pending.length) { badge.textContent = `待同步 ${state.pending.length}`; badge.classList.add("is-warn"); return; }
  badge.textContent = "已同步";
}

/** 今日页：hero + 三种空态互斥 */
function renderToday() {
  const connected = Boolean(base && token);
  const due = dueCards();
  const hero = get("today-hero");
  const empty = get("today-empty");
  const startBtn = get("start-review");

  const showEmpty = (title, desc, actionLabel, action) => {
    hero.hidden = true;
    empty.hidden = false;
    get("empty-title").textContent = title;
    get("empty-desc").textContent = desc;
    const btn = get("empty-action");
    if (actionLabel) { btn.hidden = false; btn.textContent = actionLabel; btn.onclick = action; }
    else btn.hidden = true;
  };

  if (!connected) {
    showEmpty("先连接学习服务", "填入桌面端显示的 HTTPS 地址和凭据，就能把错题卡下载到手机。离线也能刷，评分联网后自动补传。", "去设置", () => setTab("settings"));
    return;
  }
  if (!state.cards.length) {
    showEmpty("还没有复习卡", "在桌面端「复习」里对待复习的卡点「发布到联机卡组」，再回到这里同步。", "立即同步", () => { void synchronize(); });
    return;
  }
  if (!due.length) {
    const next = sortedCards()[0];
    // 今日已完成：没有卡可刷时，短面试是自然的下一步（同样来自自己的卡）
    showEmpty(
      "今天没有到期卡",
      next ? `下一张 ${formatDue(next.nextDueAt)} 到期。可以来一轮短面试，或去记录看看昨天练了什么。` : "先去桌面端发布一些错题卡。",
      state.cards.length ? "开始短面试（3 题）" : "立即同步",
      state.cards.length ? () => { void siContinue(); } : () => { void synchronize(); },
    );
    return;
  }

  hero.hidden = false;
  empty.hidden = true;
  get("due-count").textContent = String(due.length);
  const pending = state.pending.length;
  // "上次练到哪"：最近一次复习的卡（没有就说明还没练过）
  const lastReviewed = state.cards
    .filter((c) => Number.isFinite(c.lastReviewedAt) && c.lastReviewedAt > 0)
    .sort((a, b) => b.lastReviewedAt - a.lastReviewedAt)[0];
  const lastLine = lastReviewed
    ? `上次练到「${shortQuestion(lastReviewed.question, 18)}」`
    : "还没开始过——刷一轮就把进度记下来";
  get("due-hint").textContent = pending
    ? `${lastLine} · 另有 ${pending} 条评分待同步`
    : `${lastLine} · ${navigator.onLine ? "刷完自动排下次" : "当前离线，评分排队等联网"}`;
  startBtn.disabled = busy || !ready;
  startBtn.onclick = startSession;
  // 有未完成会话时给「继续复习」，否则不显示
  const cont = get("continue-review");
  cont.hidden = !(session && !session.done);
  cont.onclick = () => { setTab("review"); render(); };

  // 状态文本（同时供自动化断言与读屏）
  get("status").textContent = syncState === "ok"
    ? "同步完成"
    : state.pending.length
      ? "有评分待同步"
      : (navigator.onLine ? "已加载本地卡片" : "离线模式");
}

function renderReview() {
  const card = currentCard();
  const article = get("card");
  const summary = get("summary");

  if (!session) {
    // 未开始：引导回今日
    article.hidden = true;
    summary.hidden = true;
    get("review-progress").textContent = "第 0/0 张";
    get("review-progress-bar").style.width = "0%";
    return;
  }
  if (session.done) {
    article.hidden = true;
    summary.hidden = false;
    const rated = session.order.length;
    const pending = pendingCardIds();
    const stillPending = session.order.filter((id) => pending.has(id)).length;
    get("summary-total").textContent = String(rated);
    get("summary-synced").textContent = String(rated - stillPending);
    get("summary-pending").textContent = String(stillPending);
    // 下次复习只以服务端确认结果为准：取本轮已回包卡的最早 nextDueAt
    const confirmed = session.order
      .map((id) => state.cards.find((c) => c.id === id))
      .filter((c) => c && !pending.has(c.id))
      .map((c) => c.nextDueAt)
      .filter((t) => Number.isFinite(t));
    const row = get("summary-next-row");
    if (confirmed.length) {
      row.hidden = false;
      get("summary-next").textContent = formatDue(Math.min(...confirmed));
    } else {
      row.hidden = false;
      get("summary-next").textContent = stillPending ? "待同步后确认" : "—";
    }
    get("review-progress").textContent = "本轮已结束";
    get("review-progress-bar").style.width = "100%";
    return;
  }

  summary.hidden = true;
  const total = session.order.length;
  const pos = Math.min(session.index + 1, total);
  get("review-progress").textContent = `第 ${pos}/${total} 张`;
  get("review-progress-bar").style.width = total ? `${((pos - 1) / total) * 100}%` : "0%";

  article.hidden = !card;
  if (!card) return;
  const alreadyPending = pendingCardIds().has(card.id);
  get("source").textContent = sourceLabel(card.sourceId);
  get("question").textContent = card.question;
  get("answer").textContent = card.answer || "这张卡暂未提供参考答案";
  get("answer-wrap").hidden = !session.revealed;
  get("flip").hidden = session.revealed;
  get("ratings").hidden = !session.revealed;
  for (const el of get("ratings").querySelectorAll("button")) el.disabled = busy || alreadyPending;
  get("due").textContent = alreadyPending
    ? "有评分待同步"
    : (card.lastReviewedAt ? `下次复习 ${formatDue(card.nextDueAt)}` : "第一次复习");
  get("last-rating").hidden = card.lastRating == null;
  get("last-rating").textContent = card.lastRating == null ? "" : "上次评分 · " + RATING_LABELS[card.lastRating];
  get("review-progress").dataset.cardId = card.id;
}

function renderLog() {
  const cards = state.cards;
  const pending = pendingCardIds();

  // 待同步 / 冲突：保留原有"撤下待同步评分"的恢复语义
  const pendingRows = state.pending.map((op) => {
    const row = document.createElement("div");
    row.className = "operation" + (op.problem ? " is-conflict" : "");
    const title = cards.find((c) => c.id === op.cardId)?.question || op.cardId;
    const tip = document.createElement("p");
    tip.textContent = `${shortQuestion(title, 28)} · ${RATING_LABELS[op.rating] || "评分"}`;
    row.append(tip);
    if (op.problem) {
      const problem = document.createElement("p");
      problem.className = "op-problem";
      problem.textContent = op.problem;
      row.append(problem);
    }
    if (op.problem) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "撤下待同步评分";
      button.disabled = busy;
      button.addEventListener("click", async () => {
        try {
          state = await updateDeck((deck) => {
            deck.pending = deck.pending.filter((item) => item.operationId !== op.operationId);
          });
          render();
        } catch { setSettingsStatus("未能更新本地记录，请重试"); }
      });
      row.append(button);
    }
    return row;
  });
  get("pending").replaceChildren(...pendingRows);
  const pendingTitle = document.querySelector("#tab-log .section-title");
  if (pendingTitle) {
    // 无待同步时整块隐藏，避免空白标题占位
    pendingTitle.hidden = state.pending.length === 0;
    pendingTitle.textContent = `待同步（${state.pending.length}）`;
  }

  // 最近复习：按 lastReviewedAt 倒序，最多 30 条
  const reviewed = cards
    .filter((c) => Number.isFinite(c.lastReviewedAt) && c.lastReviewedAt > 0)
    .sort((a, b) => b.lastReviewedAt - a.lastReviewedAt)
    .slice(0, 30);
  const items = reviewed.map((card) => {
    const li = document.createElement("li");
    li.className = "history-item";
    const q = document.createElement("p");
    q.className = "history-q";
    q.textContent = shortQuestion(card.question, 60);
    const meta = document.createElement("div");
    meta.className = "history-meta";
    if (card.lastRating != null) {
      const rating = document.createElement("span");
      rating.className = "pill";
      rating.textContent = RATING_LABELS[card.lastRating] || "已评分";
      meta.append(rating);
    }
    if (pending.has(card.id)) {
      const tag = document.createElement("span");
      tag.className = "pill is-pending";
      tag.textContent = "待同步";
      meta.append(tag);
    }
    const due = document.createElement("span");
    due.textContent = `下次 ${formatDue(card.nextDueAt)}`;
    meta.append(due);
    const when = document.createElement("span");
    when.textContent = new Date(card.lastReviewedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    meta.append(when);
    li.append(q, meta);
    return li;
  });
  get("history").replaceChildren(...items);
  get("history-empty").hidden = items.length > 0;
}

// ---------- 短面试（三题文字轮） ----------
const SI_KEY = "mashiro-si-session";
let siResumeInFlight = null;
let siResumeError = "";

function siSavedId() {
  try { return localStorage.getItem(SI_KEY) || ""; } catch { return ""; }
}

function siClearSaved() {
  try { localStorage.removeItem(SI_KEY); } catch { /* 隐私模式等不可用 → 不影响当前会话 */ }
}

function siSave() {
  try {
    if (si?.session?.id) localStorage.setItem(SI_KEY, si.session.id);
    else siClearSaved();
  } catch { /* 隐私模式等不可用 → 不影响当前会话 */ }
}

/** 当前应显示第几题：第一个还没答的题；全答完返回 -1 */
function siCurrentIndex() {
  if (!si) return -1;
  const answered = new Set(si.session.answers.map((a) => a.cardId));
  const i = si.session.questions.findIndex((q) => !answered.has(q.cardId));
  return i;
}

/** 刚答完的那一题（结果页对照原话/判据用） */
function siAnsweredQuestion() {
  const answers = si?.session?.answers || [];
  const last = answers[answers.length - 1];
  if (!last) return null;
  return si.session.questions.find((q) => q.cardId === last.cardId) || null;
}

/** 一条判据行：结论 + 判据原文 + 依据（依据来自用户原话片段） */
function siPointRow(p) {
  const li = document.createElement("li");
  const verdict = p?.verdict === "hit" ? "hit" : p?.verdict === "contradict" ? "contradict" : "miss";
  li.className = "si-point-row is-" + verdict;
  const chip = document.createElement("span");
  chip.className = "si-point-chip";
  chip.textContent = verdict === "hit" ? "命中" : verdict === "contradict" ? "答反" : "未答到";
  const text = document.createElement("span");
  text.className = "si-point-text";
  text.textContent = String(p?.point || "");
  li.append(chip, text);
  const ev = String(p?.evidence || "");
  if (ev && ev !== String(p?.point || "")) {
    const evEl = document.createElement("span");
    evEl.className = "si-point-evidence";
    evEl.textContent = `你的表述：${ev}`;
    li.append(evEl);
  }
  return li;
}

function siRender() {
  const box = get("si-card");
  const resultBox = get("si-result");
  const summaryBox = get("si-summary");
  const resumeStatus = get("si-resume-status");
  if (resumeStatus) resumeStatus.textContent = siResumeError || "";
  const retryBtn = get("si-retry-resume");
  if (retryBtn) retryBtn.hidden = !siResumeError || !!si || !siSavedId();
  if (!si) {
    box.hidden = true; resultBox.hidden = true; summaryBox.hidden = true;
    get("si-progress").textContent = "第 0/3 题";
    return;
  }
  const total = si.session.questions.length;
  const idx = siCurrentIndex();
  const done = si.session.answers.length;

  // 先展示"刚答完这道题"的结果——包括最后一题。
  // 之前先判 idx===-1 直接进总结，真机只有一张卡时用户看不到判据、也点不到「加入定点复测」。
  if (si.result) {
    box.hidden = true; summaryBox.hidden = true; resultBox.hidden = false;
    const r = si.result;
    const state = r.state || (r.passed === true ? "pass" : r.passed === false ? "fail" : "review");
    const verdict = get("si-result-verdict");
    verdict.className = "si-verdict " + (state === "pass" ? "is-pass" : state === "review" ? "is-review" : "is-fail");
    verdict.textContent = state === "pass"
      ? "✅ 要点全部命中"
      : state === "review"
        ? "🕵️ 待复核：规则判不了，先不算通过也不算失败"
        : state === "partial"
          ? "⚠️ 只答了一半，已加入复习建议"
          : "❌ 有判据被答反，已加入复习建议";

    // 对照：先给用户原话，再逐条给判据与结论（不把"没提到"说成"答错"）
    const answered = siAnsweredQuestion();
    const lastAnswer = (si.session.answers || []).at(-1)?.answer || "";
    const yourAnswer = get("si-your-answer");
    if (yourAnswer) yourAnswer.textContent = r.answer || lastAnswer || "";

    const pointList = get("si-points");
    if (pointList) {
      const points = Array.isArray(r.points) ? r.points : [];
      if (!points.length) {
        // 老服务（没有逐条判定）退回命中/遗漏两个列表
        const hits = (r.hits || []).map((t) => ({ point: t, verdict: "hit", evidence: t }));
        const misses = (r.misses || []).map((t) => ({ point: t, verdict: "miss", evidence: "" }));
        pointList.replaceChildren(...[...hits, ...misses].map((p) => siPointRow(p)));
      } else {
        pointList.replaceChildren(...points.map((p) => siPointRow(p)));
      }
    }

    get("si-basis").textContent = r.basis || "";
    const hint = get("si-review-hint");
    if (r.reviewHint) {
      hint.hidden = false;
      get("si-hint-text").textContent = `这张卡有 ${r.reviewHint.points.length} 条判据没答到，建议回到卡片再过一遍。`;
    } else {
      hint.hidden = true;
    }

    // 加入定点复测：只有"真的没通过"才给入口（待复核不算你答错）
    const retestBox = get("si-retest-box");
    const canRetest = state === "partial" || state === "fail";
    if (retestBox) {
      retestBox.hidden = !canRetest;
      if (canRetest) {
        const sameCard = answered?.cardId && si.retestRequest?.cardId === answered.cardId;
        const done = sameCard && si.retestRequest?.state === "done";
        const btn = get("si-add-retest");
        if (btn) {
          btn.disabled = !!done;
          btn.textContent = done ? "已加入定点复测" : "加入定点复测";
        }
        get("si-retest-note").textContent = done
          ? "桌面下次同步会把它接到同一考点的复测任务上（看完笔记标记已学，隔天换问法闭卷再答）。"
          : "桌面会把它接到同一考点的复测任务上，明天换个问法闭卷再答。";
      }
    }

    const isLast = done >= total;
    get("si-next").hidden = isLast;
    get("si-finish").hidden = !isLast;
    // 结果页显示"刚答完的那一题"（done 是已答数），避免显示成下一题
    get("si-progress").textContent = `第 ${done}/${total} 题 · ${state === "review" ? "待复核" : "已评分"}`;
    get("si-progress-bar").style.width = `${(done / total) * 100}%`;
    return;
  }

  if (idx === -1) {
    // 全部答完且用户点了「查看本轮结果」→ 总结
    box.hidden = true; resultBox.hidden = true; summaryBox.hidden = false;
    const passed = si.session.answers.filter((a) => a.passed === true).length;
    get("si-passed").textContent = String(passed);
    // 分母跟随实际题数：只有一张卡时不能还写"/3 通过"
    const denom = summaryBox.querySelector(".summary-count .hero-unit");
    if (denom) denom.textContent = `/${total} 通过`;
    const tasks = si.session.answers
      .filter((a) => a.passed === false)
      .map((a) => ({ cardId: a.cardId, misses: a.misses }));
    const list = get("si-task-list");
    if (!tasks.length) {
      const li = document.createElement("li");
      li.className = "si-task-empty";
      li.textContent = `${total} 题要点全部命中，不用额外复习。`;
      list.replaceChildren(li);
    } else {
      list.replaceChildren(...tasks.map((t) => {
        const q = si.session.questions.find((x) => x.cardId === t.cardId);
        const li = document.createElement("li");
        const qEl = document.createElement("p");
        qEl.className = "si-task-q";
        qEl.textContent = shortQuestion(q?.question || t.cardId, 50);
        const pEl = document.createElement("p");
        pEl.className = "si-task-p";
        pEl.textContent = "漏了：" + (t.misses.join("、") || "（未命中要点）");
        li.append(qEl, pEl);
        return li;
      }));
    }
    get("si-progress").textContent = `已完成 ${total} 题`;
    get("si-progress-bar").style.width = "100%";
    // 一轮结束：清掉续接标记，下一次点击应开新的一轮而不是回到旧会话
    siClearSaved();
    return;
  }

  // 作答态
  resultBox.hidden = true; summaryBox.hidden = true; box.hidden = false;
  const q = si.session.questions[idx];
  get("si-source").textContent = sourceLabel(q.sourceId);
  get("si-question").textContent = q.question;
  get("si-answer").value = si.draft || "";
  get("si-status").textContent = "";
  get("si-progress").textContent = `第 ${idx + 1}/${total} 题`;
  get("si-progress-bar").style.width = `${(idx / total) * 100}%`;
  get("si-submit").disabled = false;
  get("si-submit").textContent = "提交本题";
}

async function siStart() {
  if (!base || !token) { setTab("settings"); render(); return; }
  const status = get("si-status");
  siResumeError = "";
  setTab("interview");
  si = null;
  get("si-card").hidden = false;
  get("si-result").hidden = true;
  get("si-summary").hidden = true;
  get("si-question").textContent = "正在准备三题…";
  get("si-answer").value = "";
  try {
    const r = await request("/api/short-interview/start", {});
    if (r.status !== 200 || !r.body?.session) throw new Error(r.body?.error === "NO_CARDS" ? "还没有可用的卡，先去桌面发布几道错题。" : "无法开始短面试");
    si = { session: r.body.session, draft: "", result: null, replaySubmission: "" };
    siSave();
    render();
  } catch (e) {
    if (status) status.textContent = String(e?.message || e);
    get("si-question").textContent = "开始失败";
  }
}

/**
 * 恢复会话。只有服务端明确说"会话不存在"才清本地 ID；
 * 503 / 超时 / 网络异常都保留 ID 与进度，让下一次点击可以重试。
 * 同一会话的并发恢复共享一个在途请求，避免启动时恢复与点击恢复各发一次、互相覆盖。
 */
function siResume() {
  const id = siSavedId();
  if (!id) return Promise.resolve(false);
  if (siResumeInFlight?.id === id) return siResumeInFlight.promise;

  const promise = (async () => {
    try {
      const r = await request("/api/short-interview/" + encodeURIComponent(id));
      if (r.status === 404 || r.body?.error === "SESSION_NOT_FOUND") {
        siClearSaved();
        siResumeError = "";
        return false;
      }
      if (r.status !== 200 || !r.body?.session) {
        siResumeError = `恢复暂不可用（${r.status}），原会话已保留，点「继续短面试」重试`;
        return false;
      }
      si = { session: r.body.session, draft: "", result: null, replaySubmission: "" };
      siResumeError = "";
      return true;
    } catch (e) {
      const why = e?.name === "AbortError" ? "超时" : "网络异常";
      siResumeError = `恢复暂不可用（${why}），原会话已保留，点「继续短面试」重试`;
      return false;
    }
  })().finally(() => {
    if (siResumeInFlight?.id === id) siResumeInFlight = null;
  });

  siResumeInFlight = { id, promise };
  return promise;
}

/**
 * 今日页入口：有未完成的会话就续接，不新建。
 * 恢复还没回来时的点击会等同一个在途请求；恢复暂不可用时不新建会话，只显示重试提示。
 */
async function siContinue() {
  const id = siSavedId();
  if (id) {
    if (si?.session?.id === id && siCurrentIndex() !== -1) {
      setTab("interview");
      render();
      return;
    }
    const resumed = await siResume();
    if (resumed && si?.session?.id === id && siCurrentIndex() !== -1) {
      setTab("interview");
      render();
      return;
    }
    if (siResumeError && siSavedId() === id) {
      setTab("interview");
      render();
      return;
    }
  }
  await siStart();
}

async function siSubmit() {
  const answer = String(get("si-answer")?.value || "").trim();
  const status = get("si-status");
  if (!answer) { if (status) status.textContent = "先写点内容再提交。"; return; }
  const idx = siCurrentIndex();
  if (!si || idx === -1) return;
  const q = si.session.questions[idx];
  const btn = get("si-submit");
  btn.disabled = true; btn.textContent = "评分中…";
  // 同一题重试复用同一个 submissionId：超时/断网后用同一份已保存答案重评，不会重复写
  if (!si.replaySubmission) si.replaySubmission = crypto.randomUUID();
  try {
    const r = await request("/api/short-interview/answer", {
      sessionId: si.session.id, cardId: q.cardId, submissionId: si.replaySubmission, answer,
    });
    if (r.status !== 200) throw new Error(r.body?.error === "SESSION_NOT_FOUND" ? "会话已失效，请重新开始" : "评分未完成");
    si.session = r.body.session;
    si.result = r.body.result;
    si.draft = "";
    si.replaySubmission = "";
    siSave();
    render();
  } catch (e) {
    btn.disabled = false; btn.textContent = "重试评分";
    if (status) status.textContent = `${e?.message || "评分失败"}——答案已保留，可直接重试`;
    si.draft = answer;
  }
}

function siNext() {
  if (!si) return;
  si.result = null;
  si.draft = "";
  si.retestRequest = null;
  render();
}

/**
 * 加入定点复测。
 * requestId 只生成一次并保留：网络失败后重试复用同一个 →
 * 服务端按 requestId 幂等，重复点击/重试都只产生一条任务。
 */
async function siAddRetest() {
  if (!si?.result) return;
  const q = siAnsweredQuestion();
  if (!q) return;
  const status = get("si-status");
  const btn = get("si-add-retest");
  if (!si.retestRequest || si.retestRequest.cardId !== q.cardId) {
    si.retestRequest = { cardId: q.cardId, requestId: crypto.randomUUID(), state: "pending" };
  }
  const req = si.retestRequest;
  if (req.state === "done") return;
  if (btn) { btn.disabled = true; btn.textContent = "加入中…"; }
  try {
    const r = await request("/api/short-interview/retest", {
      sessionId: si.session.id, cardId: q.cardId, requestId: req.requestId,
    });
    // duplicated=true 也是成功：之前点过/重试过，服务端已经有一条
    if (r.status !== 200) throw new Error(r.body?.error === "NOT_ANSWERED" ? "这题还没评分，先提交答案" : "加入失败");
    req.state = "done";
    render();
  } catch (e) {
    req.state = "pending"; // 保留 requestId：重试仍复用同一个
    if (btn) { btn.disabled = false; btn.textContent = "重试加入定点复测"; }
    if (status) status.textContent = `${e?.message || "加入失败"}——可重试，不会重复建任务`;
  }
}

function siExit() {
  // 不删 localStorage：中途退出后从今日「继续短面试」回到原会话
  if (si?.session?.id) siSave();
  si = null;
  setTab("today");
  render();
}

function renderSettings() {
  // 状态优先级：未连接 > 失败 > 同步中 > 离线 > 待同步 > 完成 > 已连接
  // 注意：这里每次 render 都会重算，所以"同步完成"必须由状态推导出来，
  // 不能只靠一次性文案（否则被下一次 render 覆盖，用户永远看不到结果）。
  let text;
  if (!base || !token) text = "尚未连接";
  else if (syncState === "error") text = "同步失败：" + syncError;
  else if (syncState === "syncing") text = "同步中…";
  else if (!navigator.onLine) text = "离线，评分会排队补传";
  else if (state.pending.length) text = `待同步 ${state.pending.length} 条`;
  else if (syncState === "ok") text = "同步完成";
  else text = "已连接";
  get("settings-status").textContent = text;
  get("refresh").disabled = busy || !ready || !base || !token;
  const submit = get("connect").querySelector("button[type=submit]");
  if (submit) submit.disabled = busy || !ready;
}

function render() {
  renderBadge();
  renderToday();
  renderReview();
  siRender();
  const interviewBtn = get("start-interview");
  if (interviewBtn) interviewBtn.textContent = siSavedId() ? "继续短面试（3 题）" : "开始短面试（3 题）";
  renderLog();
  renderSettings();
}

function setSettingsStatus(text) { get("settings-status").textContent = text; }

// ---------- 会话 ----------
function startSession() {
  const due = dueCards();
  if (!due.length) { setTab("today"); return; }
  session = { order: due.map((c) => c.id), ids: due.map((c) => c.id), index: 0, revealed: false, done: false };
  setTab("review");
  render();
}

function exitSession() {
  session = null;
  setTab("today");
  render();
}

/** 推进到下一张；到底则标记完成 */
function advance() {
  if (!session) return;
  session.revealed = false;
  session.index += 1;
  if (session.index >= session.order.length) session.done = true;
}

// ---------- 网络 ----------
async function request(path, body) {
  const headers = { Authorization: "Bearer " + token };
  if (body) headers["Content-Type"] = "application/json";
  // 老版 Android WebView 没有 AbortSignal.timeout，用 controller + 计时器避免缺 API 直接崩。
  // 注意：实测该 WebView 上 AbortController 不能真正取消已发出的 fetch；超时只把失败反馈给用户，
  // 不宣称中断了网络请求。
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(new URL(path, base), {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    clearTimeout(timeout);
  }
}

async function synchronize(attempt = 0) {
  if (busy || !ready) return;
  if (!base || !token) { syncState = "idle"; render(); return; }
  clearTimeout(retryTimer);
  busy = true;
  syncState = "syncing";
  syncError = "";
  render();
  try {
    state = await updateDeck();
    // 先补传队列（按 operationId 去重，服务端幂等）
    for (const op of state.pending.filter((item) => !item.problem)) {
      const { problem: _problem, ...operation } = op;
      const result = await request("/api/sync/reviews", operation);
      if (result.status === 200 && result.body.card) {
        state = await updateDeck((deck) => {
          mergeCard(deck, result.body.card);
          deck.pending = deck.pending.filter((item) => item.operationId !== op.operationId);
        });
      } else if ([400, 404, 409].includes(result.status)) {
        state = await updateDeck((deck) => {
          if (result.body.card) mergeCard(deck, result.body.card);
          const saved = deck.pending.find((item) => item.operationId === op.operationId);
          if (saved) {
            saved.problem = result.body.error === "CARD_VERSION_CONFLICT"
              ? "另一台设备已更新此卡。可撤下这次评分后重新复习"
              : "服务器未接受这次评分。可撤下后重试";
          }
        });
      } else {
        throw new Error(result.status === 401 ? "访问凭据无效，请重新连接" : "暂时无法上传评分");
      }
    }
    // 再增量拉卡（服务端分配游标，分页安全继续）
    let more;
    do {
      const result = await request("/api/sync/cards?after=" + state.cursor);
      if (result.status !== 200 || !Array.isArray(result.body.cards) || !Number.isSafeInteger(result.body.cursor)) {
        throw new Error(result.status === 401 ? "访问凭据无效，请重新连接" : "暂时无法读取卡组");
      }
      if (result.body.hasMore && result.body.cursor <= state.cursor) throw new Error("同步游标没有推进");
      state = await updateDeck((deck) => {
        result.body.cards.forEach((card) => mergeCard(deck, card));
        deck.cursor = Math.max(deck.cursor, result.body.cursor);
      });
      more = result.body.hasMore;
    } while (more);
    syncState = "ok";
    if (state.pending.length) setSettingsStatus("卡组已更新，仍有评分需要处理");
    else setSettingsStatus(state.cards.length ? "同步完成" : "卡组为空。可以从桌面复习卡发布一张");
  } catch (error) {
    const unavailable = error instanceof TypeError || error.name === "AbortError";
    syncState = unavailable ? (navigator.onLine ? "error" : "offline") : "error";
    syncError = unavailable ? "服务暂不可达，仍可复习已下载的卡片" : error.message;
    setSettingsStatus(syncError);
    if (unavailable && navigator.onLine && attempt < 2) {
      retryTimer = setTimeout(() => void synchronize(attempt + 1), 500 * (attempt + 1));
    }
  } finally {
    busy = false;
    render();
    if (syncAfterCurrent) {
      syncAfterCurrent = false;
      void synchronize();
    }
  }
}

function syncWhenIdle() {
  if (busy) syncAfterCurrent = true;
  else void synchronize();
}

// ---------- 事件 ----------
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => {
    if (session && !session.done && btn.dataset.tab !== "review") {
      // 复习中途切走：保留会话，回来继续（不丢进度）
      setTab(btn.dataset.tab);
      render();
      return;
    }
    if (btn.dataset.tab === "review" && !session && dueCards().length) startSession();
    else { setTab(btn.dataset.tab); render(); }
  });
}

// 短面试
get("start-interview").addEventListener("click", () => { void siContinue(); });
get("si-retry-resume").addEventListener("click", () => { void siContinue(); });
get("si-submit").addEventListener("click", () => { void siSubmit(); });
get("si-add-retest").addEventListener("click", () => { void siAddRetest(); });
get("si-next").addEventListener("click", siNext);
get("si-finish").addEventListener("click", () => { if (si) si.result = null; render(); });
get("si-exit").addEventListener("click", siExit);
get("si-back").addEventListener("click", () => {
  si = null;
  siClearSaved();
  setTab("today");
  render();
});
get("si-goto-review").addEventListener("click", () => {
  // 漏答 → 直接回到这张卡复习（从当前卡组里找，找不到就回今日）
  const cardId = si?.result?.reviewHint?.cardId;
  const card = state.cards.find((c) => c.id === cardId);
  if (!card) { siExit(); return; }
  session = { order: [card.id], ids: [card.id], index: 0, revealed: false, done: false };
  si = null;
  siClearSaved();
  setTab("review");
  render();
});

get("sync-badge").addEventListener("click", () => { setTab("log"); render(); });
get("start-review").addEventListener("click", startSession);
get("exit-review").addEventListener("click", exitSession);
get("summary-back").addEventListener("click", () => { session = null; setTab("today"); render(); });
get("summary-log").addEventListener("click", () => { session = null; setTab("log"); render(); });

get("flip").addEventListener("click", () => {
  if (!session) return;
  session.revealed = true;
  render();
});

get("ratings").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-rating]");
  const card = currentCard();
  if (!button || !card || busy || !session?.revealed) return;
  busy = true;
  render();
  try {
    const operation = {
      operationId: crypto.randomUUID(), cardId: card.id, baseVersion: card.version,
      rating: Number(button.dataset.rating), occurredAt: Date.now(),
    };
    // 关键顺序：先可靠写入本机，再推进下一张——网络慢/断网也能连续刷
    state = await updateDeck((deck) => {
      if (!deck.pending.some((item) => item.cardId === card.id)) deck.pending.push(operation);
    });
    advance();
  } catch {
    setSettingsStatus("评分未能保存，请重试");
    busy = false;
    render();
    return;
  }
  busy = false;
  render();
  // 后台补传，不阻塞下一张
  if (navigator.onLine) void synchronize();
});

get("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !ready) return;
  if (native) {
    try {
      const url = new URL(get("endpoint").value);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      if (base !== url.origin) { session = null; }
      base = url.origin;
      localStorage.setItem("mashiro-sync-url", base);
    } catch { setSettingsStatus("请输入 HTTPS 服务地址（例如 https://192.168.1.10:8911）"); return; }
  }
  const next = get("token").value.trim();
  if (!next) { setSettingsStatus("请填写访问凭据"); return; }
  token = next;
  localStorage.setItem("mashiro-sync-token", token);
  sessionStorage.setItem("mashiro-sync-token", token); // 兼容旧版本已存的凭据
  get("token").value = "";
  await synchronize();
  // 连上就回今日：让"打开就能开始"成立
  setTab("today");
  render();
});

get("refresh").addEventListener("click", () => void synchronize());
window.addEventListener("online", syncWhenIdle);
window.addEventListener("offline", () => { syncState = "offline"; render(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && navigator.onLine) syncWhenIdle(); });

// ---------- 启动 ----------
get("endpoint-label").hidden = !native;
get("endpoint").value = native ? base : "";
if (!native && "serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
try {
  state = await updateDeck();
  ready = true;
  render();
  if (!base || !token) setTab("settings");
  else setTab("today");
  if (!navigator.onLine) syncState = "offline";
  render();
  if (token && base && navigator.onLine) {
    // 先恢复未完成的短面试会话（退出/强杀后回到原会话），再补传队列
    void siResume().then(() => {
      // 启动恢复遇到临时故障：留在原会话并让用户看到重试提示，不悄悄开新轮
      if (siResumeError && siSavedId()) setTab("interview");
      render();
    });
    void synchronize();
  }
} catch {
  setSettingsStatus("本地存储不可用，请检查浏览器或应用设置");
}
