// 联机评分回流：把同步服务已确认的评分投影到桌面主库的学习事件/到期时间。
// 契约：GET /api/sync/cards?after=<cursor> 返回 entries（seq / kind / operationId / card）。
// 幂等：sync_consumed_reviews(card_id, version) 唯一；先写证据再推进 settings.sync_reflow_cursor。
// 未匹配本地卡的评分只记待关联，不伪造学习证据。
// 游标只前进：并发/乱序响应不得把已推进的游标写回去（见 advanceCursor）。
// HTTPS 信任自签 CA：当前进程用显式 ca 的请求（NODE_EXTRA_CA_CERTS 只在进程启动时生效）。
import { db, withTx } from "./db.ts";
import { recordLearningEvent } from "./learning-plan.ts";
import { readCardSyncCa, certCoverageHint, createCaFetch } from "./card-sync-tls.ts";
import { challengeIdFromSource } from "./card-source.ts";
import type { SyncedCard, SyncChangeEntry } from "./card-sync.ts";

const CURSOR_KEY = "sync_reflow_cursor";
const MAX_PAGES = 20;

export interface ReflowSource {
  url: string;
  token: string;
}

export interface ReflowResult {
  ok: boolean;
  applied: number;
  skipped: number;
  unlinked: number;
  cursor: number;
  error?: string;
}

/** 与桌面发布链路同一口径：仅 HTTPS 或本机 HTTP，避免把凭据发给任意地址 */
export function resolveSyncSource(): ReflowSource | null {
  const token = process.env.MIANSHI_CARD_SYNC_TOKEN || "";
  if (token.length < 32) return null;
  const raw = process.env.MIANSHI_CARD_SYNC_URL || "http://127.0.0.1:8911";
  try {
    const url = new URL(raw);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) return null;
    return { url: url.origin, token };
  } catch { return null; }
}

export function reflowCursor(): number {
  const row = db.prepare("SELECT value FROM settings WHERE key=?").get(CURSOR_KEY) as { value?: unknown } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 游标只前进：与库中现值取较大者再写。
 * 并发/乱序场景：两个回流请求可能倒序返回，旧响应带着更小的 pageCursor 回来——
 * 直接覆盖会把游标退回，导致已消费的页被重复拉取。评分本身有 (card_id, version) 幂等保护，
 * 游标必须同样单调。
 */
function advanceCursor(candidate: number): number {
  const current = reflowCursor();
  const next = Math.max(current, Math.floor(Number(candidate) || 0));
  if (next > current) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(CURSOR_KEY, String(next), Date.now());
  }
  return next;
}

/** 今日提示用：已消费的联机评分，不重复计入 */
export function consumedReviewStats(): { count: number; lastConsumedAt: number; linked: number } {
  const row = db.prepare(
    "SELECT COUNT(*) AS count, COALESCE(MAX(consumed_at),0) AS lastConsumedAt, COALESCE(SUM(linked),0) AS linked FROM sync_consumed_reviews",
  ).get() as { count?: unknown; lastConsumedAt?: unknown; linked?: unknown } | undefined;
  return {
    count: Number(row?.count) || 0,
    lastConsumedAt: Number(row?.lastConsumedAt) || 0,
    linked: Number(row?.linked) || 0,
  };
}

function localTopic(card: SyncedCard): { topic: string; linked: boolean } {
  const byId = db.prepare("SELECT topic FROM review_cards WHERE id=?").get(card.id) as { topic?: unknown } | undefined;
  if (byId?.topic) return { topic: String(byId.topic), linked: true };
  const challengeId = challengeIdFromSource(card.sourceId);
  if (challengeId) {
    const byChallenge = db.prepare("SELECT title FROM challenges WHERE id=?").get(challengeId) as { title?: unknown } | undefined;
    if (byChallenge?.title) return { topic: String(byChallenge.title), linked: true };
  }
  return { topic: "", linked: false };
}

/** 老服务没有 entries 时的降级：快照显式标注为 snapshot 推断，不冒充 operationId */
function entriesFromCards(cards: SyncedCard[]): SyncChangeEntry[] {
  return cards.map((card, index) => ({
    seq: reflowCursor() + index + 1,
    kind: card.lastReviewedAt && card.lastRating !== undefined ? "review" : "publish",
    operationId: card.lastRating !== undefined ? `snapshot:${card.id}:${card.version}` : null,
    card,
  }));
}

export interface ReflowFetcher {
  (url: string, init: { headers: Record<string, string>; redirect: "error" }): Promise<{ status: number; json(): Promise<unknown> }>;
}

/**
 * 默认拉取器：统一走 createCaFetch——HTTPS 时显式带 CA（自签 CA 不在系统信任库），
 * HTTP 时它也负责**先把响应体读完**。裸 fetch 把 body 留给调用方，
 * 一断流就会从 undici 内部抛异常，绕过 ReflowResult 的错误路径。
 */
function defaultFetcher(ca: { pem: string } | null): ReflowFetcher {
  const caFetch = createCaFetch(ca?.pem || "");
  return (url, init) => caFetch(url, { method: "GET", headers: init.headers });
}

