// 自主决策层（Phase 事件驱动内核 W3 §5）—— 规则决策，LLM 仅精炼
// 遵循 loop.mjs 原则："决策用规则、LLM 只提炼"（快、省、可测、可讲）。
// 三级模式（env + 设置中心可配）：off | notify（默认，只播报外部事件）| full（可 LLM 精炼文案）
// 刹车（与引擎一起交付）：防抖 5s / 寂静期 60s / 每日表达预算 / LLM 精炼日上限 / 审计 decision_ledger
import { localDateKey } from "./date-utils.ts";
import { enqueueExpression, type UnifiedEvent } from "./events.mjs";
import { recordDecision } from "./trace.mjs";

const DEBOUNCE_MS = 5000;   // 同 source 同 type 5s 合并（jsonl 连续写入不刷屏）
const QUIET_MS = 60000;     // 同会话上次表达后 60s 寂静期（不主动打扰）；按会话计，不跨会话吞提醒
const TTL_MS = 60000;       // 表达队列 TTL
const MODE = process.env.MIANSHI_AUTONOMY || "notify";
const BUDGET_DAILY = Math.max(1, Number(process.env.MIANSHI_AUTONOMY_BUDGET) || 20);
const REFINE_DAILY = 10;    // LLM 精炼每日次数上限（full 级）

const fmtMin = (sec: number): string => (sec >= 60 ? `${Math.round(sec / 60)} 分钟` : `${sec} 秒`);

/** 事件源 → 展示名（气泡文案；多源感知：claude-code / codex / opencode / dsh） */
const SOURCE_LABEL: Record<string, string> = {
  "claude-code": "Claude Code",
  "cc-watcher": "Claude Code", // 兼容旧事件源名
  codex: "Codex",
  opencode: "OpenCode",
  dsh: "DSH",
};
/** 气泡里的来源名（未知源回落 source 本身） */
const srcLabel = (ev: UnifiedEvent): string => SOURCE_LABEL[String(ev.source || "")] || String(ev.source || "Agent");
/** 气泡里的项目/会话名（感知层给的 label；没有就不显示） */
const srcProject = (ev: UnifiedEvent): string => String(ev.payload?.label || "").slice(0, 18);
const projectPhrase = (ev: UnifiedEvent): string => {
  const p = srcProject(ev);
  return p ? `项目「${p}」` : "";
};

/** 候选表达（规则输出契约；ttl 由 createAutonomy 补默认） */
export interface ExpressionCandidate {
  text: string;
  scene: string;
  level: string;
  ttl?: number;
  /** 稳定 ID：同一事件重放/桌宠重启后不重复提醒 */
  id?: string;
  targetType?: string;
  targetId?: string;
  actions?: Array<{ action: string; label: string }>;
}

/** 同一会话同一分钟内重放视为同一条提醒；不按事件内容生成 ID（避免文案变化绕过去重） */
function eventId(ev: UnifiedEvent): string {
  const sid = String(ev.payload?.sessionId || "-");
  return `${ev.source}:${ev.type}:${sid}:${Math.floor((Number(ev.ts) || Date.now()) / 60000)}`;
}
const sessionTarget = (ev: UnifiedEvent) => {
  const sid = String(ev.payload?.sessionId || "");
  if (!sid) return {};
  return {
    targetType: "agent-session",
    targetId: `${ev.source}:${sid}`,
    actions: [{ action: "view", label: "查看会话" }, { action: "later", label: "稍后" }],
  };
};

/**
 * 规则表（纯函数可测）：事件 → 候选表达（null=不表达）
 * 事件名：agent:* 为多源统一命名（claude-code / codex / opencode / dsh），cc:* 为旧名兼容
 */
export function ruleFor(ev: UnifiedEvent | null | undefined): ExpressionCandidate | null {
  switch (ev?.type) {
    case "agent:session_started":
    case "cc:session_started":
      return { text: `🎬 ${srcLabel(ev!)} ${projectPhrase(ev!) || ""}开跑了`.replace(/\s+/g, " ").trim(), scene: "agent-start", level: "bubble", id: eventId(ev!), ...sessionTarget(ev!) };
    case "agent:tool_use":
    case "cc:tool_use":
      return null; // 工具调用静默（防打扰）
    case "agent:assistant_reply":
    case "cc:assistant_reply":
      return { text: `📝 ${srcLabel(ev!)} ${projectPhrase(ev!)}有新回复，去看看`.replace(/\s+/g, " ").trim(), scene: "agent-reply", level: "bubble", id: eventId(ev!), ...sessionTarget(ev!) };
    case "agent:session_finished":
    case "cc:session_finished": {
      const sec = Number(ev!.payload?.durationSec) || 0;
      const tools = Number(ev!.payload?.toolCount) || 0;
      return { text: `✅ ${srcLabel(ev!)} ${projectPhrase(ev!)}${ev!.payload?.endReason === "explicit" ? "本轮结束" : "暂无新活动"}（${fmtMin(sec)}${tools ? `，用了 ${tools} 个工具` : ""}）`.replace(/\s+/g, " ").trim(), scene: "agent-done", level: "bubble", id: eventId(ev!), ...sessionTarget(ev!) };
    }
    case "chat_done":
      return null; // 本地对话保持现状（不走表达队列）
    case "schedule_due":
      return null; // 现有提醒逻辑已播报，防重复
    default:
      return null;
  }
}

