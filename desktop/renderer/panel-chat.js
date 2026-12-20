// 真白面板 · 对话/产出/杂项域（纵向拆分）
/* exported checkServiceVersion, loadMascotModels, loadTodo */
// ============ 对话 ============
let chatHistory = [];
let curSession = "default";   // 当前会话 id（多会话：测试/真实对话隔离）
let sessions = [];            // 会话列表 [{id, title, count, updatedAt}]
const CHAT_SESSION_KEY = "mianshi-chat-last-session"; // 记住上次所在会话（重启后不回到 default 吞掉所有消息）
$("chat-send").addEventListener("click", sendChat);
$("chat-input").addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });

const newSessionId = () => "s-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function rememberChatSession(sid) {
  try { if (sid) localStorage.setItem(CHAT_SESSION_KEY, String(sid)); } catch { /* ignore */ }
}
function rememberedChatSession() {
  try { return String(localStorage.getItem(CHAT_SESSION_KEY) || ""); } catch { return ""; }
}

/** 拉取并渲染指定会话的消息（清空日志重绘——多会话切换/启动恢复共用） */
async function renderChatSessionMessages(sid) {
  try {
    const r = await window.kanban.chatMessages(sid);
    chatHistory = (r.messages || []).filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role, content: String(m.content || "").slice(0, 500) }));
  } catch { chatHistory = []; }
  const log = $("chat-log");
  log.innerHTML = "";
  if (!chatHistory.length) {
    const empty = document.createElement("div");
    empty.className = "chat-msg bot";
    empty.innerHTML = `<div class="avatar">🎀</div><div class="msg-main"><div class="who">真白</div><div class="body">新的对话，说点什么吧～</div></div>`;
    log.appendChild(empty);
  } else {
    for (const m of chatHistory) addChatMsg(m.role, m.content);
  }
}

/** 渲染会话列表（药丸签：标题截断 + 消息数徽标；当前会话白底高亮；删除按钮随会话有效性启停） */
function renderChatSessionChips() {
  const list = $("chat-session-list");
  if (!list) return;
  if (!sessions.length) {
    list.innerHTML = `<div class="chat-session-empty">暂无历史会话</div>`;
  } else {
    list.innerHTML = sessions.map((s) => {
      const active = s.id === curSession;
      const count = Math.max(0, Number(s.count) || 0);
      const title = String(s.title || "新对话");
      return `<button type="button" class="chat-session-chip${active ? " active" : ""}" data-sid="${esc(s.id)}" title="${esc(title)}（${count} 条消息）" aria-pressed="${active ? "true" : "false"}"><span class="chat-session-title">${esc(title)}</span>${count ? `<span class="chat-session-count">${count}</span>` : ""}</button>`;
    }).join("");
    list.querySelectorAll(".chat-session-chip").forEach((el) => {
      el.addEventListener("click", () => { void switchChatSession(el.dataset.sid); });
    });
  }
  const del = $("chat-del-session");
  if (del) del.disabled = !sessions.some((s) => s.id === curSession);
}

async function loadChatSessions() {
  try {
    const r = await window.kanban.chatSessions();
    sessions = (r.sessions || []);
  } catch { /* 会话列表失败不影响对话 */ }
  renderChatSessionChips();
}

async function switchChatSession(sid) {
  if (!sid || sid === curSession) return;
  curSession = sid;
  rememberChatSession(sid);
  await renderChatSessionMessages(sid);
  await loadChatSessions();
}

/** 启动恢复：优先上次所在会话；否则选最近更新的会话（而非死守 default） */
async function initChatSessions() {
  let active;
  try {
    const r = await window.kanban.chatSessions();
    sessions = (r?.sessions || []);
    const remembered = rememberedChatSession();
    const inList = !!remembered && sessions.some((s) => String(s.id) === remembered);
    // 刚点「新对话」还没发首条消息的会话（s- 开头、尚未落库）也要保留
    const isFresh = !!remembered && /^s-/.test(remembered) && !inList;
    active = (inList || isFresh) ? remembered : (sessions[0]?.id || "default");
  } catch { /* 列表失败：仍按本地记忆恢复 */ active = rememberedChatSession() || "default"; }
  curSession = String(active || "default");
  rememberChatSession(curSession);
  await renderChatSessionMessages(curSession);
  await loadChatSessions();
}

$("chat-new-session").addEventListener("click", async () => {
  if ($("chat-input").value.trim()) { // 有输入先保护（新建会丢弃未发送内容）
    if (!(await window.__askConfirm("切换到新对话？当前输入框内容将保留（不会丢失已发送的聊天记录）。", { title: "新建对话" }))) return;
  }
  curSession = newSessionId();
  rememberChatSession(curSession);
  chatHistory = [];
  const log = $("chat-log");
  log.innerHTML = "";
  const empty = document.createElement("div");
  empty.className = "chat-msg bot";
  empty.innerHTML = `<div class="avatar">🎀</div><div class="msg-main"><div class="who">真白</div><div class="body">新的对话，说点什么吧～</div></div>`;
  log.appendChild(empty);
  await loadChatSessions();
});

$("chat-del-session").addEventListener("click", async () => {
  if (!sessions.some((s) => s.id === curSession)) return;
  if (!(await window.__askConfirm("删除当前会话？该会话的聊天记录将从本地删除（不可恢复）。", { title: "删除会话", okText: "删除", danger: true }))) return;
  try {
    await window.kanban.chatSessionDelete(curSession);
    await loadChatSessions();
    // 删完切到最近更新的剩余会话（都删光则回到 default 新对话）
    const next = sessions[0]?.id || "default";
    curSession = next;
    rememberChatSession(next);
    await renderChatSessionMessages(next);
    await loadChatSessions();
  } catch (e) {
    window.kanban.notify("💬 对话", "删除失败: " + String(e.message || e).slice(0, 60));
  }
});

// 启动：恢复上次会话并加载消息（不再固定 default）
initChatSessions();

