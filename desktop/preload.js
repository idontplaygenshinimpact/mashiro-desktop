// preload：安全桥接 IPC
// Phase 2 §3.5：类型契约（kanban-api.d.ts 声明全量 API；checkJs 校验实现与声明一致）
/// <reference path="./kanban-api.d.ts" />
const { contextBridge, ipcRenderer } = require("electron");

let voiceEnabled = true; // 语音开关（渲染层可切换）

// 从启动参数读取模型路径
const modelArg = process.argv.find((a) => a.startsWith("--model-path="));
const modelPath = modelArg ? modelArg.split("=").slice(1).join("=") : "";

// SSE 流封装：订阅 chunk 事件 + 120s 安全超时（防止 invoke 永不 settle 时监听器泄漏）
// onEvent 可选：透传非 delta 的自定义事件（如缓存命中 cache）
// 并发隔离：每次调用分配自增 token，channel 动态化为 `channel:token`（主进程按 token 定向转发）——
// 曾共享 channel 广播：快速切换讲解时两个流的 chunk 互相串线，A 流内容渲染进 B 流弹窗
let streamSeq = 0;
function streamPromise({ channel, invokeName, args, onChunk, jsonMode = false, extraDone = null, onEvent = null }) {
  return new Promise((resolve, reject) => {
    const token = ++streamSeq;
    const chan = `${channel}:${token}`;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      ipcRenderer.removeListener(chan, listener);
      if (timer) clearTimeout(timer);
    };
    const finish = (fn, val) => { if (settled) return; settled = true; cleanup(); fn(val); };
    const listener = (event, data) => {
      if (typeof data !== "string") return;
      const line = data.startsWith("data:") ? data.slice(5).trim() : data;
      if (!line) return;
      let j;
      try { j = JSON.parse(line); } catch { return; }
      if (j.type === "done") finish(resolve, Object.assign({}, j, { done: true }, extraDone ? extraDone(j) : {}));
      else if (j.type === "error") finish(reject, new Error(j.error));
      else if (j.type === "delta") onChunk(j.delta);
      else if (j.type === "start") { /* 忽略 start */ }
      else if (onEvent) onEvent(j); // 自定义事件（cache 命中提示等）
      else if (jsonMode && j.ok) { // JSON 模式（有文件）：直接完成
        onChunk(j.content);
        finish(resolve, { done: true, fromFile: true, topic: j.topic, content: j.content, similarFrom: j.similarFrom, earlierArchive: j.earlierArchive });
      }
    };
    timer = setTimeout(() => finish(reject, new Error("流式响应超时（60 秒无最终事件）")), 60000);
    ipcRenderer.on(chan, listener);
    ipcRenderer.invoke(invokeName, Object.assign({}, args, { __streamToken: token }))
      .then((r) => { if (!r?.ok) finish(reject, new Error(r?.error || "流式启动失败")); })
      .catch((err) => finish(reject, err));
  });
}

