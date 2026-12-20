// 隐私/数据主体权利路由：导出个人业务数据 + 按范围清除（必须显式 confirm="DELETE"）
import { readBody } from "#lib/widget-core.mjs";
import * as privacy from "#lib/privacy-center.mjs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Router } from "#lib/routes/router.mjs";

const eMsg = (e: unknown): string => {
  const m = (e as { message?: unknown } | null | undefined)?.message;
  return m ? String(m) : String(e);
};

export function registerPrivacyRoutes(router: Router): void {
  router.route("/api/privacy/export", "GET", (_req: IncomingMessage, res: ServerResponse) => {
    try {
      const data = privacy.exportUserData();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="mashiro-privacy-export.json"',
      });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: eMsg(e) }));
    }
  });

  router.route("/api/privacy/clear", "POST", (req: IncomingMessage, res: ServerResponse) => {
    readBody(req, res, (raw: string) => {
      try {
        const body = JSON.parse(String(raw || "{}")) as { scope?: unknown; confirm?: unknown };
        const result = privacy.clearLocalData(body);
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: eMsg(e) }));
      }
    });
  });
}
