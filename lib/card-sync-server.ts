import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CardSyncStore, type ReviewOperation } from "./card-sync.ts";
import { ShortInterviewStore } from "./short-interview.ts";
import { readBodyJson } from "./routes/contract.ts";

const key = z.string().min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/);
const PublishedCard = z.object({
  id: key,
  question: z.string().trim().min(1).max(1000),
  answer: z.string().max(5000),
  sourceId: z.string().trim().min(1).max(200),
  // 评分要点（短面试逐条判定用）。可选：旧客户端/旧卡没有也能发布，
  // 缺省时服务端从参考答案里的"答对标准"解析，仍能给出依据。
  keyPoints: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
});
const Review = z.object({
  operationId: key,
  cardId: key,
  baseVersion: z.number().int().positive(),
  rating: z.number().int().min(0).max(3).transform((rating) => rating as ReviewOperation["rating"]),
  occurredAt: z.number().int().positive(),
});
const Cursor = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const digest = (header: string) => createHash("sha256").update(header).digest();
const webAssets = new Map([
  ["/", { file: "index.html", type: "text/html" }],
  ["/style.css", { file: "style.css", type: "text/css" }],
  ["/app.js", { file: "app.js", type: "text/javascript" }],
  ["/sw.js", { file: "sw.js", type: "text/javascript" }],
]);
const syncMethods = new Map([
  ["/api/sync/cards", ["GET", "POST"]],
  ["/api/sync/reviews", ["POST"]],
  // 桌面回流消费手机「加入定点复测」请求（增量游标）
  ["/api/sync/retest-requests", ["GET"]],
]);
/** 短面试端点：CORS 预检按路径前缀放行（含 /api/short-interview/{id} 这类参数化路径） */
const siPath = /^\/api\/short-interview(\/[^/]+)?$/;
const isSiPath = (pathname: string) => siPath.test(pathname);
const siMethods = (pathname: string): string[] | undefined => {
  if (pathname === "/api/short-interview/start") return ["POST"];
  if (pathname === "/api/short-interview/answer") return ["POST"];
  if (pathname === "/api/short-interview/retest") return ["POST"]; // 加入定点复测
  if (siPath.test(pathname)) return ["GET"];
  return undefined;
};
const corsHeaders = ["authorization", "content-type"];

const SiAnswerInput = z.object({
  sessionId: z.string().trim().min(1).max(80),
  cardId: z.string().trim().min(1).max(160),
  submissionId: z.string().trim().min(1).max(120),
  answer: z.string().max(8000),
});

/** 加入定点复测：requestId 由客户端生成，重试复用同一个（幂等） */
const SiRetestInput = z.object({
  sessionId: z.string().trim().min(1).max(80),
  cardId: z.string().trim().min(1).max(160),
  requestId: z.string().trim().min(1).max(120),
});

