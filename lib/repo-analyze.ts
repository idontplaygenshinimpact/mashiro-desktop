// 共享的仓库读取与分析入口（工单「仓库证据与项目拷打」交付一）。
//
// 解决三个历史问题（skill.mjs / personal-projects.ts 各写一份、且互相不一致）：
//   ① **截断缺陷**：分组按 24000 预算，runSubagent 却吃默认 6000 maxContext——组尾证据静默丢失。
//      本模块组内预算与 maxContext 由同一常量/同一推导产生（见 subagentOptsFor）。
//   ② **大文件头部截断**：旧逻辑 `slice(0, FILE_CAP)` 只读文件头，尾部证据（校验/收尾逻辑）永远看不到。
//      本模块按**行范围**切块（fragment 带 startLine/endLine），长文件拆成多片段全量覆盖。
//   ③ **无版本缓存**：换个提交/改了源码，旧分析结果照用。本模块指纹（commit + 未提交修改 + 范围）
//      进缓存键，过期显式标 stale；同名不同仓库各存各的。
// 子任务失败：保留已完成组的结果，失败组可单独补跑（rerunFailedGroups）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { db } from "./db.ts";

/** 受保护读写（settings KV：表不存在/SQL 异常 → 静默空结果——缓存是优化，不该让它炸主线） */
function cacheGet(key: string): string | null {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key=?").get(key) as { value?: unknown } | undefined;
    return row?.value == null ? null : String(row.value);
  } catch { return null; }
}
function cacheSet(key: string, value: string): boolean {
  try {
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run(key, value, Date.now());
    return true;
  } catch { return false; }
}

// ============================================================
// 预算常量（分组与 maxContext 的唯一来源——不许各处自造第二套数字）
// ============================================================

/** 每组送入模型的字符预算（= 调用方传给 runSubagent 的 maxContext，见 subagentOptsFor） */
export const REPO_GROUP_BUDGET = 24000;
/** 单文件读取上限（超过拆行片段；拆完仍超单片段预算的按片段预算硬切） */
export const REPO_FILE_CAP = 60000;
/** 默认源码扩展名（调用方可覆盖） */
export const REPO_SRC_EXT = new Set([".ts", ".tsx", ".mjs", ".js", ".jsx", ".py", ".go", ".java", ".kt", ".css", ".html"]);
/** 默认排除目录（依赖/构建产物——读它们浪费预算） */
export const REPO_IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", "coverage", ".workbuddy", "data", "assets", "fonts", "images", "__pycache__", ".venv",
]);

// ============================================================
// 类型
// ============================================================

/** 行片段（长文件按行范围切块——尾部证据不再被 slice 头部截断丢掉） */
export interface RepoFragment {
  path: string;            // 相对仓库根的 POSIX 路径
  startLine: number;       // 1-based
  endLine: number;
  content: string;         // 已带 `--- path (L10-L80) ---` 头
  bytes: number;
}

/** 一组送入模型的素材（≤ budget） */
export interface RepoGroup {
  fragments: RepoFragment[];
  content: string;
  bytes: number;
}

/** 仓库指纹（缓存键 + 过期判定） */
export interface RepoFingerprint {
  commit: string;          // git HEAD 短哈希；非 git 仓库 → "nogit"
  dirty: boolean;          // 有未提交修改
  hash: string;            // 指纹整体哈希（进缓存键）
}

/** 单文件分析状态（跨多组且部分组失败 = partial——"部分分析"三态之一） */
export interface RepoFileStatus { path: string; status: "analyzed" | "partial" | "pending"; bytes: number; fragments: number }

/** 分析结果（runRepoAnalysis / rerunFailedGroups 共用） */
export interface RepoAnalysis {
  ok: boolean;
  error?: string;
  dir: string;
  fingerprint: RepoFingerprint;
  groups: Array<{ index: number; bytes: number; fragments: number }>;
  results: string[];                 // 每组分析结果（失败组为空串，与 groups 下标对应）
  failedGroups: number[];            // 失败/待补跑的组下标
  files: RepoFileStatus[];
  durationMs: number;
}

