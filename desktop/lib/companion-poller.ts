// 桌宠伴侣表达轮询器（Phase 事件驱动内核 W1）
// 独立模块（依赖注入）：2s 轻轮询 widget /api/pet-events → petSay(text, scene)
// main.mjs 仅需 1 行接线：startCompanionPoller({ widgetFetch, petSay })
// 设计：
//   - 完全复用"widget HTTP + 主进程拉 + petSay 广播"现有链路，不加反向通道
//   - 仅当队列非空才返回数据（widget 端 drain 语义），空闲零开销
//   - MIANSHI_AUTONOMY=off 时不启动（自主性刹车第 1 层）
//   - 瞬时错误（widget 未就绪等）静默，下个 tick 重试，不崩溃
//   - 勿扰/专注/全屏期间**缓冲**而非丢弃：恢复后给一条汇总提示（否则用户永远不知道错过了什么）
// 全量 TS 升级工单阶段 4（桌面）：desktop/lib/companion-poller.mjs → .ts
//   调用方 1 处：desktop/main.mjs（`./lib/companion-poller.mjs` 写法）→ 直接改路径，不建桶

/** 待播报表达（widget /api/pet-events 的队列条目；带稳定 ID 与目标动作） */
export interface PetEvent {
  text?: unknown;
  scene?: unknown;
  id?: string;
  level?: string;
  targetType?: string;
  targetId?: string;
  actions?: Array<{ action: string; label: string }>;
}

/** 轮询器依赖（全部注入，便于单测与主进程接线） */
export interface CompanionPollerDeps {
  /** widget HTTP 客户端（主进程注入，自带 token） */
  widgetFetch: (path: string, opts?: object) => Promise<Response>;
  /** 桌宠表达（气泡/语音）——保留旧签名兼容 */
  petSay: (text: string, scene?: string) => void;
  /** 完整表达事件（带 ID/目标/动作）；注入后优先使用 */
  petSayEvent?: (ev: PetEvent) => void;
  /** 作答/专注/全屏时合并非紧急提示；返回 true 则本轮不播报（进入缓冲，恢复后汇总） */
  shouldSuppress?: (ev: PetEvent) => boolean;
  /** 勿扰时段（本地小时，含 start 不含 end，例如 [23,7]） */
  quietHours?: [number, number];
  /** 轮询间隔（默认 2000ms） */
  intervalMs?: number;
  log?: (msg: string) => void;
  now?: () => number;
}

/** 轮询器句柄 */
export interface CompanionPoller {
  stop: () => void;
  running: boolean;
  /** 立即跑一次（测试/恢复后主动补一次汇总用） */
  tick: () => Promise<void>;
  /** 缓冲中被合并的提示条数（测试/诊断用） */
  pendingCount: () => number;
}

const MAX_PENDING = 50; // 缓冲上限：长时间勿扰也不无限占内存

export function startCompanionPoller({ widgetFetch, petSay, petSayEvent, shouldSuppress, quietHours, intervalMs = 2000, log = console.log, now = () => Date.now() }: CompanionPollerDeps): CompanionPoller {
  if (process.env.MIANSHI_AUTONOMY === "off") {
    log("[companion] MIANSHI_AUTONOMY=off，不启动伴侣轮询");
    return { stop: () => {}, running: false, tick: async () => {}, pendingCount: () => 0 };
  }
  if (typeof widgetFetch !== "function" || typeof petSay !== "function") {
    log("[companion] 缺少 widgetFetch/petSay 依赖，轮询未启动");
    return { stop: () => {}, running: false, tick: async () => {}, pendingCount: () => 0 };
  }
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const delivered = new Set<string>();
  /** 被勿扰/专注/全屏合并掉的提示（按稳定 ID 去重）；恢复后一次性汇总 */
  const pending = new Map<string, PetEvent>();

  const inQuiet = (): boolean => {
    if (!quietHours) return false;
    const h = new Date(now()).getHours();
    const [start, end] = quietHours;
    return start <= end ? h >= start && h < end : h >= start || h < end;
  };

  const suppressed = (ev: PetEvent): boolean => inQuiet() || shouldSuppress?.(ev) === true;

  const deliver = (ev: PetEvent): void => {
    if (petSayEvent) petSayEvent(ev);
    else petSay(String(ev.text || ""), String(ev.scene || "default"));
  };

  /** 恢复后汇总：一条气泡说清"期间有 N 条会话变化"，不逐条补播（避免恢复瞬间刷屏） */
  const flushPending = (): void => {
    if (!pending.size) return;
    const list = [...pending.values()];
    const ids = [...pending.keys()].sort();
    const summaryId = `digest:${ids.join("|").slice(0, 160)}`;
    pending.clear();
    for (const id of ids) delivered.add(id);
    deliver({
      id: summaryId,
      text: `🗂 刚才有 ${list.length} 条会话变化没打扰你`,
      scene: "agent-digest",
      level: "bubble",
      // 与按钮文案一致：汇总没有单一会话可定位，点击就是打开驾驶舱看全部
      targetType: "panel-dashboard",
      targetId: "dashboard",
      actions: [{ action: "view", label: "打开驾驶舱" }, { action: "later", label: "稍后" }],
    });
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const res = await widgetFetch("/api/pet-events");
      const j = (await res.json()) as { ok?: boolean; events?: PetEvent[] };
      if (j?.ok && Array.isArray(j.events) && j.events.length) {
        for (const ev of j.events) {
          const id = String(ev.id || "");
          if (id && (delivered.has(id) || pending.has(id))) continue; // 同一事件重放只处理一次
          if (suppressed(ev)) {
            // 不写 delivered：否则恢复后也补不回来。缓冲等汇总（widget 侧已 drain，只有这里留着）
            const key = id || `anon:${String(ev.text || "")}:${String(ev.scene || "")}`;
            if (pending.size >= MAX_PENDING) {
              const oldest = pending.keys().next().value;
              if (oldest !== undefined) pending.delete(oldest);
            }
            pending.set(key, ev);
            continue;
          }
          if (id) delivered.add(id);
          deliver(ev);
        }
      }
    } catch { /* widget 未就绪/瞬时错误：下个 tick 重试 */ }
    // 恢复（退出勿扰/专注/全屏）后给汇总；仍在抑制中则继续缓冲
    if (pending.size) {
      const probe = pending.values().next().value as PetEvent;
      if (!suppressed(probe)) flushPending();
    }
  };

  timer = setInterval(tick, intervalMs);
  tick(); // 启动立即探一次
  return {
    stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
    },
    running: true,
    tick,
    pendingCount: () => pending.size,
  };
}