function addChatMsg(role, text) {
  const log = $("chat-log");
  const div = document.createElement("div");
  div.className = "chat-msg " + role;
  // 真白回复是 Markdown（标题/列表/代码块/表格）→ 复用 renderMd 解析，聊天气泡内完整渲染
  div.innerHTML = `<div class="avatar">${role === "user" ? "👤" : "🎀"}</div><div class="msg-main"><div class="who">${role === "user" ? "你" : "真白"}</div><div class="body">${role === "user" ? esc(text) : renderMd(text)}</div></div>`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

async function sendChat() {
  const msg = $("chat-input").value.trim();
  if (!msg) return;
  $("chat-input").value = "";
  addChatMsg("user", msg);
  // 实时语音：流式句子级（预设优先 → GPT-SoVITS 本地合成），prepare/play 两阶段 + 预取流水线
  const speechQ = window.SpeechQueue ? window.SpeechQueue.createSpeechQueue({
    prepare: async (sentence) => {
      if (!voiceOn) return null;
      try { return await window.kanban.ttsSynth(sentence); } catch { return null; } // 失败 → 跳过本句
    },
    play: async (audio) => {
      if (audio && audio.ok && audio.path) {
        try { await window.kanban.ttsPlayFile(audio.path); } catch { /* 播放失败静默 */ }
      }
    },
  }) : null;
  let speechBuf = "";
  const flushSpeech = () => {
    if (!speechQ || !voiceOn) return;
    const tail = window.SpeechQueue.flushRest(speechBuf);
    if (tail) speechQ.push(tail);
    speechBuf = "";
  };
  const thinking = addChatMsg("bot", "🤔 真白思考中...");
  thinking.querySelector(".body").className = "body thinking";
  // agent 过程可视化：工具调用实时 chips（🔧 正在调 xx → ✅ 完成 / ⚠️ 失败）
  const toolsBox = document.createElement("div");
  toolsBox.className = "chat-tools";
  thinking.querySelector(".msg-main").appendChild(toolsBox);
  const toolChips = new Map(); // name -> {el, count}
  const addToolChip = (name, label, cls) => {
    let t = toolChips.get(name);
    if (!t) {
      const el = document.createElement("div");
      el.className = "chat-tool-chip " + (cls || "");
      el.textContent = label;
      toolsBox.appendChild(el);
      t = { el, count: 1 };
      toolChips.set(name, t);
    } else {
      t.count++;
      t.el.textContent = `${label} ×${t.count}`;
    }
    toolsBox.scrollTop = toolsBox.scrollHeight;
    return t;
  };
  // 工具展示名映射（agent 内部名 → 用户友好名）
  const TOOL_LABEL = {
    web_search: "🔍 联网搜索", search_posts: "📡 搜面经", search_knowledge: "📚 查知识库",
    fetch_page: "📄 抓取网页", plan_task: "📋 拆解计划", start_interview: "🎤 模拟面试",
    get_next_practice: "推荐一题",
    get_study_plan: "📖 查学习清单", get_recent_outputs: "🗂️ 查最近产出",
    search_questions: "❓ 搜题目", solve_question: "✍️ 解题讲解",
    ask_user: "❔ 问你", confirm: "🔐 权限确认", run_discover: "🤖 运行 agent",
    submit_answer: "💬 提交回答", end_interview: "🏁 结束面试", get_jobs_recommended: "💼 查岗位",
    summarize: "📝 提炼总结", classify: "🏷️ 分类", detect_questions: "🔎 识别题目",
  };
  const friendly = (name) => TOOL_LABEL[name] || `🔧 ${name.replace(/^mcp__[^_]+__/, "")}`;
  try {
    const r = await window.kanban.chatStream(msg, chatHistory, (ev) => {
      if (!ev || !ev.type) return;
      if (ev.type === "delta" && speechQ && voiceOn) {
        // 流式切句：完整句立即入队合成播报，残句累积
        speechBuf += String(ev.delta || "");
        const { sentences, rest } = window.SpeechQueue.splitSentences(speechBuf);
        if (sentences.length) { speechQ.push(sentences); speechBuf = rest; }
        return;
      }
      if (ev.type === "tool_start") {
        const label = `${friendly(ev.name)}${ev.args?.query ? `「${ev.args.query}」` : ev.args?.topic ? `「${ev.args.topic}」` : ev.args?.url ? "" : ""}`;
        addToolChip(ev.name, label + "…", "running");
      } else if (ev.type === "tool_done") {
        const practice = ev.name === "get_next_practice" ? ev.practice : null;
        if (practice?.challengeId && !toolsBox.querySelector(".chat-practice")) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "job-btn chat-practice";
          button.textContent = `开始练习 · ${practice.title}`;
          button.title = String(practice.reason || "");
          button.addEventListener("click", () => { void gotoChallenge(practice.challengeId, practice.mode); });
          toolsBox.appendChild(button);
        }
        const t = toolChips.get(ev.name);
        if (t) { t.el.classList.remove("running"); t.el.classList.add("ok"); t.el.textContent = t.el.textContent.replace(/…$/, " ✅"); }
      } else if (ev.type === "tool_error") {
        const t = toolChips.get(ev.name);
        if (t) { t.el.classList.remove("running"); t.el.classList.add("err"); t.el.textContent = t.el.textContent.replace(/…$/, ` ⚠️${ev.error ? " " + ev.error.slice(0, 30) : ""}`); }
        else addToolChip(ev.name, `${friendly(ev.name)} ⚠️`, "err");
      }
    }, curSession);
    chatHistory = r.history || [];
    flushSpeech(); // 流式已逐句播报，这里只 flush 句尾残句（不再整段重复 speak）
    thinking.querySelector(".body").className = "body";
    thinking.querySelector(".body").innerHTML = renderMd(r.reply || "（无回复）");
    loadChatSessions(); // 会话标题/时间刷新（新会话在此落库后出现）
  } catch (e) {
    thinking.querySelector(".body").textContent = "⚠️ " + e.message;
  }
}