/** LLM 精炼（仅 full 级；失败降级模板——不允许 LLM 失败阻塞播报） */
async function refineText(template: string, ev: UnifiedEvent): Promise<string> {
  try {
    const { llmChat, getReplyText } = await import("./llm.mjs");
    const data = await llmChat([
      { role: "system", content: "你是桌宠真白。把下面的事件信息精炼成一句简短人话（20 字内，俏皮但不过度卖萌），直接输出文本。" },
      { role: "user", content: `事件：${ev.type}（来源 ${ev.source}）\n模板：${template}` },
    ], { maxTokens: 120, temperature: 0.7, tag: "refine" });
    const t = getReplyText(data).trim().slice(0, 40);
    return t || template;
  } catch { return template; }
}

/** 自主决策器（handle 消费总线事件；state 观测内部状态） */
export interface Autonomy {
  handle: (ev: UnifiedEvent) => Promise<ExpressionCandidate | null>;
  state: () => Record<string, unknown>;
}

/** createAutonomy 选项（全部可注入——测试用 fake 时钟/emit/refine） */
export interface AutonomyOpts {
  emit?: (e: { text: string; scene: string; level: string; ttl: number; id?: string; targetType?: string; targetId?: string; actions?: Array<{ action: string; label: string }> }) => void;
  log?: (msg: string) => void;
  mode?: string;
  budgetDaily?: number;
  quietMs?: number;
  now?: () => number;
  refine?: (template: string, ev: UnifiedEvent) => Promise<string>;
}

/**
 * 创建自主决策器
 */
export function createAutonomy({
  emit = (e) => enqueueExpression(e),
  log = console.log,
  mode = MODE,
  budgetDaily = BUDGET_DAILY,
  quietMs = QUIET_MS,
  now = () => Date.now(),
  refine = refineText,
}: AutonomyOpts = {}): Autonomy {
  if (mode === "off") {
    return {
      handle: async () => null,
      state: () => ({ mode: "off" }),
    };
  }
  let expressed = 0;
  let dayKey = "";
  let refined = 0;
  let refineDay = "";
  let lastExprAt = 0;
  const lastByKey = new Map<string, number>();
  /** 寂静期按会话计：并行会话互不吞提醒（全局寂静期会让第二个会话的新回复被静默） */
  const lastExprBySession = new Map<string, number>();

  function rollDay(): void {
    const k = localDateKey(now());
    if (k !== dayKey) { dayKey = k; expressed = 0; }
    if (k !== refineDay) { refineDay = k; refined = 0; }
  }

  /**
   * 处理一条总线事件：规则 → 刹车（防抖/寂静/预算）→ 表达入队 + 审计
   * @returns 产出的表达（未表达返回 null）
   */
  async function handle(ev: UnifiedEvent): Promise<ExpressionCandidate | null> {
    rollDay();
    // 独立开关：学习提醒、外部 Agent 播报、语音分别可控（此处只管 Agent 播报；语音由 voiceOn 管）
    if (ev.type.startsWith("agent:") && process.env.MIANSHI_AGENT_NOTIFY === "0") return null;
    const candidate = ruleFor(ev);
    if (!candidate) return null;
    // 防抖：同 source 同 type 5s 合并（仅当有历史记录；无记录不误判——修复：`|| 0` 兜底
    // 会让小时间戳（如测试注入的 1970 基准）被误判为"5s 内"）
    // 防抖键带会话：同一来源两个并行会话不再互相吞掉提醒
    const key = `${ev.source}|${ev.type}|${String(ev.payload?.sessionId || "-")}`;
    const sessionKey = `${ev.source}|${String(ev.payload?.sessionId || "-")}`;
    const t = now();
    const last = lastByKey.get(key);
    if (last !== undefined && t - last < DEBOUNCE_MS) return null;
    lastByKey.set(key, t);
    // 寂静期（同一会话上次表达 60s 内不打扰）。
    // 按会话计而非全局：两个并行会话相隔 1 秒各有新回复时，必须都能提醒——
    // 全局寂静期会让第二个会话被静默（此前只能靠测试里 quietMs:0 绕过，默认配置下必然丢提醒）。
    const lastSession = lastExprBySession.get(sessionKey);
    if (lastSession !== undefined && t - lastSession < quietMs) return null;
    // 预算
    if (expressed >= budgetDaily) {
      log(`[autonomy] 今日表达预算 ${budgetDaily} 已耗尽，事件 ${ev.type} 静默`);
      return null;
    }
    // full 级：可选 LLM 精炼（日上限内）；注入的 refine 抛错也必须降级模板（不允许阻塞播报）
    let text = candidate.text;
    if (mode === "full" && refined < REFINE_DAILY) {
      refined++;
      try {
        text = await refine(candidate.text, ev);
      } catch { /* 精炼失败降级模板 */ }
    }
    expressed++;
    lastExprAt = now();
    lastExprBySession.set(sessionKey, lastExprAt);
    emit({ text, scene: candidate.scene, level: candidate.level, ttl: TTL_MS, id: candidate.id, targetType: candidate.targetType, targetId: candidate.targetId, actions: candidate.actions });
    // 审计：谁在什么时候说了什么（decision_ledger，metadata-only）
    // decision 用合法枚举（表 CHECK 约束：allow/deny/auto_allow/timeout/tool_error），
    // 事件类型承载在 tool_name（只记类型不记内容，符合 metadata-only 原则）
    try {
      recordDecision({
        decision: "allow",
        toolName: `autonomy:${ev.type}`,
        reason: `source=${ev.source} mode=${mode}`,
      });
    } catch { /* 审计失败不影响表达 */ }
    return { ...candidate, text };
  }

  return {
    handle,
    state: () => ({ mode, expressed, budgetDaily, dayKey, refined, refineDay }),
  };
}

/** 模块级单例（widget 启动时创建；测试用 createAutonomy 独立实例） */
let autonomyInstance: Autonomy | null = null;
export function getAutonomy(): Autonomy {
  if (!autonomyInstance) autonomyInstance = createAutonomy();
  return autonomyInstance;
}
