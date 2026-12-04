// 联机复习 HTTPS 信任链回归：自签 CA 必须真的能拉通，而不是"配了就算"。
// 覆盖：① 默认 fetch 不信任自签 CA；② 显式带 CA 的请求能通过（且仍做主机名校验）；
//       ③ NODE_EXTRA_CA_CERTS 只在进程启动时生效（运行时赋值无效）；
//       ④ 证书不覆盖地址时给出可执行提示；⑤ applyNodeExtraCaCerts 注入/合并（不丢系统 CA）。
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { makeSelfSignedCert } from "./helpers.mjs";

const HOST = "127.0.0.1";
const certs = makeSelfSignedCert([HOST]);
const skip = certs ? false : "openssl 不可用，无法生成测试证书";

process.env.MIANSHI_CARD_SYNC_CERT_DIR = certs ? certs.dir : "";

const tls = await import("../lib/card-sync-tls.ts");

test.after(() => { if (certs) { try { rmSync(certs.dir, { recursive: true, force: true }); } catch { /* ignore */ } } });

/** 起一个真实 HTTPS 服务（用测试自签证书），返回 { url, close } */
async function startHttps() {
  const server = createServer({ cert: readFileSync(certs.cert), key: readFileSync(certs.key) }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, cursor: 7, entries: [] }));
  });
  await new Promise((r) => server.listen(0, HOST, () => r(undefined)));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `https://${HOST}:${port}/api/sync/cards?after=0`, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

test("默认 fetch 不信任自签 CA；显式带 CA 的请求能通过", { skip }, async () => {
  const srv = await startHttps();
  try {
    await assert.rejects(() => fetch(srv.url), "默认信任库不含自签 CA，必须失败");
    const ca = tls.readCardSyncCa();
    assert.ok(ca, "应能读到 CA");
    const caFetch = tls.createCaFetch(ca.pem);    const res = await caFetch(srv.url, { headers: { Authorization: "Bearer test" } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.cursor, 7);
  } finally { await srv.close(); }
});

test("显式带 CA 仍做主机名校验：换地址必须失败", { skip }, async () => {
  const srv = await startHttps();
  try {
    const ca = tls.readCardSyncCa();
    assert.ok(ca, "应能读到 CA");
    const caFetch = tls.createCaFetch(ca.pem);
    // 证书只覆盖 127.0.0.1；用 localhost 访问必须被主机名校验拒绝（不能因为带了 CA 就放宽）
    const wrong = srv.url.replace(`https://${HOST}:`, "https://localhost:");
    await assert.rejects(() => caFetch(wrong, {}), "SAN 不匹配的地址必须被拒");
  } finally { await srv.close(); }
});

test("NODE_EXTRA_CA_CERTS 只在进程启动时生效：运行时赋值无效", { skip }, async () => {
  const srv = await startHttps();
  try {
    const script = `
      const url = ${JSON.stringify(srv.url)};
      const ca = ${JSON.stringify(certs.ca)};
      (async () => {
        try { const r = await fetch(url); console.log("RUNTIME_OK", r.status); }
        catch (e) { console.log("RUNTIME_FAIL", e?.cause?.code || e?.code || e?.message); }
      })();
    `;
    const run = (env) => new Promise((resolve) => {
      const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { out += d; });
      child.on("exit", () => resolve(out.trim()));
    });
    const runtime = await run({});
    assert.match(runtime, /RUNTIME_FAIL/, "运行时没有 NODE_EXTRA_CA_CERTS：必须失败");
    const startup = await run({ NODE_EXTRA_CA_CERTS: certs.ca });
    assert.match(startup, /RUNTIME_OK 200/, "启动时注入 CA：必须通过");
  } finally { await srv.close(); }
});

test("证书覆盖判断与可执行提示", { skip }, () => {
  assert.equal(tls.certCoversHost(HOST), true);
  assert.equal(tls.certCoversHost("10.20.30.40"), false);
  const hint = tls.certCoverageHint("10.20.30.40");
  assert.match(hint, /SAN/);
  assert.match(hint, /card-sync-cert|MIANSHI_CARD_SYNC_URL/);
  assert.equal(tls.certCoverageHint(HOST), "", "覆盖的地址不应给提示");
});

test("applyNodeExtraCaCerts：注入本项目 CA；已有 CA bundle 时合并而不是忽略", { skip }, () => {
  const env = {};
  const applied = tls.applyNodeExtraCaCerts(env);
  assert.equal(applied.applied, true);
  assert.equal(env.NODE_EXTRA_CA_CERTS, certs.ca);

  // 已有系统 CA bundle（本机真实情况）：必须合并，否则子进程仍不信任本项目 CA
  const preset = { NODE_EXTRA_CA_CERTS: certs.caBundle };
  const merged = tls.applyNodeExtraCaCerts(preset);
  assert.equal(merged.applied, true, "已有 bundle 且不含本项目 CA 时必须合并");
  assert.notEqual(preset.NODE_EXTRA_CA_CERTS, certs.caBundle, "不能原地覆盖系统 bundle");
  const content = readFileSync(preset.NODE_EXTRA_CA_CERTS, "utf8");
  assert.match(content, /BEGIN CERTIFICATE/, "合并文件仍是合法 PEM bundle");
  assert.ok(content.includes(readFileSync(certs.ca, "utf8").trim().split("\n")[1]), "合并文件必须含本项目 CA");

  // 已经包含本项目 CA 时不再重复合并
  const again = tls.applyNodeExtraCaCerts({ NODE_EXTRA_CA_CERTS: preset.NODE_EXTRA_CA_CERTS });
  assert.equal(again.applied, false);
  assert.equal(again.path, preset.NODE_EXTRA_CA_CERTS);
});