// ============ 手动导入面经（别处获取的面经/文档 → 产出目录） ============
$("crawl-import")?.addEventListener("click", () => {
  $("import-overlay").classList.remove("hidden");
  $("import-title").focus();
});
$("import-close")?.addEventListener("click", () => $("import-overlay").classList.add("hidden"));
$("import-overlay")?.addEventListener("click", (e) => {
  if (e.target === $("import-overlay")) $("import-overlay").classList.add("hidden"); // 点遮罩关闭
});
// 选文件导入：支持 md/txt/html/docx/pdf（主进程解析 → 文本到内容区，文件名当标题）
$("import-file")?.addEventListener("click", () => $("import-file-input")?.click());
$("import-file-input")?.addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const btn = $("import-file");
  btn.disabled = true;
  btn.textContent = "解析中…";
  try {
    const buf = await f.arrayBuffer();
    const r = await window.kanban.parseImportFile(f.name, buf);
    if (r?.ok && r.text) {
      $("import-content").value = r.text.trim();
      if (!$("import-title").value.trim()) {
        $("import-title").value = f.name.replace(/\.(md|txt|html|htm|docx|pdf)$/i, "");
      }
      $("import-status").textContent = `✅ ${r.msg || "已解析"}（${r.text.length} 字符，可编辑后保存）`;
    } else {
      $("import-status").textContent = "⚠️ " + (r?.error || "解析失败");
    }
  } catch (err) {
    $("import-status").textContent = "⚠️ 读取文件失败: " + String(err?.message || err).slice(0, 60);
  } finally {
    btn.disabled = false;
    btn.textContent = "📄 选文件导入";
    e.target.value = ""; // 允许重复选同一文件
  }
});
$("import-save")?.addEventListener("click", async () => {
  const title = $("import-title").value.trim();
  const content = $("import-content").value.trim();
  if (!title || !content) { $("import-status").textContent = "⚠️ 标题和内容不能为空"; return; }
  const btn = $("import-save");
  btn.disabled = true;
  btn.textContent = "保存中…";
  try {
    const r = await fetch(API_BASE + "/api/output/import", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, content, source: $("import-source").value.trim() }),
    }).then((x) => x.json());
    if (r?.ok) {
      $("import-status").textContent = `✅ 已保存：${r.file}（面试/巡检自动识别）`;
      setTimeout(() => {
        $("import-overlay").classList.add("hidden");
        $("import-title").value = ""; $("import-source").value = ""; $("import-content").value = ""; $("import-status").textContent = "";
      }, 1500);
    } else {
      $("import-status").textContent = "⚠️ " + (r?.error || "保存失败");
    }
  } catch (err) {
    $("import-status").textContent = "⚠️ " + String(err?.message || err).slice(0, 80);
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 保存到产出";
  }
});

// ============ 爬取产出 ============
async function loadCrawlData() {
  const r = await window.kanban.getData();
  if (!r?.ok) return;
  loadStudyNotes(); // 讲解存档列表（面经产出转学习）
  const prog = r.progress || {};
  // 闭环清查修复：以**子进程真实存活**（crawlRunning）为准决定按钮态，progress.json 只作展示。
  // 原实现只看 progress.status：子进程被强杀时 progress.json 停在 running → 面板永远显示"爬取中"，
  // 且没有停止入口（本次新增 crawl-stop）。
  const running = !!r.crawlRunning || prog.status === "running";
  updateCrawlButtons(running);
  if (running) {
    $("crawl-progress").textContent = "🔍 " + (prog.message || "爬取中...");
    $("crawl-bar-wrap").classList.remove("hidden");
    const pct = prog.total ? Math.min(100, Math.round(prog.current / prog.total * 100)) : 8;
    $("crawl-bar").style.width = pct + "%";
  } else if (prog.status === "done") {
    $("crawl-progress").textContent = "✅ " + (prog.message || "完成");
    $("crawl-bar-wrap").classList.remove("hidden");
    $("crawl-bar").style.width = "100%";
  } else if (prog.status === "error") {
    // 失败/中断/手动停止：如实显示（此前一律显示"暂无任务"，失败被抹掉）
    $("crawl-progress").textContent = "⚠️ " + (prog.message || "上次爬取失败");
    $("crawl-bar-wrap").classList.add("hidden");
  } else {
    $("crawl-progress").textContent = "暂无任务";
    $("crawl-bar-wrap").classList.add("hidden");
  }
  const files = r.files || [];
  $("file-list").innerHTML = files.length
    ? files.slice(0, 12).map((f) => `
      <div class="file-item">
        <span class="tag">${esc(f.company || "?")}</span>
        <span class="t">${esc(f.title || "")}</span>
        <span style="color:#6c6c7c;font-size:10px">${esc(f.dir || "")}</span>
      </div>`).join("")
    : '<div style="color:#5f5e5a;font-size:12px">暂无产出</div>';
  // 今日推荐（笔试/面经轮转建议；点击用系统默认程序打开）
  const reco = r.plan || {};
  const recoItems = [...(reco.bishi || []).map((f) => ({ ...f, tag: "笔试" })), ...(reco.mianshi || []).map((f) => ({ ...f, tag: "面经" }))];
  if (recoItems.length) {
    $("today-reco").classList.remove("hidden");
    $("today-reco-body").innerHTML = recoItems.map((f) => `
      <div class="file-item" data-path="${esc(f.path || "")}" style="cursor:pointer;" title="点击打开查看">
        <span class="tag reco-${f.tag === "笔试" ? "bishi" : "mianshi"}">${f.tag}</span>
        <span class="t">${esc(f.title || f.file || "")}</span>
      </div>`).join("");
    // 事件委托：点击推荐项 → 系统默认程序打开（openFile 白名单限 output/data）
    $("today-reco-body").onclick = (e) => {
      const item = e.target.closest(".file-item");
      if (item?.dataset?.path) window.kanban.openFile(item.dataset.path);
    };
  } else {
    $("today-reco").classList.add("hidden");
    $("today-reco-body").onclick = null;
  }
  // 使用统计（对话/复习/面试）
  try {
    const s = await window.kanban.getStats();
    if (s?.ok && s.stats) {
      $("stats-row").innerHTML = `
        <div class="stat-chip">💬 对话 <b>${s.stats.chats || 0}</b></div>
        <div class="stat-chip">📝 复盘 <b>${s.stats.reviewsDone || 0}</b></div>
        <div class="stat-chip">🎤 面试 <b>${s.stats.interviewsDone || 0}</b></div>
        <div class="stat-chip">📚 复习 <b>${r.review?.total || 0}</b></div>`;
    }
  } catch { /* ignore */ }
  // 可观测性：LLM 调用统计 + 成本估算（DeepSeek 官方价目可调：输入 $0.14/M、输出 $0.28/M）
  try {
    const o = await window.kanban.getObservability();
    if (o?.ok && o.llm) {
      const l = o.llm;
      // 成本估算（USD，按输入 $0.14/M + 输出 $0.28/M，缓存命中约 1/10 未单列——保守估算）
      const estCostUsd = (Number(l.totalInputTokens || 0) / 1e6 * 0.14) + (Number(l.totalOutputTokens || 0) / 1e6 * 0.28);
      const roleBreakdown = (l.byRole || []).map((r) =>
        `<span class="tag" style="margin-right:4px">${esc(r.role)} ${r.calls}次/${((r.inputTokens + r.outputTokens) / 1000).toFixed(0)}k</span>`).join("");
      $("obs-row").innerHTML = `
        <div class="stat-chip">⚡ LLM 调用 <b>${l.total}</b></div>
        <div class="stat-chip">⏱️ 总耗时 <b>${(l.totalDurationMs / 1000).toFixed(1)}s</b></div>
        <div class="stat-chip">📥 输入 <b>${(l.totalInputTokens / 1000).toFixed(1)}k</b></div>
        <div class="stat-chip">📤 输出 <b>${(l.totalOutputTokens / 1000).toFixed(1)}k</b></div>
        <div class="stat-chip" title="按 DeepSeek 官方价目估算（输入 $0.14/M token，输出 $0.28/M token）">💰 约 <b>$${estCostUsd.toFixed(3)}</b></div>
        <div class="stat-chip ${l.fail > 0 ? "chip-fail" : ""}">❌ 失败 <b>${l.fail}</b></div>
        <div style="flex-basis:100%;display:flex;flex-wrap:wrap;gap:4px;font-size:11px;color:#6c6c7c;">${roleBreakdown}</div>`;
      // 最近调用
      $("obs-list").innerHTML = (l.recent || []).map((r2) => `
        <div class="obs-item">
          <span class="tag ${r2.ok ? "" : "tag-fail"}">${r2.ok ? "✅" : "❌"} ${esc(r2.role)}</span>
          <span class="t">${esc(String(r2.model || "").slice(0, 22))}${r2.stream ? " ⤳" : ""}</span>
          <span style="color:#6c6c7c;font-size:10px">${r2.durationMs}ms ${r2.input_tokens ? "· " + r2.input_tokens + "→" + (r2.output_tokens || 0) + "tok" : ""}</span>
        </div>`).join("") || '<div style="color:#5f5e5a;font-size:12px">暂无调用记录</div>';
    }
  } catch { /* ignore */ }
  // 上下文计量（当前对话用量，防上下文盲区）
  try {
    const cm = await fetch(API_BASE + "/api/context-meter").then((r) => r.json());
    const meter = document.getElementById("ctx-meter");
    if (meter && cm?.ok) {
      const ratio = cm.ratio || 0;
      const color = ratio > 70 ? "#e05a5a" : ratio > 40 ? "#e0a03a" : "#5fd85f";
      meter.innerHTML = `
        <div style="display:flex;gap:8px;align-items:center;font-size:12px;color:#6a6790;">
          <span>🧠 对话上下文</span>
          <div style="flex:1;max-width:220px;height:8px;background:rgba(255,255,255,.1);border-radius:4px;overflow:hidden;">
            <div style="width:${ratio}%;height:100%;background:${color};transition:width .4s;"></div>
          </div>
          <span>${cm.current.toLocaleString()} tok / ${(cm.budget / 1000).toFixed(0)}k（${ratio}%）</span>
          <span style="color:#6a6790">消息 ${cm.messages} 条 · ${cm.rounds} 轮${ratio >= 30 ? " · 已触发压缩阈值" : ""}</span>
        </div>`;
    }
  } catch { /* ignore */ }
  // 自动巡检配置（开关/频率/状态）
  loadPatrolConfig();
  // 定时任务（持久化调度：列出/启停/立即运行——此前整层调度没有任何入口）
  loadScheduledJobs();
  // 系统自检报告（表堆积/产出污染/巡检停摆/LLM 失败率）
  loadSelfCheck();
  // 面试历史（点击展开完整复盘 + 五维雷达）+ 删除终态
  loadIhInChat();
}

