// eval_summary.csv 共享写入（Phase 评测 W2 §4.2）：Layer A/B/web 三轨统一追加行
// 列：ts,layer,mode,datasetHash,llmModel,composite,solveScore,truthfulness,
//     classifyRate,detectRate,staticRate,traceScore,costTokens,costUsd,p50Ms,p95Ms,pass1,failCount,exitCode
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";

export const SUMMARY_HEADER = "ts,layer,mode,datasetHash,llmModel,composite,solveScore,truthfulness,classifyRate,detectRate,staticRate,traceScore,costTokens,costUsd,p50Ms,p95Ms,pass1,failCount,exitCode";
export const SUMMARY_DIR = path.join(import.meta.dirname, "..", "benchmark", "reports");
export const SUMMARY_FILE = path.join(SUMMARY_DIR, "eval_summary.csv");

/**
 * 追加一行 summary（字段顺序见 header；缺字段补空）
 * 技术债 L12：CSV 转义——字段含逗号/引号/换行时用双引号包裹 + 内部引号翻倍
 * （此前直接 join(",")——LLM 模型名/错误信息含逗号会破坏列对齐）
 * @param {Array<string|number|null|undefined>} fields
 */
/** 追加一行评测摘要（CSV）——fields 是**按表头顺序的单元格数组**（调用方传 string|number 混合） */
export function appendEvalSummary(fields: readonly (string | number)[]): boolean {
  try {
    mkdirSync(SUMMARY_DIR, { recursive: true });
    const esc = (f: unknown): string => {
      const s = f === null || f === undefined ? "" : String(f);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const row = fields.map(esc).join(",");
    writeFileSync(SUMMARY_FILE, (existsSync(SUMMARY_FILE) ? "" : SUMMARY_HEADER + "\n") + row + "\n", { flag: "a" });
    return true;
  } catch (e) {
    console.warn(`[eval-summary] 写入失败: ${(e instanceof Error ? e.message : String(e)).slice(0, 100)}`);
    return false;
  }
}

/**
 * 解析一行 CSV，正确处理引号包裹（含逗号/换行/转义引号）——与 appendEvalSummary 的写入口径对称。
 * M8 修复：原实现直接 l.split(",")，但写入端对含逗号字段做了引号转义 →
 * 含逗号的模型名/错误信息会被拆错列，导致 bench:gate 读错 pass1/failCount。
 */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } // 转义引号 ""
        else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur); cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** 读全部行（bench-compare 用）；返回对象数组或 [] */
export function readEvalSummary() {
  try {
    if (!existsSync(SUMMARY_FILE)) return [];
    const lines = readFileSync(SUMMARY_FILE, "utf8").split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return [];
    const keys = parseCsvLine(lines[0]);
    return lines.slice(1).map((l) => {
      const vals = parseCsvLine(l);
      const o: Record<string, string> = {}; // .ts 里 JSDoc @type 断言不生效——必须用 TS 语法
      keys.forEach((k, i) => { o[k] = vals[i] ?? ""; });
      return o;
    });
  } catch { return []; }
}