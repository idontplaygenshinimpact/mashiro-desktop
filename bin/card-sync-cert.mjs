// M4：生成局域网自签名证书（手机通过 HTTPS 访问同步服务的第一步）
// 用法：node bin/card-sync-cert.mjs <输出目录> <本机局域网IP或域名>
// 例：node bin/card-sync-cert.mjs data/cert 192.168.45.103
// 调试 APK 通过 Android network_security_config 的 <debug-overrides> 信任此 CA——
// 脚本会把 CA 转成 DER 放进 mobile/android/app/src/main/res/raw/（文件名 mashiro_ca_der.der），
// 真机不需要手动安装证书；release 构建不信任它。
import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const [dirArg, hostArg] = process.argv.slice(2);
if (!dirArg || !hostArg) throw new Error("用法：node bin/card-sync-cert.mjs <输出目录> <局域网IP或域名>");
const dir = path.resolve(dirArg);
const host = String(hostArg).trim();
if (!/^[A-Za-z0-9._-]+$/.test(host)) throw new Error("主机只能是 IP 或域名（不含协议/端口/空格）");
mkdirSync(dir, { recursive: true });

const cert = path.join(dir, "server.crt");
const key = path.join(dir, "server.key");
const csr = path.join(dir, "server.csr");
const ext = path.join(dir, "server.ext");
const caCert = path.join(dir, "ca.crt");
const caKey = path.join(dir, "ca.key");

/** 把 CA 同步到调试 APK 的信任锚点（DER 格式，文件名全小写——Android 资源名约束） */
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

// 幂等：已生成过就跳过重新签发（CA 漂移会让真机装的信任锚点失效），但仍同步安卓锚点
if (existsSync(cert) && existsSync(key) && existsSync(caCert)) {
  console.log("[cert] 已存在证书，跳过生成：" + dir);
  syncAndroidTrustAnchor();
  console.log("[cert] 用 cert/key 启动服务即可；调试 APK 已内置 CA 信任");
  process.exit(0);
}

const run = (args) => execFileSync("openssl", args, { stdio: "ignore" });
// 自签 CA → 用 CA 签服务器证书（SAN 必须含局域网 IP，否则手机 Chrome/WebView 报主机名不匹配）
run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", caKey, "-out", caCert, "-days", "3650", "-subj", "/CN=Mashiro Local CA"]);
run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${host}`]);
const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host);
const san = `subjectAltName=${isIp ? "IP" : "DNS"}:${host}`;
writeFileSync(ext, `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\n${san}\n`, "utf8");
run(["x509", "-req", "-in", csr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", cert, "-days", "825", "-extfile", ext]);
syncAndroidTrustAnchor();
console.log("[cert] 已生成：");
console.log("  CA 证书: " + caCert);
console.log("  服务器证书: " + cert);
console.log("  服务器私钥: " + key);
console.log("[cert] 启动服务：" );
console.log(`  MIANSHI_CARD_SYNC_CERT="${cert}" MIANSHI_CARD_SYNC_KEY="${key}" npm run run:card-sync`);