// 面板「对话/自检」区的历史复盘列表渲染 + 删除（抽出为独立函数：删除后重渲染用）
// 与 panel-study.js 走同一 HTTP 路由 /api/interview/history/delete（三态不各自造删除逻辑）
async function loadIhInChat() {
  const box = $("interview-history");
  if (!box) return;
  try {
    const h = await window.kanban.interviewHistory();
    const list = (h?.history || []).slice(-5).reverse();
    box.innerHTML = list.length
      ? list.map((it) => {
          const dims = DIM_LABELS.map(([k, l]) => [k, l, Math.round((it.dims || {})[k] ?? 0)]);
          const dimsBars = dims.map(([_k, l, v]) => scoreBarHtml(l, v)).join("");
          return `
        <div class="iv-hist-item">
          <div class="iv-hist-head">${esc(it.position || "模拟面试")} · ${esc(it.role || "")} · ${it.rounds || 0} 轮
            <span class="iv-hist-score">均分 ${it.avg ?? it.avgScore ?? "-"}</span>
            ${it.report ? `<button class="iv-hist-expand">详情 ▾</button>` : ""}
            ${it.id ? `<button class="iv-hist-del" data-id="${esc(String(it.id))}" data-label="${esc(it.position || "模拟面试")}">🗑 删除</button>` : ""}</div>
          ${it.report ? `<div class="iv-hist-report">${esc(it.report).slice(0, 120)}${it.report.length > 120 ? "..." : ""}</div>` : ""}
          <div class="iv-hist-detail hidden">
            <div class="iv-hist-dims">${dimsBars}</div>
            <div class="iv-radar-wrap small"><canvas width="210" height="170"></canvas></div>
            <div class="iv-hist-full">${esc(it.report || "")}</div>
          </div>
        </div>`;
        }).join("")
      : '<div style="color:#5f5e5a;font-size:12px">暂无面试记录，去「🎤 模拟面试」来一场吧</div>';
    // 展开/收起 + 雷达图（dims 已存在 item.dataset 上）
    box.querySelectorAll(".iv-hist-item").forEach((item) => {
      const btn = item.querySelector(".iv-hist-expand");
      if (!btn) return;
      btn.addEventListener("click", () => {
        const detail = item.querySelector(".iv-hist-detail");
        const hidden = detail.classList.toggle("hidden");
        btn.textContent = hidden ? "详情 ▾" : "收起 ▴";
        if (!hidden) {
          const canvas = detail.querySelector("canvas");
          try {
            const d = JSON.parse(item.dataset.dims || "{}");
            drawIvRadar(canvas, DIM_LABELS.map(([k, l]) => [k, l, Math.round(d[k] ?? 0)]));
          } catch { /* ignore */ }
        }
      });
    });
    // 删除入口：二次确认用 confirm，删除后刷新 + 真实结果反馈
    box.querySelectorAll(".iv-hist-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const { id, label } = btn.dataset;
        if (!id || !(await window.__askConfirm(`确定删除这场复盘「${String(label || "模拟面试")}」吗？不可恢复。`, { title: "删除复盘", okText: "删除", danger: true }))) return;
        try {
          const r = await fetch(API_BASE + "/api/interview/history/delete", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id }),
          });
          const j = await r.json().catch(() => ({}));
          if (r.ok && j?.ok) {
            window.kanban.notify("🗑 历史复盘", "已删除该场复盘");
            loadIhInChat(); // DB + 内存镜像皆删，重渲染不再出现
          } else {
            window.kanban.notify("🗑 历史复盘", j?.error || `删除失败（HTTP ${r.status}）`);
          }
        } catch (e) {
          window.kanban.notify("🗑 历史复盘", "删除异常: " + String(e?.message || e).slice(0, 60));
        }
      });
    });
    // 把 dims 存到 item 上（雷达图展开时用）
    list.forEach((it, i) => {
      const item = box.querySelectorAll(".iv-hist-item")[i];
      if (item) item.dataset.dims = JSON.stringify(it.dims || {});
    });
  } catch { /* ignore */ }
}

