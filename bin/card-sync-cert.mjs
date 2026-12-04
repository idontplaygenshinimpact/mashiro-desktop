// M4：生成局域网自签名证书（手机通过 HTTPS 访问同步服务的第一步）
// 用法：node bin/card-sync-cert.mjs <输出目录> <IP或域名[,IP或域名...]>
// 例：node bin/card-sync-cert.mjs data/cert 192.168.45.103,172.16.12.137
//
// 设计要点：
//  - 支持多个 SAN：家里 WiFi / 有线网 / 热点 的 IP 可以一次签进去，换网络不用重来；
//  - CA 复用：CA 一旦生成就不再动（APK 内置的信任锚点是它，换了会让已装 APK 失效），
//    只在 SAN 不覆盖新地址时用同一 CA 重签服务器证书——**APK 无需重构建**；
//  - 调试 APK 通过 Android network_security_config 的 <debug-overrides> 信任此 CA，
//    脚本自动把 CA 转 DER 放到 res/raw/mashiro_ca_der.der；release 构建不信任它。
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const [dirArg, hostArg] = process.argv.slice(2);
if (!dirArg || !hostArg) throw new Error("用法：node bin/card-sync-cert.mjs <输出目录> <IP或域名[,IP或域名...]>");
const dir = path.resolve(dirArg);
const hosts = String(hostArg).split(",").map((h) => h.trim()).filter(Boolean);
if (!hosts.length) throw new Error("至少提供一个 IP 或域名");
for (const h of hosts) {
  if (!/^[A-Za-z0-9._-]+$/.test(h)) throw new Error(`主机只能是 IP 或域名（不含协议/端口/空格）：${h}`);
}
mkdirSync(dir, { recursive: true });

const cert = path.join(dir, "server.crt");
const key = path.join(dir, "server.key");
const csr = path.join(dir, "server.csr");
const ext = path.join(dir, "server.ext");
const caCert = path.join(dir, "ca.crt");
const caKey = path.join(dir, "ca.key");

const run = (args) => execFileSync("openssl", args, { stdio: "ignore" });
const isIp = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h);
const sanLine = () => "subjectAltName=" + hosts.map((h) => `${isIp(h) ? "IP" : "DNS"}:${h}`).join(",");

/** 把 CA 同步到调试 APK 的信任锚点（DER，文件名全小写——Android 资源名约束） */
function syncAndroidTrustAnchor() {
  const rawDir = path.resolve(import.meta.dirname, "..", "mobile", "android", "app", "src", "main", "res", "raw");
  const dest = path.join(rawDir, "mashiro_ca_der.der");
  try {
    mkdirSync(rawDir, { recursive: true });
    execFileSync("openssl", ["x509", "-in", caCert, "-outform", "DER", "-out", dest], { stdio: "ignore" });
    console.log("[cert] 调试 APK 信任锚点已更新: " + dest);
  } catch (e) {
    console.warn("[cert] 无法同步安卓信任锚点（不影响桌面/浏览器联机）: " + String(e?.message || e).slice(0, 120));
  }
}

/** 现有服务器证书是否已覆盖全部 hosts（读 SAN 判断，避免重复重签） */
function certCoversAllHosts() {
  try {
    const text = execFileSync("openssl", ["x509", "-in", cert, "-noout", "-text"], { encoding: "utf8" });
    const m = text.match(/Subject Alternative Name:\s*\n\s*([^\n]+)/);
    if (!m) return false;
    const listed = m[1].split(",").map((s) => s.trim().toLowerCase());
    return hosts.every((h) => listed.some((entry) => entry.endsWith(":" + h.toLowerCase())));
  } catch { return false; }
}

// CA 一次性：已存在就复用（换 CA 会让已装 APK 的信任锚点失效）
if (!existsSync(caCert) || !existsSync(caKey)) {
  console.log("[cert] 生成新 CA（首次）");
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCert, "-days", "3650", "-subj", "/CN=Mashiro Local CA"]);
} else {
  console.log("[cert] 复用已有 CA（保持 APK 信任锚点不变）");
}

if (existsSync(cert) && existsSync(key) && certCoversAllHosts()) {
  console.log("[cert] 服务器证书已覆盖全部地址，跳过重签：" + hosts.join(", "));
  syncAndroidTrustAnchor();
  console.log("[cert] 启动服务：");
  console.log(`  MIANSHI_CARD_SYNC_CERT="${cert}" MIANSHI_CARD_SYNC_KEY="${key}" npm run run:card-sync`);
  process.exit(0);
}

// 用同一 CA 重签服务器证书（SAN 含全部地址）
run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${hosts[0]}`]);
writeFileSync(ext, `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\n${sanLine()}\n`, "utf8");
run(["x509", "-req", "-in", csr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", cert, "-days", "825", "-extfile", ext]);
syncAndroidTrustAnchor();
console.log("[cert] 服务器证书已签发，SAN：" + hosts.join(", "));
console.log("[cert] 启动服务：");
console.log(`  MIANSHI_CARD_SYNC_CERT="${cert}" MIANSHI_CARD_SYNC_KEY="${key}" npm run run:card-sync`);
