// 传递覆盖分析：从 tests 出发按 import 图反向可达，重算「无测试 lib」与「孤岛」
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";

const files = [];
function walk(d) {
  if (!existsSync(d)) return;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name).replace(/\\/g, "/");
    if (e.isDirectory()) {
      if (["node_modules", ".git", "output", "dist", "release", ".cache"].includes(e.name)) continue;
      walk(p);
    } else if (/\.(ts|mjs|js|jsx|vue)$/.test(e.name)) files.push(p);
  }
}
for (const d of ["lib", "plugins", "desktop", "tests", "scripts", "skills", "mobile", "bin"]) walk(d);
for (const f of ["config.mjs", "mcp-server.mjs", "widget.mjs", "run.mjs", "discover.mjs"]) if (existsSync(f)) files.push(f);

const text = {};
for (const f of files) text[f] = readFileSync(f, "utf8");

function resolve(from, spec) {
  // 项目 #lib/* 别名（package.json imports）→ ./lib/*
  let target = null;
  if (spec.startsWith("#lib/")) {
    target = path.posix.normalize("lib/" + spec.slice("#lib/".length));
    // #lib/xxx.mjs 对应 lib/xxx.ts 或 lib/xxx.mjs
    if (!existsSync(target) && target.endsWith(".mjs")) target = target.replace(/\.mjs$/, ".ts");
  } else if (spec.startsWith(".")) {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  }
  if (target && existsSync(target)) return target;
  return null;
}

const edges = {};
for (const f of files) {
  edges[f] = new Set();
  const re = /(?:from\s+["']([^"']+)["'])|(?:import\(\s*["']([^"']+)["']\s*\))|(?:require\(\s*["']([^"']+)["']\s*\))/g;
  let m;
  while ((m = re.exec(text[f]))) {
    const s = m[1] || m[2] || m[3];
    const r = resolve(f, s);
    if (r) edges[f].add(r);
  }
}

const rev = {};
for (const f of files) rev[f] = new Set();
for (const [f, set] of Object.entries(edges)) for (const r of set) { if (!rev[r]) rev[r] = new Set(); rev[r].add(f); }

// 测试可达：从 tests 沿正向 import 边出发
const testReached = new Set();
const q = files.filter((f) => f.startsWith("tests/"));
while (q.length) {
  const cur = q.pop();
  if (testReached.has(cur)) continue;
  testReached.add(cur);
  for (const nxt of edges[cur] || []) if (!testReached.has(nxt)) q.push(nxt);
}

// 生产可达：从非 test / 非脚本入口沿正向 import 边出发（排除 lib 自身作为起点）
const prodReached = new Set();
const pq = files.filter((f) => !f.startsWith("tests/") && !f.startsWith("scripts/") && !f.startsWith("lib/"));
while (pq.length) {
  const cur = pq.pop();
  if (prodReached.has(cur)) continue;
  prodReached.add(cur);
  for (const nxt of edges[cur] || []) if (!prodReached.has(nxt)) pq.push(nxt);
}

const libs = files.filter((f) => f.startsWith("lib/") && f.endsWith(".ts"));
const noTest = libs.filter((f) => !testReached.has(f));
const orphans = libs.filter((f) => !prodReached.has(f) && !/-worker\.ts$/.test(f));

const out = {
  totalLibTs: libs.length,
  testCovered: libs.length - noTest.length,
  noTest,
  orphans,
  prodReachableCount: libs.length - orphans.length,
};
writeFileSync("data/p0-acceptance/repo-coverage.json", JSON.stringify(out, null, 2));
console.log("lib ts:", libs.length, "测试可达:", libs.length - noTest.length, "无测试:", noTest.length);
console.log("无测试 list:\n" + noTest.join("\n"));
console.log("孤岛:", orphans.length, orphans.join(", "));
console.log("生产可达:", libs.length - orphans.length);