// ============ 讲解存档（面经产出转学习：列表 + 转学习按钮 + 已转标记） ============
async function loadStudyNotes() {
  const box = $("notes-list");
  if (!box) return;
  try {
    const r = await fetch(API_BASE + "/api/study-notes");
    const j = await r.json();
    if (!j?.ok) return;
    const notes = j.notes || [];
    box.innerHTML = notes.length
      ? notes.slice(0, 30).map((n) => `
        <div class="file-item">
          <span class="tag ${n.inPlan ? "" : "tag-fail"}">${n.inPlan ? "✅ 已转" : "📥 待转"}</span>
          <span class="t" title="${esc(n.file)}">${esc(n.topic)}</span>
          <span style="color:#6c6c7c;font-size:10px">${(n.size / 1024).toFixed(1)}KB</span>
          ${n.inPlan ? "" : `<button class="job-btn notes-learn-one" data-file="${esc(n.file)}" style="font-size:10px;padding:1px 6px;">转学习</button>`}
        </div>`).join("")
      : '<div style="color:#5f5e5a;font-size:12px">暂无讲解存档（清单条目点「讲解」后生成）</div>';
    box.querySelectorAll(".notes-learn-one").forEach((b) => {
      b.addEventListener("click", async () => {
        try {
          const rr = await fetch(API_BASE + "/api/study-notes/to-plan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ file: b.dataset.file }),
          });
          const jj = await rr.json();
          window.kanban.notify("📥 转学习", jj.added > 0 ? `已加入学习清单：${b.dataset.file}` : (jj.skipped || "已在清单"));
          loadStudyNotes();
        } catch { window.kanban.notify("📥 转学习", "转学习失败，请稍后重试"); }
      });
    });
  } catch { /* widget 未启动忽略 */ }
}

