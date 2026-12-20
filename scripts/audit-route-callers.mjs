// 路由调用方分类：无 UI 路由的调用方（排除路由定义自身），区分 DEAD / TEST-ONLY / SCRIPT-ONLY / CALLED
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";

const audit = JSON.parse(readFileSync("data/p0-acceptance/repo-audit.json", "utf8"));
const files = [];
function walk(d) {
  if (!existsSync(d)) return;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) {
      if (["node_modules", ".git", "output", "dist", "build", "release", ".cache"].includes(e.name)) continue;
      walk(p);
    } else if (/\.(ts|mjs|js|jsx|vue|html)$/.test(e.name)) {
      try { if (statSync(p).size < 4 * 1024 * 1024) files.push({ p: p.replace(/\\/g, "/"), t: readFileSync(p, "utf8") }); } catch { /* ignore */ }
    }
  }
}
for (const d of ["lib", "plugins", "desktop", "mobile", "scripts", "tests", "skills"]) walk(d);

// 手工确认的拼接调用（文本扫描看不到）
const CONCAT = {
  "/api/platforms/search": "desktop/renderer/panel-jobs.js P_API + \"/search\"",
  "/api/platforms/apply": "desktop/renderer/panel-jobs.js P_API + \"/apply\"",
  "/api/expression/action": "desktop/main.ts widgetPost /api/expression/action",
};

const out = [];
for (const r of audit.routeNoUI) {
  if (CONCAT[r.path]) { out.push({ ...r, kind: "CALLED(拼接)", callers: [CONCAT[r.path]] }); continue; }
  const key = r.path.replace(/^\/api\//, "");
  const hits = files
    .filter((f) => !f.p.includes("job-hunter/routes/") && !f.p.includes("repo-audit") && f.t.includes(key))
    .map((f) => f.p);
  let kind;
  if (hits.length === 0) kind = "DEAD";
  else if (hits.every((c) => c.startsWith("tests/"))) kind = "TEST-ONLY";
  else if (hits.every((c) => c.startsWith("scripts/"))) kind = "SCRIPT-ONLY";
  else kind = "CALLED";
  out.push({ ...r, kind, callers: hits.slice(0, 6) });
}
writeFileSync("data/p0-acceptance/route-noUI-classified.json", JSON.stringify(out, null, 2));
const byKind = {};
for (const x of out) byKind[x.kind] = (byKind[x.kind] || 0) + 1;
console.log("routes total", audit.routes.length, "noUI", audit.routeNoUI.length, JSON.stringify(byKind));
for (const x of out) console.log(x.kind.padEnd(12), x.method.padEnd(9), x.path);