export async function reflowSyncedCards(fetcher?: ReflowFetcher): Promise<ReflowResult> {
  const source = resolveSyncSource();
  if (!source) return { ok: false, applied: 0, skipped: 0, unlinked: 0, cursor: reflowCursor(), error: "未配置联机复习地址或凭据" };

  const isHttps = source.url.startsWith("https:");
  const host = new URL(source.url).hostname;
  const ca = isHttps ? readCardSyncCa() : null;
  // HTTPS 前置校验：本地自签 CA 模式下，证书不覆盖该地址时直接给可执行提示
  // （否则用户只会看到 UNABLE_TO_VERIFY_LEAF_SIGNATURE / 主机名不匹配，无从下手）。
  // 本地没有自签 CA（例如用公共证书）时不拦，交给正常 TLS 校验。
  if (isHttps && ca) {
    const hint = certCoverageHint(host);
    if (hint) return { ok: false, applied: 0, skipped: 0, unlinked: 0, cursor: reflowCursor(), error: hint };
  }
  const pull = fetcher ?? defaultFetcher(ca);

  let cursor = reflowCursor();
  let applied = 0;
  let skipped = 0;
  let unlinked = 0;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL("/api/sync/cards", source.url);
    url.searchParams.set("after", String(cursor));
    url.searchParams.set("limit", "100");
    let response: Awaited<ReturnType<ReflowFetcher>>;
    try {
      response = await pull(url.toString(), {
        headers: { Authorization: "Bearer " + source.token },
        redirect: "error",
      });
    } catch (e) {
      return { ok: false, applied, skipped, unlinked, cursor, error: `无法连接联机复习服务: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }
    if (response.status === 401) return { ok: false, applied, skipped, unlinked, cursor, error: "联机复习凭据无效" };
    if (response.status !== 200) return { ok: false, applied, skipped, unlinked, cursor, error: `联机复习服务返回 ${response.status}` };

    // body 读取也必须进错误路径：响应体半途断开时这里会抛，
    // 不能让异常越过 ReflowResult 冒到调用方（否则面板只看到"同步中"卡住/未捕获异常）
    let body: { ok?: boolean; cursor?: number; hasMore?: boolean; entries?: SyncChangeEntry[]; cards?: SyncedCard[] };
    try {
      body = await response.json() as typeof body;
    } catch (e) {
      return { ok: false, applied, skipped, unlinked, cursor, error: `联机复习响应读取失败: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }
    if (!body?.ok) return { ok: false, applied, skipped, unlinked, cursor, error: "联机复习服务返回无效数据" };
    const entries = body.entries?.length ? body.entries : entriesFromCards(body.cards ?? []);
    const pageCursor = Number(body.cursor) || cursor;

    try {
      withTx(() => {
        for (const entry of entries) {
          if (entry.kind !== "review") continue;
          const card = entry.card;
          const opId = entry.operationId || `seq:${entry.seq}`;
          const { topic, linked } = localTopic(card);
          // 乱序旧页保护：同一张卡若已消费过更高版本，本条只留证据，不把到期时间改回旧值。
          const newest = db.prepare("SELECT MAX(version) AS v FROM sync_consumed_reviews WHERE card_id=?").get(card.id) as { v?: unknown } | undefined;
          const staleVersion = Number(newest?.v) > card.version;
          const inserted = db.prepare(
            `INSERT OR IGNORE INTO sync_consumed_reviews
             (seq, card_id, version, operation_id, rating, next_due_at, source_id, topic, linked, consumed_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
          ).run(entry.seq, card.id, card.version, opId, card.lastRating ?? 0, card.nextDueAt, card.sourceId, topic, linked ? 1 : 0, Date.now());
          if (!inserted.changes) { skipped += 1; continue; }
          applied += 1;
          if (!linked) { unlinked += 1; continue; }
          const result = card.lastRating !== undefined && card.lastRating >= 2 ? "pass" : card.lastRating === 1 ? "partial" : "fail";
          const quality = card.lastRating === undefined ? null : card.lastRating / 3;
          const saved = recordLearningEvent({
            topic, kind: "review", result,
            quality,
            ts: card.lastReviewedAt || Date.now(),
          });
          if (!saved.ok) throw new Error(saved.error || "学习事件写入失败");
          db.prepare("INSERT INTO card_reviews (card_id, rating, reviewed_at, is_first) VALUES (?,?,?,0)")
            .run(card.id, card.lastRating ?? 0, card.lastReviewedAt || Date.now());
          // 乱序旧页：这次评分确实发生过（证据已留），但**到期时间不得改回旧值**——
          // 卡的排期以已消费的最高版本为准。
          if (staleVersion) continue;
          // 到期时间以同步库为准：fsrs_due 供列表查询，fsrs.due 供今日到期判定；
          // 其余 FSRS 参数保持桌面原值，不伪造服务端没有给出的状态。
          const current = db.prepare("SELECT fsrs FROM review_cards WHERE id=?").get(card.id) as { fsrs?: unknown } | undefined;
          let fsrs: Record<string, unknown>;
          try { fsrs = JSON.parse(String(current?.fsrs || "{}")) as Record<string, unknown>; } catch { fsrs = {}; }
          fsrs.due = new Date(card.nextDueAt).toISOString();
          db.prepare("UPDATE review_cards SET fsrs=?, fsrs_due=?, updated_at=? WHERE id=?")
            .run(JSON.stringify(fsrs), card.nextDueAt, Date.now(), card.id);
        }
        // 先落证据再推进游标：任一步失败整页回滚，重启后从原游标继续。
        // 游标只前进（advanceCursor 与库中现值取较大者）——乱序到达的旧响应不得把游标退回。
        advanceCursor(pageCursor);
      });
    } catch (e) {
      return { ok: false, applied, skipped, unlinked, cursor, error: `回流写入失败: ${String(e instanceof Error ? e.message : e).slice(0, 120)}` };
    }
    // 本地游标同样单调：旧页返回更小的 cursor 时不能据此回退下一次拉取起点。
    cursor = Math.max(cursor, pageCursor);
    if (!body.hasMore || !entries.length) break;
  }
  return { ok: true, applied, skipped, unlinked, cursor: reflowCursor() };
}