/** 独立复习 API，部署时在私有 HTTPS 入口后运行。 */
export function createCardSyncServer(store: CardSyncStore, token: string, extraOrigin?: string) {
  if (token.length < 32) throw new Error("请设置至少 32 字符的联机复习凭据");
  const expected = digest("Bearer " + token);
  // 短面试与卡组同库：会话/答案与卡版本一起备份，避免两套数据漂移
  const interviews = new ShortInterviewStore(store.connection, store);
  const allowedOrigins = new Set(["capacitor://localhost", "http://localhost", "https://localhost"]);
  if (extraOrigin) {
    const url = new URL(extraOrigin);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("MIANSHI_CARD_SYNC_ORIGIN 必须是单个 HTTPS 源");
    }
    allowedOrigins.add(url.origin);
  }
  return createServer(async (req, res) => {
    const reply = (status: number, body: object) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };

    try {
      const url = new URL(req.url || "/", "http://localhost");
      const methods = syncMethods.get(url.pathname) || siMethods(url.pathname);
      if (methods) {
        const origin = req.headers.origin;
        const allowed = origin && allowedOrigins.has(origin);
        res.setHeader("Vary", "Origin");
        if (allowed) res.setHeader("Access-Control-Allow-Origin", origin);

        if (req.method === "OPTIONS") {
          res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
          const method = req.headers["access-control-request-method"] || "";
          const headers = (req.headers["access-control-request-headers"] || "")
            .toLowerCase().split(",").map((header) => header.trim()).filter(Boolean);
          if (!allowed || !methods.includes(method) || headers.some((header) => !corsHeaders.includes(header))) {
            return reply(403, { ok: false, error: "CORS_PREFLIGHT_DENIED" });
          }
          res.writeHead(204, {
            "Access-Control-Allow-Methods": methods.join(", "),
            "Access-Control-Allow-Headers": corsHeaders.join(", "),
          });
          return res.end();
        }
      }
      const asset = req.method === "GET" ? webAssets.get(url.pathname) : undefined;
      if (asset) {
        const content = await readFile(path.join(import.meta.dirname, "..", "mobile", "www", asset.file));
        res.writeHead(200, {
          "Content-Type": asset.type + "; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        return res.end(content);
      }
      if (req.method === "GET" && url.pathname === "/api/health") return reply(200, { ok: true });
      if (!timingSafeEqual(digest(req.headers.authorization || ""), expected)) {
        return reply(401, { ok: false, error: "UNAUTHORIZED" });
      }
      if (req.method === "GET" && url.pathname === "/api/sync/cards") {
        const parsed = Cursor.safeParse(Object.fromEntries(url.searchParams));
        if (!parsed.success) return reply(400, { ok: false, error: "INVALID_CURSOR" });
        return reply(200, { ok: true, ...store.changes(parsed.data.after, parsed.data.limit) });
      }
      // ---------- 短面试（三题文字轮）：续接 / 提交幂等 / 漏答转复习 ----------
      if (req.method === "GET" && isSiPath(url.pathname)) {
        const id = url.pathname.split("/")[3] || "";
        if (!id) return reply(400, { ok: false, error: "INVALID_SESSION" });
        if (id === "start" || id === "answer") return reply(405, { ok: false, error: "METHOD_NOT_ALLOWED" });
        const session = interviews.get(id);
        if (!session) return reply(404, { ok: false, error: "SESSION_NOT_FOUND" });
        return reply(200, { ok: true, session, summary: interviews.summary(id) });
      }
      if (req.method === "POST" && url.pathname === "/api/short-interview/start") {
        const started = interviews.start();
        if (started.ok === false) return reply(404, { ok: false, error: started.error });
        return reply(200, { ok: true, session: started.session });
      }
      if (req.method === "POST" && url.pathname === "/api/short-interview/answer") {
        req.setEncoding("utf8");
        const input = await readBodyJson(req, res);
        if (input.ok === false) return reply(input.status, { ok: false, error: input.error });
        const parsed = SiAnswerInput.safeParse(input.body);
        if (!parsed.success) return reply(400, { ok: false, error: "INVALID_ANSWER" });
        const out = interviews.answer(parsed.data);
        if (out.ok === false) return reply(404, { ok: false, error: out.error });
        return reply(200, {
          ok: true, replayed: out.replayed, session: out.session, result: out.result,
          summary: interviews.summary(out.session.id),
        });
      }
      // 手机结果页「加入定点复测」：写一条请求，桌面下次回流消费（同考点复用未完成任务）
      if (req.method === "POST" && url.pathname === "/api/short-interview/retest") {
        req.setEncoding("utf8");
        const input = await readBodyJson(req, res);
        if (input.ok === false) return reply(input.status, { ok: false, error: input.error });
        const parsed = SiRetestInput.safeParse(input.body);
        if (!parsed.success) return reply(400, { ok: false, error: "INVALID_RETEST_REQUEST" });
        const out = interviews.requestRetest(parsed.data);
        if (out.ok === false) {
          const status = out.error === "SESSION_NOT_FOUND" ? 404 : 409;
          return reply(status, { ok: false, error: out.error });
        }
        // duplicated=true 时也返回 200：重复点击/重试是预期行为，不是错误
        return reply(200, { ok: true, duplicated: out.duplicated, requestId: out.requestId, cardId: out.cardId });
      }
      // 桌面增量消费：按 rowid 游标取待处理的复测请求
      if (req.method === "GET" && url.pathname === "/api/sync/retest-requests") {
        const after = Number(url.searchParams.get("after") || 0);
        if (!Number.isSafeInteger(after) || after < 0) return reply(400, { ok: false, error: "INVALID_CURSOR" });
        return reply(200, { ok: true, ...interviews.listRetestRequests(after, 100) });
      }

      const isPublish = req.method === "POST" && url.pathname === "/api/sync/cards";
      const isReview = req.method === "POST" && url.pathname === "/api/sync/reviews";
      if (!isPublish && !isReview) return reply(404, { ok: false, error: "NOT_FOUND" });

      req.setEncoding("utf8");
      const input = await readBodyJson(req, res);
      if (input.ok === false) return reply(input.status, { ok: false, error: input.error });
      let result;
      if (isPublish) {
        const parsed = PublishedCard.safeParse(input.body);
        if (!parsed.success) return reply(400, { ok: false, error: "INVALID_CARD" });
        result = store.publish(parsed.data);
      } else {
        const parsed = Review.safeParse(input.body);
        if (!parsed.success || parsed.data.rating === undefined) return reply(400, { ok: false, error: "INVALID_REVIEW" });
        result = store.applyReview({ ...parsed.data, rating: parsed.data.rating });
      }
      const { status, ...body } = result;
      reply(status, { ok: status === 200, ...body });
    } catch {
      reply(500, { ok: false, error: "SYNC_WRITE_FAILED" });
    }
  });
}