$("notes-learn-all")?.addEventListener("click", async () => {
  try {
    const rr = await fetch(API_BASE + "/api/study-notes/to-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    const jj = await rr.json();
    window.kanban.notify("📥 全部转学习", `共 ${jj.total ?? 0} 篇：新增 ${jj.added ?? 0} 条，已转跳过 ${jj.skipped ?? 0} 条`);
    loadStudyNotes();
  } catch { window.kanban.notify("📥 全部转学习", "转学习失败，请稍后重试"); }
});

// 爬取中 → 禁用「开始爬取」、启用「停止爬取」（互斥闸门在 widget.mjs：并发 discover 会各拉一个 chromium）
function updateCrawlButtons(running) {
  const run = $("crawl-run"), stop = $("crawl-stop");
  if (!run || !stop) return;
  run.disabled = running;
  run.textContent = running ? "🔍 爬取中…" : "🔍 开始爬取";
  stop.disabled = !running;
}

$("crawl-run").addEventListener("click", async () => {
  const btn = $("crawl-run");
  btn.disabled = true;
  try {
    const r = await window.kanban.runDiscover();
    // 闭环清查修复：原实现无条件显示"爬取已启动"——后端 409（已有任务在跑）时也在骗用户
    if (r?.ok === false) {
      $("crawl-progress").textContent = "⚠️ " + String(r.error || "启动失败").slice(0, 80);
      window.kanban.notify("🔍 爬取", String(r.error || "启动失败").slice(0, 60));
      await loadCrawlData(); // 拉真实状态回填按钮态
      return;
    }
    $("crawl-progress").textContent = "🔍 爬取已启动...";
    $("crawl-bar-wrap").classList.remove("hidden");
    updateCrawlButtons(true);
  } catch (e) {
    $("crawl-progress").textContent = "⚠️ " + String(e.message || e).slice(0, 80);
    btn.disabled = false;
  }
});
$("crawl-stop").addEventListener("click", async () => {
  const stop = $("crawl-stop");
  stop.disabled = true;
  stop.textContent = "⏹ 停止中…";
  try {
    const r = await window.kanban.stopDiscover();
    if (r?.ok === false) {
      window.kanban.notify("⏹ 停止爬取", String(r.error || "停止失败").slice(0, 60));
    } else {
      window.kanban.notify("⏹ 停止爬取", "已停止（爬取进程树已回收，进度置为中断）");
    }
    await loadCrawlData();
  } catch (e) {
    window.kanban.notify("⏹ 停止爬取", String(e.message || e).slice(0, 60));
  } finally {
    stop.textContent = "⏹ 停止爬取";
    stop.disabled = false;
  }
});
$("crawl-output").addEventListener("click", () => window.kanban.openOutput());

// ============ 自动巡检设置 ============
async function loadPatrolConfig() {
  try {
    const r = await window.kanban.patrolConfig();
    if (!r?.ok) { $("patrol-status").textContent = "⚠️ " + (r?.error || "读取失败"); return; }
    const sel = $("patrol-interval");
    $("patrol-enabled").checked = !!r.enabled;
    // 防御（同 renderPatrolStatus）：缺失/非法 intervalMin 不要写进 value 与选项文案——
    // 否则下拉里会出现"undefined 分钟"选项（视觉复核实测）
    const iv = Number(r.intervalMin);
    const ivText = Number.isFinite(iv) && iv > 0 ? String(iv) : "";
    if (ivText) {
      sel.value = ivText;
      if (sel.value !== ivText) { // 自定义频率不在预设下拉里 → 追加选项
        const opt = document.createElement("option");
        opt.value = ivText;
        opt.textContent = `${ivText} 分钟`;
        sel.appendChild(opt);
        sel.value = ivText;
      }
    }
    renderPatrolStatus(r);
  } catch (e) {
    $("patrol-status").textContent = "⚠️ " + String(e.message || e).slice(0, 60);
  }
}
function renderPatrolStatus(cfg) {
  const fmt = (ts) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—");
  // 防御：后端字段缺失/为 0 时不要渲染出字面量 "undefined"（2026-09-16 视觉复核实测踩到——
  // 缺 intervalMin 时状态行显示"每 undefined 分钟"、下拉里出现"undefined 分钟"选项）
  const iv = Number(cfg?.intervalMin);
  const intervalText = Number.isFinite(iv) && iv > 0 ? String(iv) : "—";
  const parts = [
    `当前配置：${cfg?.enabled ? "开启" : "关闭"} · 每 ${intervalText} 分钟`,
    `上次巡检：${fmt(cfg?.lastRun)}`,
    `下次巡检：${cfg?.enabled && cfg?.nextRun ? fmt(cfg.nextRun) : "—"}`,
  ];
  if (cfg?.note) parts.push(`（${esc(cfg.note)}）`);
  $("patrol-status").innerHTML = parts.join("　");
}
async function savePatrolConfig(patch, tip) {
  try {
    const r = await window.kanban.patrolConfig(patch);
    if (!r?.ok) {
      window.kanban.notify("🛰️ 自动巡检", "保存失败：" + (r?.error || "未知错误"));
      loadPatrolConfig(); // 回滚到服务端实际配置
      return;
    }
    renderPatrolStatus(r);
    if (tip) window.kanban.notify("🛰️ 自动巡检", tip);
  } catch (e) {
    window.kanban.notify("🛰️ 自动巡检", "保存失败：" + String(e.message || e).slice(0, 60));
    loadPatrolConfig();
  }
}
$("patrol-enabled").addEventListener("change", () => {
  savePatrolConfig({ enabled: $("patrol-enabled").checked }, $("patrol-enabled").checked ? "自动巡检已开启" : "自动巡检已关闭");
});
$("patrol-interval").addEventListener("change", () => {
  savePatrolConfig({ intervalMin: parseInt($("patrol-interval").value, 10) }, `巡检频率已改为每 ${$("patrol-interval").value} 分钟`);
});
$("patrol-run").addEventListener("click", async () => {
  try {
    const r = await window.kanban.patrolRun();
    if (r?.ok) {
      $("patrol-run").textContent = "⏳ 已触发…";
      setTimeout(() => { $("patrol-run").textContent = "🚀 立即巡检"; }, 2000);
      window.kanban.notify("🛰️ 自动巡检", "已触发一次巡检，可在爬取产出/日志查看结果");
    } else {
      window.kanban.notify("🛰️ 自动巡检", "触发失败：" + (r?.error || "未知错误"));
    }
  } catch (e) {
    window.kanban.notify("🛰️ 自动巡检", "触发失败：" + String(e.message || e).slice(0, 60));
  }
});

// ============ 定时任务（scheduled_jobs 持久化调度） ============
// 闭环清查修复：调度器一直在 tick（每分钟 checkDue），种子任务却恒 enabled:false，
// 而**没有任何入口**能列出/启用它们——整层调度不可达。这里补上爬取 Tab（自动巡检卡片下方）的管理入口。
async function loadScheduledJobs() {
  const statusEl = $("sched-jobs-status"), listEl = $("sched-jobs-list");
  if (!statusEl || !listEl) return;
  try {
    const r = await window.kanban.scheduledJobs();
    if (!r?.ok) { statusEl.textContent = "⚠️ " + (r?.error || "读取失败"); listEl.innerHTML = ""; return; }
    const jobs = r.jobs || [];
    if (!jobs.length) {
      statusEl.textContent = "暂无定时任务（宿主启动时会种入「自动巡检 / 每日技术资讯摘要」）";
      listEl.innerHTML = "";
      return;
    }
    statusEl.textContent = `共 ${jobs.length} 个任务 · 已启用 ${jobs.filter((j) => j.enabled).length} 个（调度器每分钟检查一次到期任务）`;
    const fmt = (ts) => (ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "—");
    listEl.innerHTML = jobs.map((j) => {
      const reason = j.config?.disabled_reason ? ` · 自动停用原因：${esc(j.config.disabled_reason)}` : "";
      return `
      <div class="job-item" style="margin-bottom:4px;">
        <div class="job-head">
          <b style="font-size:12px;">${esc(j.name || j.id)}</b>
          <span class="job-badge">${esc(j.job_type)}</span>
          <span class="job-badge">${esc(j.schedule_spec)}</span>
        </div>
        <div class="job-meta">上次：${esc(fmt(j.last_run_at))} · 下次：${esc(j.enabled ? fmt(j.next_run_at) : "—")} · 连续失败 ${Number(j.consecutive_failures) || 0}${reason}</div>
        <div class="job-actions">
          <button class="job-btn sched-toggle" data-id="${esc(j.id)}" data-enabled="${j.enabled ? "0" : "1"}">${j.enabled ? "⏸ 停用" : "▶️ 启用"}</button>
          <button class="job-btn sched-run" data-id="${esc(j.id)}" title="立即运行一次（不等下一个排程点，用于验证任务真能跑）">▶ 立即运行</button>
        </div>
      </div>`;
    }).join("");
    listEl.querySelectorAll(".sched-toggle").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const r2 = await window.kanban.scheduledJobsToggle(btn.dataset.id, btn.dataset.enabled === "1");
          if (r2?.ok === false) window.kanban.notify("⏱️ 定时任务", String(r2.error || "操作失败").slice(0, 60));
          else window.kanban.notify("⏱️ 定时任务", btn.dataset.enabled === "1" ? "已启用（已排入下次运行）" : "已停用");
        } catch (e) {
          window.kanban.notify("⏱️ 定时任务", String(e.message || e).slice(0, 60));
        }
        loadScheduledJobs();
      });
    });
    listEl.querySelectorAll(".sched-run").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "⏳ 运行中…";
        try {
          const r2 = await window.kanban.scheduledJobsRun(btn.dataset.id);
          // 如实反馈：失败（含无执行器）不报成功
          window.kanban.notify("⏱️ 定时任务", r2?.ok ? "已运行一次，可在产出/日志查看结果" : "运行失败：" + String(r2?.error || "未知错误").slice(0, 60));
        } catch (e) {
          window.kanban.notify("⏱️ 定时任务", "运行失败：" + String(e.message || e).slice(0, 60));
        }
        loadScheduledJobs();
      });
    });
  } catch (e) {
    statusEl.textContent = "⚠️ " + String(e.message || e).slice(0, 60);
  }
}