contextBridge.exposeInMainWorld("kanban", /** @type {import("./kanban-api").KanbanApi} */ ({
  modelPath,
  getData: () => ipcRenderer.invoke("widget:data"),
  getProgress: () => ipcRenderer.invoke("widget:progress"),
  notify: (title, message) => ipcRenderer.invoke("widget:notify", { title, message }),
  chat: (message, history, sessionId) => ipcRenderer.invoke("widget:chat", { message, history, sessionId }),
  // 修复（闭环清查）：正文 delta 必须转成事件回调——streamPromise 把 type:"delta" 只发给 onChunk，
  // 而这里原先传的是空函数 `() => {}` → 三态渲染层收到的流事件里**永远没有正文增量**
  // （React/Vue 的 `ev.type === "delta"` 分支不触发，原生面板的流式逐句语音播报也失效，
  //   只有结束后的 done.reply 一次性出现）。修复后 delta 以 {type:"delta", delta} 透传给调用方。
  chatStream: (message, history, onEvent, sessionId) => streamPromise({
    channel: "chat-chunk", invokeName: "widget:chat-stream", args: { message, history, sessionId },
    onChunk: (delta) => { if (typeof onEvent === "function") onEvent({ type: "delta", delta }); },
    onEvent,
  }),
  chatSessions: () => ipcRenderer.invoke("widget:chat-sessions"),
  chatMessages: (sessionId) => ipcRenderer.invoke("widget:chat-messages", { sessionId }),
  chatSessionDelete: (id) => ipcRenderer.invoke("widget:chat-session-delete", { id }),
  chatHistory: () => ipcRenderer.invoke("widget:chat-history"),
  studyPlan: () => ipcRenderer.invoke("widget:study-plan"),
  interviewHistory: () => ipcRenderer.invoke("widget:interview-history"),
  getStats: () => ipcRenderer.invoke("widget:stats"),
  getObservability: () => ipcRenderer.invoke("widget:observability"),
  patrolConfig: (cfg) => ipcRenderer.invoke("widget:patrol-config", cfg || {}),
  patrolRun: () => ipcRenderer.invoke("widget:patrol-run"),
  // 持久化定时任务（scheduled_jobs）：设置区管理入口（列表/启停/立即运行）
  scheduledJobs: () => ipcRenderer.invoke("widget:scheduled-jobs"),
  scheduledJobsToggle: (id, enabled) => ipcRenderer.invoke("widget:scheduled-jobs-toggle", { id, enabled }),
  scheduledJobsRun: (id) => ipcRenderer.invoke("widget:scheduled-jobs-run", { id }),
  ragConfig: (cfg) => ipcRenderer.invoke("widget:settings-rag", cfg || {}),
  interviewNotes: (topics) => ipcRenderer.invoke("widget:interview-notes", { topics }),
  studyDetail: (id) => ipcRenderer.invoke("widget:study-detail", { id }),
  studyDetailStream: (id, onChunk, opts = {}) => streamPromise({
    channel: "study-detail-chunk", invokeName: "widget:study-detail-stream", args: { id, noSimilar: !!opts.noSimilar }, onChunk, jsonMode: true,
  }),
  studyDetailAppend: (id, question, onChunk, onEvent, ref) => streamPromise({
    channel: "study-append-chunk", invokeName: "widget:study-append-stream", args: { id, question, ref }, onChunk, onEvent,
  }),
  studyConsolidate: (id, onChunk) => streamPromise({
    channel: "study-consolidate-chunk", invokeName: "widget:study-consolidate-stream", args: { id }, onChunk,
  }),
  studyCluster: (ids, onChunk) => streamPromise({
    channel: "study-cluster-chunk", invokeName: "widget:study-cluster-stream", args: { ids }, onChunk,
    extraDone: (j) => ({ clusterName: j.clusterName }),
  }),
  studyGenerate: () => ipcRenderer.invoke("widget:study-generate"),
  studyCheck: (id, done) => ipcRenderer.invoke("widget:study-check", { id, done }),
  studyReview: () => ipcRenderer.invoke("widget:study-review"),
  studyAnswer: (answers) => ipcRenderer.invoke("widget:study-answer", { answers }),
  // 模拟面试
  invStart: (cfg) => ipcRenderer.invoke("interview:start", cfg),
  invAnswer: (answer) => ipcRenderer.invoke("interview:answer", { answer }),
  invEnd: () => ipcRenderer.invoke("interview:end"),
  invStatus: () => ipcRenderer.invoke("interview:status"),
  // 复习
  reviewDue: () => ipcRenderer.invoke("review:due"),
  openCardSync: () => ipcRenderer.invoke("card-sync:open"),
  publishSyncCard: (id) => ipcRenderer.invoke("card-sync:publish", { id }),
  reviewSubmit: (id, rating) => ipcRenderer.invoke("review:submit", { id, rating }),
  reviewFeedback: () => ipcRenderer.invoke("review:feedback"),
  reviewRetry: () => ipcRenderer.invoke("review:retry"),
  getMastery: () => ipcRenderer.invoke("widget:mastery"),
  runDiscover: () => ipcRenderer.invoke("widget:run-discover"),
  stopDiscover: () => ipcRenderer.invoke("widget:stop-discover"),
  quit: () => ipcRenderer.invoke("window:quit"),
  restartApp: () => ipcRenderer.invoke("app:restart"),
  openOutput: () => ipcRenderer.invoke("window:open-output"),
  openFile: (filePath) => ipcRenderer.invoke("window:open-file", { filePath }),
  togglePanel: () => ipcRenderer.invoke("window:toggle-panel"),
  // 渲染层切换（方案 B：面板内下拉入口）——打开 React 模拟面试 / Vue 复习卡独立窗口
  openReactPanel: () => ipcRenderer.invoke("panel:open-react"),
  openVuePanel: () => ipcRenderer.invoke("panel:open-vue"),
  // 架构 P1-4：实际 widget 端口（端口回退后同步——渲染层 API 基址单一来源）
  getApiBase: () => ipcRenderer.invoke("widget:api-base"),
  setIgnoreMouse: (ignore) => ipcRenderer.invoke("window:set-ignore", { ignore }),
  speak: (text) => ipcRenderer.invoke("window:speak", { text }),
  // 实时语音两阶段（渲染层 speech-queue 预取流水线）：ttsSynth 准备 → ttsPlayFile 播放（播完 resolve）
  ttsSynth: (text) => ipcRenderer.invoke("tts:synth", { text }),
  ttsPlayFile: (path) => ipcRenderer.invoke("tts:play-file", { path }),
  stopSpeak: () => ipcRenderer.invoke("tts:speak-stop"),
  playScene: (scene) => ipcRenderer.invoke("window:play-scene", { scene }),
  playLongScene: (scene) => ipcRenderer.invoke("window:play-long-scene", { scene }),
  playClickShort: () => ipcRenderer.invoke("window:play-click-short"),
  playClickLong: () => ipcRenderer.invoke("window:play-click-long"),
  // 🎵 樱花庄音乐
  musicPlay: (file) => ipcRenderer.invoke("music:play", { file }),
  musicStop: () => ipcRenderer.invoke("music:stop"),
  musicNext: () => ipcRenderer.invoke("music:next"),
  musicState: () => ipcRenderer.invoke("music:state"),
  musicVolume: (volume) => ipcRenderer.invoke("music:volume", { volume }),
  musicAutoplay: (on) => ipcRenderer.invoke("music:autoplay", { on }),
  parseResumeFile: (name, data) => ipcRenderer.invoke("resume:parse-file", { name, data }),
  parseImportFile: (name, data) => ipcRenderer.invoke("import:parse-file", { name, data }),
  speechToText: (audio) => ipcRenderer.invoke("speech:transcribe", { audio }),
  setVoiceEnabled: (on) => { voiceEnabled = !!on; },
  isVoiceEnabled: () => voiceEnabled,
  // 全局语音开关：面板切换 → main 广播 voice-changed 到所有窗口（桌宠同步静音）
  setGlobalVoice: (enabled) => ipcRenderer.invoke("voice:set", enabled),
  onVoiceChanged: (cb) => ipcRenderer.on("voice-changed", (e, enabled) => cb(!!enabled)),
  setPanelState: (open) => ipcRenderer.invoke("window:panel-state", { open }),
  fitWindow: (w, h) => ipcRenderer.invoke("window:fit", { w, h }),
  moveWindow: (x, y) => ipcRenderer.invoke("window:move", { x, y }),
  // 桌宠形象（Live2D 模型切换）
  mascotModels: () => ipcRenderer.invoke("mascot:models"),
  mascotSetModel: (modelPath) => ipcRenderer.invoke("mascot:set-model", { path: modelPath }),
  showMascotMenu: () => ipcRenderer.invoke("mascot:menu"),
  onPanelGotoChallenges: (cb) => ipcRenderer.on("panel:goto-challenges", () => cb()),
  onPanelGotoTab: (cb) => ipcRenderer.on("panel:goto-tab", (e, data) => cb(data?.tab)),
  gotoPanelTab: (tab) => ipcRenderer.invoke("panel:goto-tab", { tab }),
  onMascotModelChanged: (cb) => ipcRenderer.on("mascot-model-changed", (e, data) => cb(data)),
  onOpenPanel: (cb) => ipcRenderer.on("open-panel", () => cb()),
  onRunDiscover: (cb) => ipcRenderer.on("run-discover", () => cb()),
  // 专注监督气泡/语音事件（主进程 pet-say 广播 → 桌宠 app.js 订阅）
  onPetSay: (cb) => ipcRenderer.on("pet-say", (e, data) => cb({ text: data?.text, scene: data?.scene, id: data?.id, targetType: data?.targetType, targetId: data?.targetId, actions: data?.actions })),
  reportExpressionAction: (id, action, meta = {}) => ipcRenderer.invoke("expression:action", { id, action, ...meta }),
  openAgentSession: (id) => ipcRenderer.invoke("agent:open-session", { id }),
  onAgentGotoSession: (cb) => ipcRenderer.on("panel:goto-session", (e, data) => cb(data?.id)),
}));
