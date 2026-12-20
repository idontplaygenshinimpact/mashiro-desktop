// 安全域路由：安全事件汇总报告（哈希链完整性 + 近 N 天事件统计 + 最近事件，全部脱敏）
import * as security from "#lib/security-events.mjs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Router } from "#lib/routes/router.mjs";

const eMsg = (e: unknown): string => {
  const m = (e as { message?: unknown } | null | undefined)?.message;
  return m ? String(m) : String(e);
};

export function registerSecurityRoutes(router: Router): void {
  router.route("/api/security/report", "GET", (req: IncomingMessage, res: ServerResponse) => {
    try {
      const u = new URL(String(req.url), "http://x");
      const days = Number(u.searchParams.get("days")) || 7;
      const report = security.securitySummary(Date.now(), days);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(report));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: eMsg(e) }));
    }
  });
}