// ============ 系统自检（自行发现隐患：表堆积/产出污染/巡检停摆/LLM 失败率） ============
async function loadSelfCheck() {
  try {
    const r = await fetch(API_BASE + "/api/self-check");
    const j = await r.json();
    renderSelfCheck(j.report);
  } catch (e) {
    $("self-check-status").textContent = "⚠️ " + String(e.message || e).slice(0, 60);
  }
}
function renderSelfCheck(report) {
  const statusEl = $("self-check-status");
  const issuesEl = $("self-check-issues");
  const timeEl = $("self-check-time");
  if (!report) { statusEl.textContent = "还没跑过自检——点「🔄 立即检查」或等启动后 1 分钟自动首检"; issuesEl.innerHTML = ""; timeEl.textContent = ""; return; }
  const fmt = new Date(report.at).toLocaleString("zh-CN", { hour12: false });
  timeEl.textContent = `（${fmt}）`;
  const warns = report.issues || [];
  if (!warns.length) {
    statusEl.textContent = `✅ 全部正常（${(report.checks || []).length} 项检查）`;
    issuesEl.innerHTML = (report.checks || []).map((c) =>
      `<div style="color:#4a7a5c;">✓ ${esc(c.name)}：${esc(c.detail)}</div>`).join("");
    return;
  }
  statusEl.textContent = `⚠️ 发现 ${warns.length} 个问题（自动修复 ${warns.filter((i) => i.fixed).length} 个）`;
  issuesEl.innerHTML = warns.map((i) => `
    <div style="color:${i.fixed ? "#4a7a5c" : "#d98a3d"};margin-top:4px;">
      ${i.fixed ? "🔧" : "⚠️"} <b>${esc(i.name)}</b>：${esc(i.detail)}
      ${i.fixed ? '<span style="color:#6a6790;">（已自动修复）</span>' : ""}
    </div>`).join("");
}
$("self-check-btn")?.addEventListener("click", async () => {
  const btn = $("self-check-btn");
  btn.disabled = true;
  btn.textContent = "⏳ 检查中…";
  try {
    const r = await fetch(API_BASE + "/api/self-check", { method: "POST" });
    const j = await r.json();
    // j 本身就是报告 {ok, at, issues, checks}：ok 是"检查全绿"标记，不是"请求成功"——
    // 曾按 ok 分支导致发现任何问题都被误报成"⚠️ 检查失败"（请求实际成功，异常走 catch）
    renderSelfCheck(j);
    if (j.issues?.length) window.kanban.notify("🔍 系统自检", `发现 ${j.issues.length} 个问题（自动修复 ${j.issues.filter((i) => i.fixed).length} 个）`);
    else window.kanban.notify("🔍 系统自检", "全部正常");
  } catch (e) {
    $("self-check-status").textContent = "⚠️ " + String(e.message || e).slice(0, 60);
  } finally {
    btn.disabled = false;
    btn.textContent = "🔄 立即检查";
  }
});

// ============ 语音开关 ============
let voiceOn = true;
$("voice-btn").addEventListener("click", () => {
  voiceOn = !voiceOn;
  window.kanban.setVoiceEnabled(voiceOn);   // 面板本地语音（对话/复习反馈）
  window.kanban.setGlobalVoice?.(voiceOn);  // 全局广播（桌宠同步静音）
  $("voice-btn").textContent = voiceOn ? "🔊" : "🔇";
});
$("refresh-btn").addEventListener("click", () => {
  loadCrawlData();
  loadStudyPlan();
});
// ⚙️ 齿轮：设置中心（方向/简历/邮箱/巡检/桌宠/数据维护）
$("settings-gear")?.addEventListener("click", () => switchTab("settings"));

// ============ 工具 ============
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ============ 讲解弹层字号调节（localStorage 记忆） ============
const SD_FONT_MIN = 9, SD_FONT_MAX = 22, SD_FONT_STEP = 1;
function sdFontSize() {
  const v = parseInt(localStorage.getItem("sd-font-size") || "", 10);
  return v >= SD_FONT_MIN && v <= SD_FONT_MAX ? v : 13;
}
function applySdFontSize() {
  document.documentElement.style.setProperty("--sd-font-size", sdFontSize() + "px");
}
function changeSdFont(delta) {
  const next = Math.min(SD_FONT_MAX, Math.max(SD_FONT_MIN, sdFontSize() + delta));
  localStorage.setItem("sd-font-size", String(next));
  applySdFontSize();
}
document.getElementById("sd-font-plus")?.addEventListener("click", () => changeSdFont(SD_FONT_STEP));
document.getElementById("sd-font-minus")?.addEventListener("click", () => changeSdFont(-SD_FONT_STEP));
applySdFontSize();

// ============ 权限审批（human-in-the-loop） ============
// agent 请求执行敏感工具（solve_question / record_interview_topics）时，
// 顶部弹出确认条，用户决定 拒绝/允许/本会话允许（对标 Claude Code permission）
let currentApproval = null;

async function checkApprovals() {
  try {
    const r = await fetch(API_BASE + "/api/approval-pending");
    const j = await r.json();
    const first = j?.pending?.[0] || null;
    const bar = document.getElementById("approval-bar");
    if (!bar) return;
    if (first && !currentApproval) {
      currentApproval = first;
      const nameMap = { solve_question: "生成完整讲解", record_interview_topics: "记录面试知识点" };
      document.getElementById("approval-text").textContent =
        `真白想执行：${nameMap[first.toolName] || first.toolName} —— ${first.reason || ""}`;
      bar.hidden = false;
    } else if (!first && currentApproval) {
      currentApproval = null;
      bar.hidden = true;
    }
  } catch { /* 服务未就绪忽略 */ }
}

async function sendApproval(action) {
  if (!currentApproval) return;
  const allow = action !== "deny";
  const session = action === "allow-session";
  try {
    await fetch(API_BASE + "/api/approval", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolName: currentApproval.toolName, allow, session }),
    });
  } catch { /* ignore */ }
  currentApproval = null;
  document.getElementById("approval-bar").hidden = true;
  setTimeout(checkApprovals, 800); // 立即查下一个
}

