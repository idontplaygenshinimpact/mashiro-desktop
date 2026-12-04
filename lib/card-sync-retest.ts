// 手机短面试漏点 → 桌面定点复测任务
//
// 链路：手机结果页点「加入定点复测」→ 同步服务写 si_retest_requests（幂等）
//      → 桌面回流增量消费 → 同考点复用未完成任务（不新建第二张）
//
// 为什么复用而不是新建：一个考点只需要一条"未关闭"任务；反复答漏应该累积在同一条记录上，
// 这样复测详情才能串起"两次答案 + 判定依据 + 状态"。
//
// 幂等：sync_consumed_retest_requests(request_id) 唯一；游标只前进；
//       任务侧再靠 ensureTask 的同考点复用兜一层（重复消费不会多出任务）。
import { db, withTx } from "./db.ts";
import { ensureTask } from "./retest.ts";
import { readCardSyncCa, createCaFetch, certCoverageHint } from "./card-sync-tls.ts";

const CURSOR_KEY = "sync_retest_cursor";
const MAX_PAGES = 10;

/** 同步服务返回的一条复测请求 */
export interface RetestRequest {
  seq: number;
  requestId: string;
  sessionId: string;
  cardId: string;
  question: string;
  misses: string[];
  createdAt: number;
}

export interface RetestFetcher {
  (url: string, init: { headers: Record<string, string>; redirect: "error" }): Promise<{ status: number; json(): Promise<unknown> }>;
}

export interface RetestPullResult {
  ok: boolean;
  applied: number;
  skipped: number;
  cursor: number;
  tasks: string[];
  error?: string;
}

/** 与评分回流同一套地址/凭据口径（仅 HTTPS 或本机 HTTP） */
export function resolveRetestSource(): { url: string; token: string; fetcher: RetestFetcher } | null {
  const token = process.env.MIANSHI_CARD_SYNC_TOKEN || "";
  if (token.length < 32) return null;
  const raw = process.env.MIANSHI_CARD_SYNC_URL || "http://127.0.0.1:8911";
  try {
    const url = new URL(raw);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) return null;
    const ca = url.protocol === "https:" ? readCardSyncCa() : null;
    if (url.protocol === "https:" && ca) {
      const hint = certCoverageHint(url.hostname);
      if (hint) return null; // 证书不覆盖：由调用方给出提示，不在这里静默失败
    }
    const caFetch = createCaFetch(ca?.pem || "");
    return {
      url: url.origin, token,
      fetcher: (target, init) => caFetch(target, { method: "GET", headers: init.headers }),
    };
  } catch { return null; }
}

export function retestCursor(): number {
  const row = db.prepare("SELECT value FROM settings WHERE key=?").get(CURSOR_KEY) as { value?: unknown } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 游标只前进（与评分回流同一口径：乱序旧响应不得把游标退回） */
function advanceCursor(candidate: number): number {
  const current = retestCursor();
  const next = Math.max(current, Math.floor(Number(candidate) || 0));
  if (next > current) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(CURSOR_KEY, String(next), Date.now());
  }
  return next;
}

/** 手机卡 ID 就是桌面 review_cards.id：据此找到同一考点 */
function pointForCard(cardId: string): { point: string; display: string } | null {
  const row = db.prepare("SELECT topic, question FROM review_cards WHERE id=?").get(cardId) as
    | { topic?: unknown; question?: unknown } | undefined;
  if (!row?.topic) return null;
  const topic = String(row.topic);
  return { point: topic, display: topic };
}

/** 面板展示用：已落成任务的请求数 */
export function consumedRetestRequestStats(): { count: number; tasks: number } {
  const row = db.prepare("SELECT COUNT(*) AS count, COUNT(DISTINCT task_id) AS tasks FROM sync_consumed_retest_requests").get() as
    | { count?: unknown; tasks?: unknown } | undefined;
  return { count: Number(row?.count) || 0, tasks: Number(row?.tasks) || 0 };
}

/**
 * 拉取并落成复测任务。
 * @param fetcher 可注入（测试用）；默认走显式带 CA 的请求
 */
export async function pullRetestRequests(fetcher?: RetestFetcher): Promise<RetestPullResult> {
  const source = resolveRetestSource();
  if (!source) {
    const raw = process.env.MIANSHI_CARD_SYNC_URL || "";
    const hint = raw.startsWith("https://") ? certCoverageHint(new URL(raw).hostname) : "";
    return {
      ok: false, applied: 0, skipped: 0, cursor: retestCursor(), tasks: [],
      error: hint || "未配置联机复习地址或凭据",
    };
  }

  let cursor = retestCursor();
  let applied = 0;
  let skipped = 0;
  const tasks: string[] = [];
  const pull = fetcher ?? source.fetcher;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL("/api/sync/retest-requests", source.url);
    url.searchParams.set("after", String(cursor));

    let response: Awaited<ReturnType<RetestFetcher>>;
    try {
      response = await pull(url.toString(), {
        headers: { Authorization: "Bearer " + source.token },
        redirect: "error",
      });
    } catch (e) {
      return { ok: false, applied, skipped, cursor, tasks, error: `无法连接联机复习服务: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }
    if (response.status === 401) return { ok: false, applied, skipped, cursor, tasks, error: "联机复习凭据无效" };
    if (response.status !== 200) return { ok: false, applied, skipped, cursor, tasks, error: `联机复习服务返回 ${response.status}` };

    let body: { ok?: boolean; cursor?: number; hasMore?: boolean; requests?: RetestRequest[] };
    try {
      body = await response.json() as typeof body;
    } catch (e) {
      return { ok: false, applied, skipped, cursor, tasks, error: `联机复习响应读取失败: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }
    if (!body?.ok) return { ok: false, applied, skipped, cursor, tasks, error: "联机复习服务返回无效数据" };

    const requests = Array.isArray(body.requests) ? body.requests : [];
    const pageCursor = Number(body.cursor) || cursor;

    try {
      withTx(() => {
        for (const req of requests) {
          const consumed = db.prepare("SELECT task_id FROM sync_consumed_retest_requests WHERE request_id=?").get(req.requestId);
          if (consumed) { skipped += 1; continue; }
          const target = pointForCard(req.cardId);
          if (!target) { skipped += 1; continue; } // 卡片已不在桌面：不凭空造任务
          const reason = req.misses.length
            ? `手机短面试漏答：${req.misses.slice(0, 4).join("、")}`
            : "手机短面试标记为未掌握";
          // 同考点**任何来源**的未完成任务都复用——一个考点只留一条记录
          const ensured = ensureTask({
            point: target.point, display: target.display, reason, source: "quiz", reuseAcrossSources: true,
          });
          if (!ensured.ok || !ensured.task) throw new Error(ensured.error || "复测任务创建失败");
          db.prepare("INSERT OR IGNORE INTO sync_consumed_retest_requests (request_id, task_id, point, consumed_at) VALUES (?,?,?,?)")
            .run(req.requestId, ensured.task.id, ensured.task.point, Date.now());
          applied += 1;
          tasks.push(ensured.task.id);
        }
        advanceCursor(pageCursor);
      });
    } catch (e) {
      return { ok: false, applied, skipped, cursor, tasks, error: `复测任务写入失败: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }

    cursor = Math.max(cursor, pageCursor);
    if (!body.hasMore || !requests.length) break;
  }
  return { ok: true, applied, skipped, cursor: retestCursor(), tasks };
}
