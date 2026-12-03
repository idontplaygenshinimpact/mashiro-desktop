import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { CardSyncStore } from "../lib/card-sync.ts";
import { createCardSyncServer } from "../lib/card-sync-server.ts";

const token = process.env.MIANSHI_CARD_SYNC_TOKEN ?? "";
const port = Number(process.env.MIANSHI_CARD_SYNC_PORT ?? 8911);
// M4：手机必须能访问 → 默认绑 0.0.0.0；限制本机可用 MIANSHI_CARD_SYNC_HOST=127.0.0.1
const host = process.env.MIANSHI_CARD_SYNC_HOST ?? "0.0.0.0";
const filename = path.resolve(process.env.MIANSHI_CARD_SYNC_DB ?? "data/card-sync.db");
const cert = process.env.MIANSHI_CARD_SYNC_CERT ? path.resolve(process.env.MIANSHI_CARD_SYNC_CERT) : "";
const key = process.env.MIANSHI_CARD_SYNC_KEY ? path.resolve(process.env.MIANSHI_CARD_SYNC_KEY) : "";
if (token.length < 32) throw new Error("请先设置 MIANSHI_CARD_SYNC_TOKEN（至少 32 字符）");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("MIANSHI_CARD_SYNC_PORT 不合法");
if (!!cert !== !!key) throw new Error("HTTPS 需同时设置 MIANSHI_CARD_SYNC_CERT 与 MIANSHI_CARD_SYNC_KEY");
if (!["0.0.0.0", "127.0.0.1", "::"].includes(host)) throw new Error("MIANSHI_CARD_SYNC_HOST 必须是 0.0.0.0 / 127.0.0.1 / ::（防任意绑定）");

mkdirSync(path.dirname(filename), { recursive: true });
const store = new CardSyncStore(filename);
const handler = createCardSyncServer(store, token, process.env.MIANSHI_CARD_SYNC_ORIGIN);
// createCardSyncServer 返回 http.Server；复用它的 request 监听器挂到 https.Server（业务逻辑零改动）
const requestListener = handler.listeners("request")[0];
const server = cert && key
  ? createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, requestListener)
  : createServer(requestListener);
server.listen(port, host, () => {
  console.log(`[card-sync] ${cert ? "HTTPS" : "HTTP"} listening on ${host}:${port}`);
  console.log(`[card-sync] 数据库 ${filename}`);
  if (!cert) console.warn("[card-sync] 未配置证书：手机无法用 HTTPS 连接。设置 MIANSHI_CARD_SYNC_CERT/KEY 启用 HTTPS");
});
server.on("close", () => store.close());
process.once("SIGINT", () => server.close());
process.once("SIGTERM", () => server.close());
