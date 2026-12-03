const get = (id) => document.getElementById(id);
const native = window.Capacitor?.isNativePlatform?.() === true;
let base = native ? localStorage.getItem("mashiro-sync-url") || "" : location.origin;
// 凭据与地址都持久化：Android 强制停止应用会清 sessionStorage（导致必须重输 token、用户以为队列丢了），
// 改用 localStorage——离线队列本身在 IndexedDB，两者同生命周期，强制停止后重开可直接续传。
let token = localStorage.getItem("mashiro-sync-token") || sessionStorage.getItem("mashiro-sync-token") || "";
let state = { cursor: 0, cards: [], pending: [] };
let current = "";
let revealed = false;
let busy = false;
let ready = false;
let syncAfterCurrent = false;
let retryTimer;
const ratingLabels = Array.from(get("ratings").querySelectorAll("button"), (button) => button.textContent);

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

function message(text) { get("status").textContent = text; }

function render() {
  const cards = state.cards.slice().sort((a, b) => a.nextDueAt - b.nextDueAt || a.id.localeCompare(b.id));
  const pendingCards = new Set(state.pending.map((op) => op.cardId));
  const due = cards.filter((card) => card.nextDueAt <= Date.now() && !pendingCards.has(card.id));
  get("today").textContent = "到期 " + due.length + " 张 · 待同步 " + state.pending.length + " 条";
  if (!cards.some((c) => c.id === current)) {
    current = cards.find((c) => !pendingCards.has(c.id))?.id || cards[0]?.id || "";
    revealed = false;
  }
  const next = due.find((card) => card.id !== current);
  const items = cards.map((card) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = card.question + (pendingCards.has(card.id) ? " · 待同步" : "");
    btn.setAttribute("aria-current", String(card.id === current));
    btn.addEventListener("click", () => { current = card.id; revealed = false; render(); });
    li.append(btn);
    return li;
  });
  get("cards").replaceChildren(...items);
  const card = cards.find((c) => c.id === current);
  get("card").hidden = !card;
  if (card) {
    const pending = pendingCards.has(card.id);
    get("source").textContent = "来源 · " + card.sourceId;
    get("question").textContent = card.question;
    get("answer").textContent = card.answer || "这张卡暂未提供参考答案";
    get("answer").hidden = !revealed;
    get("flip").hidden = revealed;
    get("ratings").hidden = !revealed;
    for (const el of get("ratings").querySelectorAll("button")) el.disabled = busy || pending;
    get("due").textContent = pending ? "有评分待同步" : "下次复习 " + new Date(card.nextDueAt).toLocaleString("zh-CN");
    get("last-rating").hidden = card.lastRating == null;
    get("last-rating").textContent = card.lastRating == null ? "" : "上次评分 · " + ratingLabels[card.lastRating];
    get("next").hidden = !next;
    get("next").onclick = () => { current = next.id; revealed = false; render(); };
  }
  get("refresh").disabled = busy || !ready;
  get("connect").querySelector("button").disabled = busy || !ready;
  const pending = state.pending.map((op) => {
    const row = document.createElement("div");
    row.className = "operation";
    const tip = document.createElement("p");
    const title = cards.find((card) => card.id === op.cardId)?.question || op.cardId;
    tip.textContent = op.problem ? title + " · " + op.problem : title + " · 等待同步";
    row.append(tip);
    if (op.problem) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "撤下待同步评分";
      button.disabled = busy;
      button.addEventListener("click", async () => {
        try {
          state = await updateDeck((deck) => { deck.pending = deck.pending.filter((item) => item.operationId !== op.operationId); });
          revealed = false;
          render();
        } catch { message("未能更新本地记录，请重试"); }
      });
      row.append(button);
    }
    return row;
  });
  get("pending").replaceChildren(...pending);
}

async function request(path, body) {
  const headers = { Authorization: "Bearer " + token };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(new URL(path, base), {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  return { status: res.status, body: await res.json() };
}

async function synchronize(attempt = 0) {
  if (busy || !ready) return;
  if (!base || !token) { message("连接学习服务后即可同步"); return; }
  clearTimeout(retryTimer);
  busy = true;
  render();
  try {
    state = await updateDeck();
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
    if (state.pending.length) message("卡组已更新，仍有评分需要处理");
    else message(state.cards.length ? "同步完成" : "卡组为空。可以从桌面复习卡发布一张");
  } catch (error) {
    const unavailable = error instanceof TypeError || error.name === "TimeoutError";
    message(unavailable ? "服务暂不可达，仍可复习已下载的卡片" : error.message);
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

get("connect").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !ready) return;
  if (native) {
    try {
      const url = new URL(get("endpoint").value);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      if (base !== url.origin) { current = ""; revealed = false; }
      base = url.origin;
      localStorage.setItem("mashiro-sync-url", base);
    } catch { message("请输入 HTTPS 服务地址"); return; }
  }
  token = get("token").value.trim();
  localStorage.setItem("mashiro-sync-token", token);
  sessionStorage.setItem("mashiro-sync-token", token); // 兼容旧版本已存的凭据
  get("token").value = "";
  get("connection").open = false;
  await synchronize();
});
get("flip").addEventListener("click", () => { revealed = true; render(); });
get("ratings").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-rating]");
  const card = state.cards.find((item) => item.id === current);
  if (!button || !card || busy || !revealed) return;
  busy = true;
  render();
  try {
    const operation = {
      operationId: crypto.randomUUID(), cardId: card.id, baseVersion: card.version,
      rating: Number(button.dataset.rating), occurredAt: Date.now(),
    };
    state = await updateDeck((deck) => {
      if (!deck.pending.some((item) => item.cardId === card.id)) deck.pending.push(operation);
    });
    revealed = false;
    message("评分已保存在此设备");
  } catch { message("评分未能保存，请重试"); }
  finally { busy = false; render(); }
  if (navigator.onLine) await synchronize();
});
get("refresh").addEventListener("click", () => void synchronize());
function syncWhenIdle() {
  if (busy) syncAfterCurrent = true;
  else void synchronize();
}
window.addEventListener("online", syncWhenIdle);
document.addEventListener("visibilitychange", () => { if (!document.hidden && navigator.onLine) syncWhenIdle(); });
get("endpoint-label").hidden = !native;
get("endpoint").value = native ? base : "";
if (!native && "serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
try {
  state = await updateDeck();
  ready = true;
  get("connection").open = !token;
  render();
  // 离线提示：真机飞行模式下明确告知"本地卡可继续复习、评分排队"，避免用户以为 App 坏了
  if (!navigator.onLine) message(`离线模式：本地 ${state.cards.length} 张卡可继续复习，评分会在联网后自动补传`);
  message(state.cards.length ? "已加载本地卡片" : "连接学习服务，下载联机复习卡");
  if (token && base && navigator.onLine) void synchronize();
} catch { message("本地存储不可用，请检查浏览器或应用设置"); }