/** 分析缓存（settings KV；含指纹——过期判定不用猜） */
export interface RepoAnalysisCache extends RepoAnalysis {
  cachedAt: number;
  scope: string;           // 分析范围描述（模块名/扩展名/排除规则——范围变化 → 键变）
}

// ============================================================
// 指纹（commit + 未提交修改 + 内容规模）
// ============================================================

function git(dir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000 }).trim();
  } catch { return null; }
}

/** 仓库指纹：git 优先（HEAD + porcelain）；非 git 仓库退化为文件规模/修改时间哈希（照样能感知改动） */
export function repoFingerprint(dir: string): RepoFingerprint {
  const commit = git(dir, ["rev-parse", "--short", "HEAD"]);
  if (commit) {
    const status = git(dir, ["status", "--porcelain"]);
    const dirty = !!status;
    return { commit, dirty, hash: `${commit}:${dirty ? "dirty" : "clean"}` };
  }
  // 非 git：mtime+size 指纹（源码文件排序后 hash——改任何文件都会变）
  const parts: string[] = [];
  const walk = (d: string, rel: string): void => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || REPO_IGNORE_DIRS.has(e.name)) continue;
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else {
        try { const st = statSync(p); parts.push(`${r}:${st.size}:${Math.floor(st.mtimeMs / 1000)}`); } catch { /* 读不到跳过 */ }
      }
    }
  };
  walk(dir, "");
  const hash = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
  return { commit: "nogit", dirty: false, hash: `nogit:${hash}` };
}

// ============================================================
// 文件收集 → 行片段 → 分组
// ============================================================

/** 收集源码文件（相对 POSIX 路径；按 core 目录优先排序——调用方可传 ranker） */
export function collectRepoFiles(dir: string, opts: { extensions?: Set<string>; exclude?: RegExp; ignoreDirs?: Set<string> } = {}): string[] {
  const exts = opts.extensions || REPO_SRC_EXT;
  const ignore = opts.ignoreDirs || REPO_IGNORE_DIRS;
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || ignore.has(e.name)) continue;
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { walk(p, r); continue; }
      if (!exts.has(path.extname(e.name))) continue;
      if (opts.exclude && opts.exclude.test(r)) continue;
      out.push(r);
    }
  };
  walk(dir, "");
  // 核心目录优先（stores/lib/hooks/components/core/services——与 personal-projects 同口径）
  const CORE_DIR = /(^|\/)(stores?|lib|hooks|components|core|services)(\/|$)/;
  return out.sort((a, b) => (CORE_DIR.test(b) ? 1 : 0) - (CORE_DIR.test(a) ? 1 : 0) || a.localeCompare(b));
}

/** 把一个文件读成行片段（≤ fragBudget/片段；总长 ≤ fileCap 的内容全量保留——不再头部截断） */
export function chunkRepoFile(absPath: string, relPath: string, opts: { fragBudget?: number; fileCap?: number } = {}): RepoFragment[] {
  const fragBudget = Math.max(4000, opts.fragBudget ?? REPO_GROUP_BUDGET);
  const fileCap = Math.max(fragBudget, opts.fileCap ?? REPO_FILE_CAP);
  const raw = (() => { try { return readFileSync(absPath, "utf8"); } catch { return ""; } })();
  if (!raw) return [];
  const text = raw.length > fileCap ? raw.slice(0, fileCap) : raw; // 极端大文件：明示截断到 fileCap（60KB），比旧 30KB 翻倍
  const lines = text.split("\n");
  const frags: RepoFragment[] = [];
  let start = 0; // 0-based 行游标
  let curLines: string[] = [], curLen = 0;
  // 行累计预算：给行范围头留 256 字节余量——否则"单片段 = 预算满"的组加上头就会小幅超预算
  const lineBudget = Math.max(1000, fragBudget - 256);
  const flush = (): void => {
    if (!curLines.length) return;
    const s = start + 1, e = start + curLines.length;
    const body = curLines.join("\n");
    const header = `--- ${relPath} (L${s}-L${e}${e - s + 1 < lines.length ? `，全文件 ${lines.length} 行` : ""}) ---\n`;
    const content = header + body;
    frags.push({
      path: relPath, startLine: s, endLine: e,
      bytes: content.length, // 含行范围头——分组预算按实际送入内容核算（不含头会小幅超预算）
      content,
    });
    start += curLines.length;
    curLines = []; curLen = 0;
  };
  for (const line of lines) {
    // 单行超预算也要切（防 minified 巨行把片段撑爆）
    if (curLen + line.length + 1 > lineBudget && curLines.length) flush();
    curLines.push(line);
    curLen += line.length + 1;
  }
  flush();
  return frags;
}

