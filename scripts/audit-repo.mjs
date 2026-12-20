// 全仓逐文件审计（静态、零模型）：为每个源码文件建立索引并打标记
// 输出：data/p0-acceptance/repo-audit.json
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const DIRS = ["lib", "plugins", "desktop", "mobile", "scripts", "tests", "skills"];
const TOP = ["config.mjs", "discover.mjs", "mcp-server.mjs", "run.mjs", "widget.mjs", "probe-detail2.mjs"];

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (["node_modules", ".git", "output", "dist", "build", "release", ".cache"].includes(e.name)) continue;
      walk(p, out);
    } else if (/\.(ts|mjs|js|jsx|vue|html|css)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

const allFiles = [];
for (const d of DIRS) allFiles.push(...walk(d));
for (const t of TOP) if (existsSync(t)) allFiles.push(t);

const rel = (p) => p.replace(/\\/g, "/");
const files = allFiles.map((p) => {
  const st = statSync(p);
  const text = readFileSync(p, "utf8");
  return { path: rel(p), bytes: st.size, lines: text.split("\n").length, text };
});
const isTest = (p) => p.startsWith("tests/");

function baseOf(p) {
  const m = p.replace(/\\/g, "/").match(/([a-zA-Z0-9._-]+)\.(ts|mjs|js|jsx|vue|html|css)$/);
  return m ? m[1] : path.basename(p);
}

// 引用索引：base -> Set<referrer path>（区分生产 vs 测试）
const refIndex = new Map();
for (const f of files) refIndex.set(baseOf(f.path), refIndex.get(baseOf(f.path)) || new Set());
for (const f of files) {
  const re = /(?:from\s+["']([^"']+)["'])|(?:import\(\s*["']([^"']+)["']\s*\))|(?:require\(\s*["']([^"']+)["']\s*\))/g;
  let m;
  while ((m = re.exec(f.text))) {
    const spec = m[1] || m[2] || m[3] || "";
    const b = baseOf(spec);
    if (!b) continue;
    const set = refIndex.get(b);
    if (set) set.add(f.path);
  }
}

// 路由：抓 router.route("<path>" ...)，方法在同行或紧跟的字符串里
const routeFiles = files.filter((f) => f.path.startsWith("plugins/job-hunter/routes/") && f.path.endsWith(".ts"));
const routes = [];
for (const rf of routeFiles) {
  // 抓所有 router.route("<path>" ...)；method 可为显式字符串，或省略（(req,res) / withContract 简写）
  const re = /router\.route\(\s*["']([^"']+)["']/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(rf.text))) {
    const p = m[1];
    const rest = rf.text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    let method = "(handler)";
    const mm = rest.match(/^\s*,\s*["'](GET|POST|PUT|DELETE|PATCH)["']/);
    if (mm) method = mm[1];
    const key = `${method} ${p}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ path: p, method, file: rf.path });
  }
}

const uiText = files
  .filter((f) => /^desktop\/renderer\/[^/]+\.(js|html)$/.test(f.path) || f.path === "desktop/main.ts" || f.path === "desktop/preload.js" || f.path.startsWith("mobile/www/"))
  .map((f) => f.text).join("\n");
const uiCall = (p) => uiText.includes(p.replace(/^\/api\//, ""));

const testFiles = files.filter((f) => f.path.startsWith("tests/") && /\.test\.mjs$/.test(f.path));
const testsByLib = new Map();
for (const t of testFiles) {
  for (const f of files) {
    if (!f.path.startsWith("lib/") || !f.path.endsWith(".ts")) continue;
    const base = baseOf(f.path);
    if (t.path.includes(base) || new RegExp(`(?:import|require)[^\\n]*\\b${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t.text) || t.text.includes(`../lib/${base}`)) {
      if (!testsByLib.has(f.path)) testsByLib.set(f.path, new Set());
      testsByLib.get(f.path).add(t.path);
    }
  }
}

const routeToLib = new Map();
for (const rf of routeFiles) {
  const imported = [];
  const re = /from\s+["']#lib\/([a-zA-Z0-9_-]+)\.mjs["']/g;
  let m;
  while ((m = re.exec(rf.text))) imported.push(m[1]);
  routeToLib.set(rf.path, imported);
}

const audit = {
  generatedAt: new Date().toISOString(),
  totals: { files: files.length, routes: routes.length, tests: testFiles.length },
  buckets: {},
  lib: [],
  routes: routes.map((r) => ({ ...r, ui: uiCall(r.path) })),
  orphans: [],
  noTestLib: [],
  routeNoUI: [],
  todoHits: [],
};

for (const f of files) {
  const top = f.path.includes("/") ? f.path.split("/")[0] : "(root)";
  audit.buckets[top] = (audit.buckets[top] || 0) + 1;
}

for (const f of files.filter((x) => x.path.startsWith("lib/") && x.path.endsWith(".ts"))) {
  const base = baseOf(f.path);
  const allRefs = [...(refIndex.get(base) || [])].filter((r) => r !== f.path);
  const prodRefs = allRefs.filter((r) => !isTest(r));
  const isWorker = /-worker$/.test(base);
  const route = routes.find((r) => routeToLib.get(r.file)?.includes(base));
  const entry = {
    file: f.path, lines: f.lines, bytes: f.bytes,
    exports: (f.text.match(/^export\s+(async\s+)?(function|const|class|let|interface|type)\s+\w+/gm) || []).length,
    prodReferrers: prodRefs.length,
    prodReferencedBy: prodRefs.slice(0, 6),
    testFiles: [...(testsByLib.get(f.path) || [])],
    testCount: (testsByLib.get(f.path) || new Set()).size,
    hasRoute: !!route,
  };
  if (prodRefs.length === 0 && !isWorker) audit.orphans.push({ file: f.path, base, lines: f.lines, tests: entry.testCount });
  if (entry.testCount === 0) audit.noTestLib.push({ file: f.path, lines: f.lines, exports: entry.exports });
  audit.lib.push(entry);
}

for (const r of audit.routes) {
  if (!r.ui) audit.routeNoUI.push({ path: r.path, method: r.method, file: r.file });
}

const flagRe = /(TODO|FIXME|待复跑|未实现|待验|暂未|尚未|DEMO_MODE|isDemoMode|回退即|mock\s+LLM)/i;
for (const f of files.filter((x) => /^(lib|plugins|desktop)\//.test(x.path))) {
  for (const line of f.text.split("\n")) {
    if (flagRe.test(line)) audit.todoHits.push({ file: f.path, line: line.trim().slice(0, 150) });
  }
}

writeFileSync("data/p0-acceptance/repo-audit.json", JSON.stringify(audit, null, 2));
console.log(JSON.stringify({
  totals: audit.totals,
  buckets: audit.buckets,
  libCount: audit.lib.length,
  libNoTest: audit.noTestLib.length,
  orphans: audit.orphans.length,
  routesNoUI: audit.routeNoUI.length,
  routeTotal: audit.routes.length,
  todoHits: audit.todoHits.length,
}, null, 2));
