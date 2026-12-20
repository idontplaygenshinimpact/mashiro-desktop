// 系统自检：定期扫描隐患，能自动修的修，不能修的进报告
// 触发：widget 启动后 60s + 每 6 小时；面板「爬取产出」Tab 可手动点「立即检查」
// 覆盖（对应真实踩过的坑）：
//   1. 表无限堆积（trace_llm/seen_urls/chat_history/decision_ledger/trace_tools）→ 自动清理留最近 N
//   2. 产出目录污染（chat_solutions/study_notes 出现 <300B 的"讲解"→ 测试/异常写入特征）→ 报告
//   3. 巡检停摆（patrol_last_run 距今超过 2 倍间隔 → 疑似定时器挂了）→ 报告
//   4. LLM 失败率（最近 100 次调用 ok=0 占比 >30% → 端点/Key 异常）→ 报告
//   5. 错误日志活跃（widget-error.log 最近 24h 有新错误）→ 报告
//   6. DB 体积（>200MB → 需要 VACUUM/归档）→ 报告
//   7. 爬取产出目录堆积（discover 目录 >40 个 → 建议归档旧的）→ 报告
//   8. 数据备份健康（从未备份 / 距上次备份 >48h → 数据有丢失风险）→ 报告
// 全量 TS 升级工单阶段 3：lib/self-check.mjs → .ts（widget.mjs 惰性 import 与 tests 按 .mjs 路径加载 → 保留同名一行桶）
import { db } from "./db.mjs";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { hoursSinceLastBackup, getLastBackupOutcome } from "./backup.mjs";
import { errMsg } from "./text-utils.ts"; // 技术债 L3 同类收敛：错误转字符串单点
import { verifySecurityChain } from "./security-events.ts";

/** 单条检查结论（面板逐项展示） */
export interface SelfCheckItem {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}
/** 需要人处理的问题（fixed=true 表示已自动修复） */
export interface SelfCheckIssue {
  level: "warn" | "error";
  name: string;
  detail: string;
  fixed?: boolean;
}
export interface SelfCheckReport {
  ok: boolean;
  at: number;
  issues: SelfCheckIssue[];
  checks: SelfCheckItem[];
}

// 各表保留上限（超出自动清理最旧行）；seen_urls 无 id 列，用 seen_at 排序删最旧
export const TABLE_LIMITS: Record<string, number> = {
  trace_llm: 3000,        // 每次 LLM 调用一行：3000 次调用够诊断，多了没意义
  trace_tools: 3000,
  seen_urls: 1000,        // 内存镜像只留 500，DB 留 1000 防抖动
  chat_history: 200,      // 与 memory.appendChat 的清理口径一致
  decision_ledger: 3000,
};
const CLEAN_SQL: Record<string, (limit: number) => string> = {
  seen_urls: (limit) => `DELETE FROM seen_urls WHERE url IN (SELECT url FROM seen_urls ORDER BY seen_at DESC LIMIT -1 OFFSET ${limit})`,
};
const DEFAULT_CLEAN_SQL = (table: string, limit: number): string =>
  `DELETE FROM [${table}] WHERE id <= (SELECT MAX(id) FROM [${table}]) - ${limit}`;

const ROOT = path.join(import.meta.dirname, "..");
// 数据目录：与 lib/backup.ts、lib/db.ts、lib/zhenti.ts 等 8 个模块保持同一口径
// （2026-10-17 修复：此前这里是**唯一**硬编码 <repo>/data、不认 MIANSHI_DATA_DIR 的写法，
//  导致测试/打包版下自检去读**真实仓库**的 data/——测试里改 MIANSHI_DATA_DIR 也治不好它，
//  且 widget-error.log 与 mianshi.db 会来自两个不同的数据目录）
const DATA_DIR = process.env.MIANSHI_DATA_DIR || path.join(ROOT, "data");
const OUTPUT_DIR = process.env.MIANSHI_OUTPUT_DIR || path.join(ROOT, "output");