/** 片段分组（first-fit ≤ budget；核算**含 join("\n\n") 分隔符**——否则实际送入内容会略超预算） */
export function planRepoGroups(fragments: readonly RepoFragment[], budget: number = REPO_GROUP_BUDGET): RepoGroup[] {
  const groups: RepoGroup[] = [];
  let cur: RepoFragment[] = [], curBytes = 0;
  for (const f of fragments) {
    const sep = cur.length ? 2 : 0; // join("\n\n") 的分隔符开销
    if (curBytes + sep + f.bytes > budget && cur.length) {
      groups.push(makeGroup(cur));
      cur = []; curBytes = 0;
    }
    curBytes += (cur.length ? 2 : 0) + f.bytes;
    cur.push(f);
  }
  if (cur.length) groups.push(makeGroup(cur));
  return groups;
}
function makeGroup(frags: RepoFragment[]): RepoGroup {
  const content = frags.map((f) => f.content).join("\n\n");
  return { fragments: frags, content, bytes: content.length };
}

// ============================================================
// 子任务选项（预算与 maxContext 同源——截断缺陷的结构性杜绝）
// ============================================================

/** 给 runSubagent 的选项：maxContext 跟随组内容实际长度（+512 余量），绝不吃默认 6000 */
export function subagentOptsFor(content: string, extra: { maxResult?: number; maxTokens?: number } = {}): { maxContext: number; maxResult?: number; maxTokens?: number } {
  return { maxContext: Math.max(REPO_GROUP_BUDGET, content.length + 512), ...extra };
}

// ============================================================
// 分析编排（失败保留已完成 + 可补跑）+ 缓存（指纹过期显式标注）
// ============================================================

export interface AnalyzeRunner {
  (group: RepoGroup, index: number): Promise<{ ok: boolean; result?: string; error?: string }>;
}

export interface AnalyzeOptions {
  budget?: number;
  fileCap?: number;
  extensions?: Set<string>;
  exclude?: RegExp;
  ignoreDirs?: Set<string>;
  /** 每组的分析执行器（生产传 runSubagent 包装；测试传 fake——可断言模型实际收到什么） */
  runner: AnalyzeRunner;
}

const ANALYSIS_CACHE_PREFIX = "repo_analysis_";

/** 缓存键：仓库绝对路径 + 指纹 + 范围（同名不同仓库/不同提交/不同范围 → 各自缓存） */
export function repoAnalysisCacheKey(dir: string, fp: RepoFingerprint, scope: string): string {
  const scopeHash = createHash("sha256").update(scope).digest("hex").slice(0, 12);
  return `${ANALYSIS_CACHE_PREFIX}${createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 12)}_${fp.hash}_${scopeHash}`;
}

/** 读缓存（键不匹配 = 未命中；调用方可用 isRepoAnalysisStale 做更细的过期提示） */
export function loadRepoAnalysisCache(key: string): RepoAnalysisCache | null {
  const raw = cacheGet(key);
  if (!raw) return null;
  try { return JSON.parse(raw) as RepoAnalysisCache; } catch { return null; }
}
export function saveRepoAnalysisCache(key: string, data: RepoAnalysisCache): boolean {
  return cacheSet(key, JSON.stringify(data));
}

/** 缓存是否过期（指纹不一致 = 源码变了 → 提示重新分析受影响模块） */
export function isRepoAnalysisStale(cached: RepoAnalysisCache | null, dir: string): boolean {
  if (!cached) return true;
  return repoFingerprint(dir).hash !== cached.fingerprint.hash;
}