document.querySelectorAll(".approval-btn").forEach((btn) => {
  btn.addEventListener("click", () => sendApproval(btn.dataset.action));
});

// ============ 提问条（agent 的 ask_user / plan_mode 挂起等待点选） ============
let currentAsk = null;

async function checkAsks() {
  try {
    const r = await fetch(API_BASE + "/api/ask/pending");
    const j = await r.json();
    const first = j?.asks?.[0] || null;
    const bar = document.getElementById("ask-bar");
    if (!bar) return;
    if (first && !currentAsk) {
      currentAsk = first;
      document.getElementById("ask-text").textContent = first.kind === "plan" ? first.question : `❓ ${first.question}`;
      const optsBox = document.getElementById("ask-options");
      optsBox.innerHTML = (first.options || []).map((o, i) => `
        <button class="approval-btn" data-opt="${esc(o.label)}" data-idx="${i}" title="${esc(o.description || "")}"
          style="background:${o.label.startsWith("✅") ? "rgba(80,200,120,.2)" : o.label.startsWith("❌") ? "rgba(220,80,80,.2)" : "rgba(109,79,216,.25)"}">${esc(o.label)}</button>`).join("");
      optsBox.querySelectorAll("button[data-opt]").forEach((btn) => {
        btn.addEventListener("click", () => sendAskAnswer(btn.dataset.opt));
      });
      bar.hidden = false;
    } else if (!first && currentAsk) {
      currentAsk = null;
      bar.hidden = true;
    }
  } catch { /* 服务未就绪忽略 */ }
}

async function sendAskAnswer(label) {
  if (!currentAsk) return;
  try {
    await fetch(API_BASE + "/api/ask/answer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: currentAsk.id, selected: [label] }),
    });
  } catch { /* ignore */ }
  currentAsk = null;
  document.getElementById("ask-bar").hidden = true;
  setTimeout(checkAsks, 800);
}

// ============ 一键重启（改代码后点它即生效：自动检测并重建前端 bundle + 重启桌宠/后台服务） ============
document.getElementById("restart-btn")?.addEventListener("click", async () => {
  if (!(await window.__askConfirm("确定重启桌宠吗？\n后台服务会一并重启（约 3-5 秒）。改过前端代码会自动重新构建，点这个就能生效。", { title: "重启桌宠", okText: "重启" }))) return;
  const btn = document.getElementById("restart-btn");
  btn.disabled = true;
  btn.textContent = "⏳";
  try {
    const r = await window.kanban.restartApp();
    // 重启失败（主进程返回错误，如构建/杀进程异常）→ 明确提示，不静默卡死
    if (r && r.ok === false) window.kanban.notify("🔄 重启失败", r.error || "未知错误，请看面板控制台");
  } catch (err) {
    window.kanban.notify("🔄 重启失败", String(err?.message || err).slice(0, 80));
  } finally {
    // 进程未退出（失败）时恢复按钮可点；正常重启时进程已退出，这里不会执行到
    btn.disabled = false;
    btn.textContent = "🔄 一键重启";
  }
});

// ============ 服务版本检测（后台 widget 是旧进程时提示重启桌宠） ============
async function checkServiceVersion() {
  try {
    const r = await fetch(API_BASE + "/api/health", { cache: "no-store" });
    const j = await r.json();
    const warn = document.getElementById("service-warn");
    if (!warn) return;
    // 旧版 widget 无 version 字段 → 提示（面板是新代码但后台是旧进程）
    if (j?.ok && !j.version) {
      document.getElementById("service-warn-text").textContent =
        "⚠️ 后台服务是旧版本（面板已更新但 widget 未重启）——功能可能异常，请重启桌宠：托盘退出后重新运行 start-kanban.bat";
      warn.hidden = false;
    } else if (!j?.ok) {
      document.getElementById("service-warn-text").textContent = "⚠️ 后台服务未响应，请确认桌宠已启动";
      warn.hidden = false;
    }
  } catch { /* 服务未启动：其他请求也会失败，不重复提示 */ }
}

document.getElementById("service-warn-close")?.addEventListener("click", () => {
  document.getElementById("service-warn").hidden = true;
});
// ============ 桌宠形象（Live2D 模型切换） ============
async function loadMascotModels() {
  try {
    const r = await window.kanban.mascotModels();
    if (!r?.ok || !Array.isArray(r.models) || !r.models.length) return;
    const box = document.getElementById("mascot-models");
    const cur = document.getElementById("mascot-current");
    if (!box) return;
    if (cur) cur.textContent = "· 当前：" + (r.models.find((m) => m.path === r.current)?.name || "默认");
    box.innerHTML = r.models.map((m) => `
      <button class="job-btn mascot-btn" data-path="${esc(m.path)}" data-name="${esc(m.name)}"
        style="${m.path === r.current ? "background:linear-gradient(135deg,#8a5adc,#6d4fd8);color:#fff;" : ""}">${esc(m.name)}</button>`).join("");
    box.querySelectorAll(".mascot-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const res = await window.kanban.mascotSetModel(btn.dataset.path);
        if (res?.ok) {
          window.kanban.notify("🎀 桌宠形象", `已切换为 ${res.model.name}，桌宠立即生效`);
          loadMascotModels();
        } else {
          window.kanban.notify("🎀 桌宠形象", String(res?.error || "切换失败").slice(0, 60));
        }
      });
    });
  } catch { /* 主进程未就绪忽略 */ }
}

// ============ 任务清单（agent todo：多步任务可见进度） ============
async function loadTodo() {
  try {
    const r = await fetch(API_BASE + "/api/todo");
    const j = await r.json();
    const box = document.getElementById("todo-box");
    if (!box) return;
    const items = j?.items || [];
    if (!items.length) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    const done = items.filter((i) => i.done).length;
    document.getElementById("todo-progress").textContent = `（${done}/${items.length}）`;
    document.getElementById("todo-items").innerHTML = items.map((i, _idx) => `
      <div style="display:flex;gap:6px;align-items:center;">
        <span>${i.done ? "✅" : "⬜"}</span>
        <span style="${i.done ? "text-decoration:line-through;color:#6a6790" : "color:#4a4a62"}">${esc(i.content)}</span>
      </div>`).join("");
  } catch { /* ignore */ }
}







