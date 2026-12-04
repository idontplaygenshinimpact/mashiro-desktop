import { DatabaseSync } from "node:sqlite";
import { createEmptyCard, fsrs, Grades, type CardInput } from "ts-fsrs";

export interface CardContent {
  id: string;
  question: string;
  answer: string;
  sourceId: string;
  /** 评分要点（短面试逐条判定用）；可选，缺省时从答案的"答对标准"解析 */
  keyPoints?: string[];
}

export interface SyncedCard extends CardContent {
  version: number;
  nextDueAt: number;
  lastReviewedAt: number | null;
  lastRating?: ReviewOperation["rating"];
}

export interface ReviewOperation {
  operationId: string;
  cardId: string;
  baseVersion: number;
  rating: 0 | 1 | 2 | 3;
  occurredAt: number;
}

interface CardRow {
  snapshot: string;
  fsrs_state: string;
}

interface ChangeRow {
  seq: number;
  snapshot: string;
  operation_id: string | null;
}

interface ReviewRow extends ChangeRow {
  request: string;
}

/** 桌面回流用：变更流显式区分发布与评分，seq + operationId 是稳定去重凭据 */
export interface SyncChangeEntry {
  seq: number;
  kind: "publish" | "review";
  operationId: string | null;
  card: SyncedCard;
}

type WriteResult =
  | { status: 200; card: SyncedCard; sequence: number }
  | { status: 400 | 404 | 409; error: string; card?: SyncedCard };

const scheduler = fsrs();

export class CardSyncStore {
  private readonly db: DatabaseSync;

  /** 供同库的其它域（短面试）建表：同一份数据、同一处备份 */
  get connection(): DatabaseSync { return this.db; }

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sync_cards (
        id TEXT PRIMARY KEY,
        snapshot TEXT NOT NULL,
        fsrs_state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id TEXT NOT NULL REFERENCES sync_cards(id),
        snapshot TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        operation_id TEXT UNIQUE,
        request TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_changes_card ON sync_changes(card_id, seq DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  private write<T>(commit: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = commit();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private readCard(id: string): CardRow | undefined {
    return this.db.prepare("SELECT snapshot, fsrs_state FROM sync_cards WHERE id=?")
      .get(id) as unknown as CardRow | undefined;
  }

  /** 游标由服务端分配，按同一序列读取历史快照，分页可以安全继续。cards 保持旧契约，entries 供桌面区分发布/评分。 */
  changes(after: number, limit: number): { cursor: number; hasMore: boolean; cards: SyncedCard[]; entries: SyncChangeEntry[] } {
    const rows = this.db.prepare("SELECT seq, snapshot, operation_id FROM sync_changes WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(after, limit + 1) as unknown as ChangeRow[];
    const page = rows.slice(0, limit);
    const entries = page.map((row) => ({
      seq: row.seq,
      kind: row.operation_id ? "review" as const : "publish" as const,
      operationId: row.operation_id ?? null,
      card: JSON.parse(row.snapshot) as SyncedCard,
    }));
    return {
      cursor: page.at(-1)?.seq ?? after,
      hasMore: rows.length > limit,
      cards: entries.map((entry) => entry.card),
      entries,
    };
  }

  /** 首版发布是幂等导入。同一 ID 保留已发布内容和学习进度。 */
  publish(content: CardContent, now = Date.now()): WriteResult {
    return this.write<WriteResult>(() => {
      const saved = this.db.prepare("SELECT snapshot, seq FROM sync_changes WHERE card_id=? ORDER BY seq DESC LIMIT 1")
        .get(content.id) as unknown as ChangeRow | undefined;
      if (saved) {
        const card = JSON.parse(saved.snapshot) as SyncedCard;
        const samePoints = JSON.stringify(card.keyPoints ?? []) === JSON.stringify(content.keyPoints ?? []);
        const same = card.question === content.question && card.answer === content.answer
          && card.sourceId === content.sourceId && samePoints;
        return same ? { status: 200, card, sequence: saved.seq } : { status: 409, error: "CARD_ALREADY_PUBLISHED", card };
      }

      const initial = createEmptyCard(new Date(now));
      const card = { ...content, version: 1, nextDueAt: initial.due.getTime(), lastReviewedAt: null };
      const snapshot = JSON.stringify(card);
      this.db.prepare("INSERT INTO sync_cards (id, snapshot, fsrs_state) VALUES (?,?,?)")
        .run(content.id, snapshot, JSON.stringify(initial));
      const event = this.db.prepare("INSERT INTO sync_changes (card_id, snapshot, received_at) VALUES (?,?,?)")
        .run(content.id, snapshot, now);
      return { status: 200, card, sequence: Number(event.lastInsertRowid) };
    });
  }

  applyReview(operation: ReviewOperation, now = Date.now()): WriteResult {
    const request = JSON.stringify([operation.cardId, operation.baseVersion, operation.rating, operation.occurredAt]);
    return this.write<WriteResult>(() => {
      const previous = this.db.prepare("SELECT seq, snapshot, request FROM sync_changes WHERE operation_id=?")
        .get(operation.operationId) as unknown as ReviewRow | undefined;
      if (previous) {
        if (request !== previous.request) return { status: 409, error: "OPERATION_ID_REUSED" };
        return { status: 200, sequence: previous.seq, card: JSON.parse(previous.snapshot) as SyncedCard };
      }

      const row = this.readCard(operation.cardId);
      if (!row) return { status: 404, error: "CARD_NOT_FOUND" };
      const card = JSON.parse(row.snapshot) as SyncedCard;
      if (card.version !== operation.baseVersion) return { status: 409, error: "CARD_VERSION_CONFLICT", card };
      if (operation.occurredAt > now + 300_000 || operation.occurredAt < (card.lastReviewedAt ?? 0)) {
        return { status: 400, error: "INVALID_REVIEW_TIME" };
      }

      const fsrsState = JSON.parse(row.fsrs_state) as CardInput;
      const next = scheduler.next(fsrsState, new Date(operation.occurredAt), Grades[operation.rating]).card;
      const updated = {
        ...card,
        version: card.version + 1,
        nextDueAt: next.due.getTime(),
        lastReviewedAt: operation.occurredAt,
        lastRating: operation.rating,
      };
      const snapshot = JSON.stringify(updated);
      this.db.prepare("UPDATE sync_cards SET snapshot=?, fsrs_state=? WHERE id=?")
        .run(snapshot, JSON.stringify(next), card.id);
      const event = this.db.prepare(
        "INSERT INTO sync_changes (card_id, snapshot, received_at, operation_id, request) VALUES (?,?,?,?,?)",
      ).run(card.id, snapshot, now, operation.operationId, request);
      return { status: 200, card: updated, sequence: Number(event.lastInsertRowid) };
    });
  }
}