/** 跑一次完整自检：自动清理超限表 + 逐项检查 */
export function runSelfCheck({ now = Date.now(), outputDir = OUTPUT_DIR }: { now?: number; outputDir?: string } = {}): SelfCheckReport {
  const issues: SelfCheckIssue[] = [];
  const checks: SelfCheckItem[] = [];
  const addCheck = (name: string, status: "ok" | "warn" | "error", detail: string): void => { checks.push({ name, status, detail }); };
  const warn = (name: string, detail: string, fixed = false): void => {
    issues.push({ level: "warn", name, detail, ...(fixed ? { fixed } : {}) });
    addCheck(name, "warn", detail);
  };
  const okc = (name: string, detail: string): void => addCheck(name, "ok", detail);

  // ---------- 1) 表堆积：超限自动清理 ----------
  for (const [table, limit] of Object.entries(TABLE_LIMITS)) {
    try {
      const row = db.prepare(`SELECT COUNT(*) n FROM [${table}]`).get() as { n?: unknown } | undefined;
      const n = Number(row?.n || 0);
      if (n > limit) {
        const sql = CLEAN_SQL[table] ? CLEAN_SQL[table](limit) : DEFAULT_CLEAN_SQL(table, limit);
        const del = Number(db.prepare(sql).run().changes || 0);
        warn("数据表堆积", `${table} 有 ${n} 行（上限 ${limit}），已自动清理最旧 ${del} 行`, true);
      } else {
        okc("数据表堆积", `${table} ${n}/${limit}`);
      }
    } catch (e) {
      warn("数据表堆积", `${table} 检查失败: ${errMsg(e).slice(0, 60)}`);
    }
  }

  // ---------- 2) 产出目录污染（异常小文件 = 测试/占位写入特征） ----------
  try {
    const tiny: string[] = [];
    for (const sub of ["chat_solutions", "study_notes"]) {
      const dir = path.join(outputDir, sub);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".md")) continue;
        try {
          const size = statSync(path.join(dir, f)).size;
          if (size > 0 && size < 300) tiny.push(`${sub}/${f}（${size}B）`);
        } catch { /* ignore */ }
      }
    }
    if (tiny.length) {
      warn("产出目录异常", `发现 ${tiny.length} 个异常小文件（<300B，疑似测试/占位写入）：${tiny.slice(0, 3).join("、")}${tiny.length > 3 ? ` 等 ${tiny.length} 个` : ""}`, false);
    } else {
      okc("产出目录", "无异常小文件");
    }
  } catch (e) {
    warn("产出目录", `检查失败: ${errMsg(e).slice(0, 60)}`);
  }

  // ---------- 3) 巡检停摆 ----------
  try {
    const patrolRow = db.prepare("SELECT value FROM settings WHERE key='patrol_last_run'").get() as { value?: unknown } | undefined;
    const intervalRow = db.prepare("SELECT value FROM settings WHERE key='patrol_interval_min'").get() as { value?: unknown } | undefined;
    const lastRun = Number(patrolRow?.value || 0);
    const intervalMin = Math.max(15, Number(intervalRow?.value || 60) || 60);
    if (lastRun > 0) {
      const ageMin = (now - lastRun) / 60000;
      if (ageMin > intervalMin * 2 + 30) {
        warn("自动巡检疑似停摆", `上次巡检在 ${Math.round(ageMin)} 分钟前（间隔 ${intervalMin} 分钟），超过 2 倍间隔，检查 widget 进程/定时器`);
      } else {
        okc("自动巡检", `${Math.round(ageMin)} 分钟前跑过（间隔 ${intervalMin} 分钟）`);
      }
    } else {
      okc("自动巡检", "尚未运行过（正常：首次启动后按间隔触发）");
    }
  } catch { okc("自动巡检", "配置不可读"); }

  // ---------- 4) LLM 失败率 ----------
  try {
    const rows = db.prepare("SELECT ok FROM trace_llm ORDER BY id DESC LIMIT 100").all() as Array<{ ok?: unknown }>;
    if (rows.length >= 10) {
      const fails = rows.filter((r) => !r.ok).length;
      const rate = fails / rows.length;
      if (rate > 0.3) {
        warn("LLM 调用失败率高", `最近 ${rows.length} 次调用失败 ${fails} 次（${Math.round(rate * 100)}% > 30%），检查 API Key/网络/端点`);
      } else {
        okc("LLM 调用", `最近 ${rows.length} 次失败 ${fails} 次（${Math.round(rate * 100)}%）`);
      }
    } else {
      okc("LLM 调用", `样本不足（${rows.length} 次）`);
    }
  } catch { okc("LLM 调用", "trace 表不可用"); }

  // ---------- 5) 错误日志活跃 ----------
  try {
    const logFile = path.join(DATA_DIR, "widget-error.log");
    if (existsSync(logFile)) {
      const stat = statSync(logFile);
      if (now - stat.mtimeMs < 24 * 3600 * 1000) {
        const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
        // 2026-10-17 修复：此前用 /^\d{4}-.../ 锚在行首，且只看最后 20 行——
        // widget.mjs 写的是 **[ISO] msg**（方括号开头），且日志里混有 Node 的
        // "(node:123) ExperimentalWarning: ..." 噪音行 → 该检查**恒为 0**，
        // 于是 239 条真实错误也永远报"最近 24h 无新增错误"（假绿）。
        // 现改为：全量扫描 + 认 [ISO] 时间戳 + 按 UTC 解析（写端用 toISOString）。
        const TS_RE = /\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/;
        const ERROR_WINDOW_MS = 24 * 3600 * 1000;
        const in24h = lines.reduce((n, line) => {
          const m = line.match(TS_RE);
          if (!m) return n; // 无时间戳的噪音行（Node 警告等）跳过
          const t = new Date(`${m[1]}+00:00`).getTime(); // 写端为 UTC（toISOString），必须显式按 UTC 解析
          return Number.isFinite(t) && now - t < ERROR_WINDOW_MS ? n + 1 : n;
        }, 0);
        if (in24h > 0) {
          // 取样时同样只认带时间戳的真实错误行，避免把 Node 警告当"最近错误"展示
          const real = lines.filter((l) => TS_RE.test(l));
          const last = real.length ? real[real.length - 1] : "";
          warn("错误日志活跃", `widget-error.log 最近 24h 新增 ${in24h} 条错误（最近：${last.slice(0, 100)}）`);
        } else {
          okc("错误日志", "最近 24h 无新增错误");
        }
      } else {
        okc("错误日志", "最近 24h 无新增错误");
      }
    } else {
      okc("错误日志", "无错误日志文件");
    }
  } catch { okc("错误日志", "不可读"); }

  // ---------- 6) DB 体积 ----------
  try {
    const dbFile = path.join(DATA_DIR, "mianshi.db");
    if (existsSync(dbFile)) {
      const mb = statSync(dbFile).size / 1024 / 1024;
      if (mb > 200) {
        warn("数据库体积", `mianshi.db 已达 ${mb.toFixed(1)}MB（>200MB），建议备份后 VACUUM`);
      } else {
        okc("数据库体积", `${mb.toFixed(1)}MB`);
      }
    }
  } catch { okc("数据库体积", "不可读"); }

  // ---------- 7) 爬取产出目录堆积 ----------
  try {
    if (existsSync(outputDir)) {
      const dirs = readdirSync(outputDir).filter((d) => /^\d{4}-\d{2}-\d{2}_discover$/.test(d));
      if (dirs.length > 40) {
        warn("产出目录堆积", `已有 ${dirs.length} 个 discover 目录（>40），建议归档旧的（如 output/archive/）`);
      } else {
        okc("产出目录", `${dirs.length} 个 discover 目录`);
      }
    }
  } catch { okc("产出目录", "不可读"); }

  // ---------- 8) 数据备份健康（数据安全：从未备份 / 超 48h 未备份 / 上次失败 → 风险提示） ----------
  try {
    // 架构评审遗留收尾工单任务 1：上次备份失败原因可见（backup.mjs 持久记录——失败不再静默）
    const last = getLastBackupOutcome() as { ok?: boolean; ts?: number; error?: unknown } | null | undefined;
    if (last && last.ok === false) {
      const when = last.ts ? new Date(last.ts).toLocaleString("zh-CN", { hour12: false }) : "未知时间";
      warn("数据备份", `上次自动备份失败（${when}）：${String(last.error || "未知原因").slice(0, 100)}——检查磁盘空间/目录权限，或手动备份`);
    } else {
      const h = hoursSinceLastBackup();
      if (h === Infinity) {
        warn("数据备份", "从未备份——建议立即备份（设置→数据维护→💾 立即备份；之后每天自动备份一次）");
      } else if (h > 48) {
        warn("数据备份", `距上次备份已 ${Math.round(h)} 小时（>48h）——检查自动备份定时器或手动备份`);
      } else {
        okc("数据备份", `距上次备份 ${Math.round(h)} 小时`);
      }
    }
  } catch (e) {
    warn("数据备份", `检查失败: ${errMsg(e).slice(0, 60)}`);
  }

  // ---------- 9) 安全审计链完整性（安全事件 append-only 哈希链被改动 → 立即报告） ----------
  try {
    const chain = verifySecurityChain();
    if (!chain.ok) {
      warn("安全审计链", `安全事件哈希链校验失败${chain.brokenAt ? `（断点 id=${chain.brokenAt}）` : ""}：${chain.reason || "疑似被改动"}`, false);
    } else {
      okc("安全审计链", `完整性通过（${chain.total} 条事件）`);
    }
  } catch (e) {
    warn("安全审计链", `检查失败: ${errMsg(e).slice(0, 60)}`);
  }

  return {
    ok: issues.length === 0,
    at: now,
    issues,
    checks,
  };
}

/** 读取最近一次自检报告（settings 持久化；无则 null） */
export function getLastSelfCheck(): SelfCheckReport | null {
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key='self_check_report'").get() as { value?: unknown } | undefined;
    return r && r.value ? JSON.parse(String(r.value)) as SelfCheckReport : null;
  } catch { return null; }
}

/** 保存报告（供面板展示 + 通知去重） */
export function saveSelfCheck(report: unknown): void {
  try {
    db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('self_check_report', ?, ?)")
      .run(JSON.stringify(report), Date.now());
  } catch { /* ignore */ }
}