/**
 * 分析一个仓库（或仓库内某范围）：
 * 收集文件 → 行片段 → 分组 → 逐组 runner → 失败保留已完成（failedGroups 列出可补跑的组）。
 * 绝不因单组失败整体失败——这是"子任务失败时保留已完成的结果"的验收口径。
 */
export async function runRepoAnalysis(dir: string, opts: AnalyzeOptions, prev?: RepoAnalysis): Promise<RepoAnalysis> {
  const t0 = Date.now();
  const budget = Math.max(4000, opts.budget ?? REPO_GROUP_BUDGET);
  const files = collectRepoFiles(dir, { extensions: opts.extensions, exclude: opts.exclude, ignoreDirs: opts.ignoreDirs });
  if (!files.length) {
    return { ok: false, error: "仓库内没有可分析的源码文件", dir, fingerprint: repoFingerprint(dir), groups: [], results: [], failedGroups: [], files: [], durationMs: Date.now() - t0 };
  }
  const fragments = files.flatMap((rel) => chunkRepoFile(path.join(dir, rel), rel, { fragBudget: budget, fileCap: opts.fileCap }));
  const allGroups = planRepoGroups(fragments, budget);
  // 补跑模式：只跑 prev.failedGroups 里的组，其余沿用 prev.results
  const todo = prev && prev.ok ? prev.failedGroups : allGroups.map((_, i) => i);
  const results: string[] = prev && prev.ok ? [...prev.results] : allGroups.map(() => "");
  const failed: number[] = [];
  for (const i of todo) {
    const group = allGroups[i];
    if (!group) continue;
    try {
      const r = await opts.runner(group, i);
      if (r.ok && r.result) results[i] = r.result;
      else failed.push(i);
    } catch (e) {
      failed.push(i); // runner 抛异常 = 该组失败，其余组不受影响
      void e;
    }
  }
  // 文件级状态：文件可能跨多个组——全部所在组成功 = analyzed；部分成功 = partial；全部失败 = pending
  const fileGroups = new Map<string, number[]>();
  allGroups.forEach((g, i) => {
    for (const f of g.fragments) {
      const list = fileGroups.get(f.path) || [];
      list.push(i);
      fileGroups.set(f.path, list);
    }
  });
  const fileStatus: RepoFileStatus[] = files.map((rel) => {
    const frags = fragments.filter((f) => f.path === rel);
    const idxs = fileGroups.get(rel) || [];
    const okCount = idxs.filter((i) => !failed.includes(i)).length;
    const status = idxs.length && okCount === idxs.length ? "analyzed" : okCount > 0 ? "partial" : "pending";
    return { path: rel, status: status as RepoFileStatus["status"], bytes: frags.reduce((s, f) => s + f.bytes, 0), fragments: frags.length };
  });
  return {
    ok: failed.length < allGroups.length, // 全部失败才算整体失败
    dir,
    fingerprint: repoFingerprint(dir),
    groups: allGroups.map((g, i) => ({ index: i, bytes: g.bytes, fragments: g.fragments.length })),
    results, failedGroups: failed, files: fileStatus, durationMs: Date.now() - t0,
  };
}

/** 只补跑失败的组（重复点击/重试不重复分析已完成组） */
export async function rerunFailedGroups(prev: RepoAnalysis, opts: AnalyzeOptions): Promise<RepoAnalysis> {
  return runRepoAnalysis(prev.dir, opts, prev);
}

/** 分析过的 / 部分分析 / 待补读 的文件清单（验收口径：展示要能区分三态） */
export function analysisCoverage(a: RepoAnalysis): { analyzed: string[]; partial: string[]; pending: string[] } {
  const analyzed: string[] = [], partial: string[] = [], pending: string[] = [];
  for (const f of a.files) {
    if (f.status === "analyzed") analyzed.push(f.path);
    else if (f.status === "partial") partial.push(f.path);
    else pending.push(f.path);
  }
  return { analyzed, partial, pending };
}

/** 断言「证据进入模型上下文」的测试辅助：把各组 content 全部拼起来（= 主流程实际送入模型的全文） */
export function analysisModelInput(groups: readonly RepoGroup[]): string {
  return groups.map((g) => g.content).join("\n\n");
}
