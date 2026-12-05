// 学习文档的结构化证据层（工单「仓库证据与项目拷打」交付二）。
//
// 解决的问题（对照工单原文）：
//   ① 子代理只回自由文本——"结论"没有可点开的文件/行范围，评审没法核对；
//      → 本模块要求子代理回 JSON（结论 + 文件 + 行范围 + 证据类型 + 适用条件 + 已知边界 + 出处），
//        并逐条**校验引用是否真的存在**（读文件、行范围在界内、内容非空）。
//   ② 重复结论散落各组、跨模块调用没人关联；→ mergeConclusions 去重 + 按共享文件关联。
//   ③ "性能提升 N%"这类无法定位到代码或记录的说法混进文档；→ 无引用/引用不存在的结论标**待核对**，
//      绝不静默丢弃（评审能看到"哪句话缺证据"）。
//   ④ 重新生成覆盖旧文档，失败后旧的也没了；→ publishDocDraft：先写草稿 → 校验 → 发布；
//      校验失败保留上一份可用版本，成功时旧版留档 prev。
import { readFileSync, existsSync, renameSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extractJson } from "./llm.mjs";

// ============================================================
// 类型
// ============================================================

/** 文件 + 行范围引用（可点开的证据位置） */
export interface EvidenceRef { path: string; startLine: number; endLine: number }

/** 证据类型：源码 / 测试 / 实测记录（验收记录、截图、基准） / 用户补充背景 */
export type EvidenceKind = "source" | "test" | "acceptance" | "user";

/**
 * 一条结构化结论（子代理按模块提取的最小单元）。
 * verified 由主流程根据 refs 实际校验得出，子代理说了不算。
 */
export interface EvidenceConclusion {
  /** 结论（一句话，如"评分先写进端侧 SQLite 队列，联网后才上传"） */
  claim: string;
  /** 文件 + 行范围（空 = 无法定位 → 待核对） */
  refs: EvidenceRef[];
  evidenceType: EvidenceKind;
  /** 适用条件（如"仅指断网期间的评分；发布卡走另一条链路"） */
  conditions?: string;
  /** 已知边界（如"游标回滚的边界见卡片同步工单"） */
  boundaries?: string;
  /** 出处（哪个模块的子代理 / 用户补充——"各自保留出处"） */
  source: string;
  /** 引用校验结果（主流程写入；未校验 = undefined） */
  verified?: boolean;
  verifyNote?: string;
}

export interface MergedEvidence {
  /** 去重合并后的结论（按 claim 归一 + 引用重叠；重复条目的出处并入 sources） */
  conclusions: EvidenceConclusion[];
  /** 跨模块关联：共享文件的结论对（"端侧队列"与"服务端去重"经由 card-sync.ts 关联） */
  links: Array<{ a: number; b: number; via: string }>;
  /** 待核对清单（无引用 / 引用不存在的结论——不丢弃，评审要看） */
  pending: Array<{ index: number; claim: string; reason: string }>;
}

// ============================================================
// 子代理输出解析（宽容：非法 JSON / 缺字段 → 尽量保留结论本身，不整批丢）
// ============================================================

function asRef(raw: unknown): EvidenceRef | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const p = String(r.path ?? r.file ?? "").trim();
  if (!p) return null;
  const s = Math.max(1, Math.floor(Number(r.startLine ?? r.start ?? 0) || 0));
  const e = Math.max(s, Math.floor(Number(r.endLine ?? r.end ?? s) || 0));
  return { path: p.replace(/\\/g, "/"), startLine: s, endLine: e };
}

/** 解析子代理的结构化输出（约定 JSON：{conclusions:[{claim,refs:[{path,startLine,endLine}],evidenceType,conditions,boundaries}]}） */
export function parseConclusions(text: unknown, source: string): EvidenceConclusion[] {
  if (!text) return [];
  const data = extractJson(String(text)) as { conclusions?: unknown } | Array<unknown> | null;
  const arr = Array.isArray(data) ? data : Array.isArray(data?.conclusions) ? data.conclusions : [];
  const out: EvidenceConclusion[] = [];
  for (const raw of arr.slice(0, 60)) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const claim = String(r.claim ?? r.conclusion ?? "").trim();
    if (!claim) continue;
    const refs = Array.isArray(r.refs) ? r.refs.map(asRef).filter(Boolean) as EvidenceRef[] : [];
    const kindRaw = String(r.evidenceType ?? r.type ?? "source");
    const kind: EvidenceKind = ["source", "test", "acceptance", "user"].includes(kindRaw) ? kindRaw as EvidenceKind : "source";
    out.push({
      claim: claim.slice(0, 300),
      refs,
      evidenceType: kind,
      conditions: r.conditions ? String(r.conditions).slice(0, 300) : undefined,
      boundaries: r.boundaries ? String(r.boundaries).slice(0, 300) : undefined,
      source,
    });
  }
  return out;
}

// ============================================================
// 引用校验（verified 的唯一权威：主流程读文件核对，子代理说了不算）
// ============================================================

/** 校验一条结论的引用：文件存在 + 行范围在界内 + 该范围内容非空 → verified */
export function verifyConclusion(c: EvidenceConclusion, rootDir: string): EvidenceConclusion {
  if (!c.refs.length) return { ...c, verified: false, verifyNote: "无文件引用——无法定位到代码或记录（待核对）" };
  const notes: string[] = [];
  for (const ref of c.refs) {
    const abs = path.resolve(rootDir, ref.path);
    if (!existsSync(abs)) { notes.push(`${ref.path} 不存在`); continue; }
    const text = readFileSync(abs, "utf8");
    const lines = text.split("\n");
    if (ref.startLine < 1 || ref.endLine > lines.length) {
      notes.push(`${ref.path} 行范围越界（L${ref.startLine}-L${ref.endLine}，全文件 ${lines.length} 行）`);
      continue;
    }
    const slice = lines.slice(ref.startLine - 1, ref.endLine).join("\n").trim();
    if (!slice) notes.push(`${ref.path} L${ref.startLine}-L${ref.endLine} 为空`);
  }
  const ok = notes.length === 0;
  return { ...c, verified: ok, verifyNote: ok ? "引用核对通过（文件存在、行范围在界内且非空）" : notes.join("；").slice(0, 300) };
}

// ============================================================
// 合并（去重 + 跨模块关联）
// ============================================================

function claimKey(claim: string): string {
  return claim.toLowerCase().replace(/[\s，,。；;：:（）()【】"'`]+/g, "").slice(0, 120);
}
function refOverlap(a: EvidenceConclusion, b: EvidenceConclusion): string | null {
  for (const ra of a.refs) for (const rb of b.refs) {
    if (ra.path === rb.path) return ra.path;
  }
  return null;
}

/**
 * 合并多组结论：
 * - 相同 claim（归一化后）→ 合并为一条，refs 并集、出处并列表述；
 * - 不同结论共享文件 → 关联（links.via = 共享路径），评审可沿文件看跨模块调用链；
 * - verified=false 的结论进 pending（不丢弃）。
 */
export function mergeConclusions(groups: readonly EvidenceConclusion[][], rootDir: string): MergedEvidence {
  const verified: EvidenceConclusion[] = groups.flat().map((c) => verifyConclusion(c, rootDir));
  const conclusions: EvidenceConclusion[] = [];
  const byKey = new Map<string, number>();
  const links: MergedEvidence["links"] = [];
  const pending: MergedEvidence["pending"] = [];
  for (const c of verified) {
    if (c.verified === false) {
      pending.push({ index: conclusions.length, claim: c.claim, reason: c.verifyNote || "无法定位证据" });
    }
    const key = claimKey(c.claim);
    const existingIdx = byKey.get(key);
    if (existingIdx !== undefined) {
      // 重复结论：refs 并集 + 出处追加（不静默丢——两个组都看到同一件事是佐证）
      const dst = conclusions[existingIdx];
      const seen = new Set(dst.refs.map((r) => `${r.path}:${r.startLine}`));
      for (const r of c.refs) if (!seen.has(`${r.path}:${r.startLine}`)) dst.refs.push(r);
      if (!dst.source.includes(c.source)) dst.source = `${dst.source} + ${c.source}`;
      continue;
    }
    byKey.set(key, conclusions.length);
    conclusions.push(c);
  }
  // 跨模块关联（只对已收录结论）
  for (let i = 0; i < conclusions.length; i += 1) {
    for (let j = i + 1; j < conclusions.length; j += 1) {
      const via = refOverlap(conclusions[i], conclusions[j]);
      if (via) links.push({ a: i, b: j, via });
    }
  }
  return { conclusions, links: links.slice(0, 100), pending };
}

// ============================================================
// 文档附录（每条结论可点开 + 待核对清单）
// ============================================================

/** 证据附录 Markdown：每条结论带 `path:L行-L行` 引用、证据类型、出处；末尾待核对清单 */
export function evidenceAppendix(m: MergedEvidence): string {
  const lines: string[] = ["## 证据附录（每条结论可点开核对）", ""];
  for (let i = 0; i < m.conclusions.length; i += 1) {
    const c = m.conclusions[i];
    const refs = c.refs.map((r) => `\`${r.path}:L${r.startLine}-L${r.endLine}\``).join("、");
    lines.push(`${i + 1}. **${c.claim}**〔${c.evidenceType}${c.verified === false ? " · ⚠️ 待核对" : ""}〕`);
    if (refs) lines.push(`   - 证据：${refs}`);
    if (c.conditions) lines.push(`   - 适用条件：${c.conditions}`);
    if (c.boundaries) lines.push(`   - 已知边界：${c.boundaries}`);
    lines.push(`   - 出处：${c.source}`);
  }
  for (const l of m.links.slice(0, 20)) {
    lines.push(`- 关联：结论 ${l.a + 1} ↔ 结论 ${l.b + 1}（共享 \`${l.via}\`）`);
  }
  if (m.pending.length) {
    lines.push("", "### 待核对（无法定位到代码或记录的说法——不删除，等人工确认）");
    for (const p of m.pending) lines.push(`- 「${p.claim}」：${p.reason}`);
  }
  return lines.join("\n");
}

// ============================================================
// 草稿 → 校验 → 发布（重新生成不毁旧文档）
// ============================================================

export interface PublishResult {
  ok: boolean;
  status: "completed" | "partial" | "failed";
  docPath: string;
  /** 发布时旧版留档路径（无旧版 = ""） */
  previousPath: string;
  error?: string;
}

/**
 * 文档发布：draft 写到 <doc>.draft.md → validate(draft 内容) → 过：旧文档留档 <doc>.prev.md、
 * 草稿转正；不过：删草稿、旧文档原样保留、返回 failed + 校验错误。
 * validate 由调用方注入（生产 = 章节出现率 + 证据附录存在；测试注入任意断言）。
 */
export function publishDocDraft(docPath: string, draft: string, validate: (content: string) => { ok: boolean; status?: "completed" | "partial"; error?: string }): PublishResult {
  const draftPath = `${docPath}.draft.md`;
  const prevPath = `${docPath}.prev.md`;
  try {
    const dir = path.dirname(docPath);
    if (!existsSync(dir)) return { ok: false, status: "failed", docPath, previousPath: "", error: `文档目录不存在：${dir}` };
    const v = validate(draft);
    if (!v.ok) {
      rmSync(draftPath, { force: true }); // 草稿不发布（删掉，不留半成品）
      return { ok: false, status: "failed", docPath, previousPath: "", error: v.error || "文档校验未通过——保留上一份可用版本" };
    }
    const hadPrevious = existsSync(docPath);
    if (hadPrevious) copyFileSync(docPath, prevPath); // 旧版留档（回看/回滚）
    writeFileSync(draftPath, draft, "utf8");
    renameSync(draftPath, docPath); // 原子转正
    return { ok: true, status: v.status || "completed", docPath, previousPath: hadPrevious ? prevPath : "" };
  } catch (e) {
    rmSync(draftPath, { force: true });
    return { ok: false, status: "failed", docPath, previousPath: "", error: `文档发布失败：${String(e instanceof Error ? e.message : e).slice(0, 150)}` };
  }
}

/** 文档状态判定（验收口径：区分已完成 / 部分完成 / 生成失败） */
export function docStatusOf(content: string, coverageRatio: number): "completed" | "partial" | "failed" {
  if (!content || content.length < 500 || /（生成失败/.test(content)) return "failed";
  return coverageRatio >= 0.95 ? "completed" : "partial";
}

// ============================================================
// 证据附录反解析（学习文档 → 结构化结论——深挖训练从文档选题用）
// ============================================================

/**
 * 从学习文档的「## 证据附录」段落还原 EvidenceConclusion[]。
 * 附录由 evidenceAppendix 生成（格式稳定）；解析不到该段落 → 空数组（调用方走"无索引"路径，
 * 不会伪造证据）。⚠️ 待核对条目照常解析（verified 不由这里判——mergeConclusions 会重新核对）。
 */
export function parseEvidenceAppendix(docContent: string): EvidenceConclusion[] {
  const text = String(docContent || "");
  const start = text.indexOf("## 证据附录");
  if (start < 0) return [];
  const rest = text.slice(start);
  const end = rest.indexOf("\n## ", 5); // 下一个二级章节（附录通常是最后一章）
  const section = end > 0 ? rest.slice(0, end) : rest;
  const out: EvidenceConclusion[] = [];
  let cur: EvidenceConclusion | null = null;
  for (const lineRaw of section.split("\n")) {
    const line = lineRaw.replace(/\s+$/, "");
    const item = line.match(/^\d+\.\s+\*\*(.+?)\*\*〔([^〕]*)〕\s*$/);
    if (item) {
      if (cur) out.push(cur);
      const meta = item[2] || "";
      const kind = (["source", "test", "acceptance", "user"].find((k) => meta.includes(k)) || "source") as EvidenceKind;
      cur = { claim: item[1].trim(), refs: [], evidenceType: kind, source: "" };
      continue;
    }
    if (!cur) continue;
    const ref = line.match(/^\s*-\s*证据：(.+)$/);
    if (ref) {
      for (const m of ref[1].matchAll(/`([^`]+):L(\d+)-L(\d+)`/g)) {
        cur.refs.push({ path: m[1], startLine: Number(m[2]), endLine: Number(m[3]) });
      }
      continue;
    }
    const cond = line.match(/^\s*-\s*适用条件：(.+)$/);
    if (cond) { cur.conditions = cond[1].trim(); continue; }
    const bound = line.match(/^\s*-\s*已知边界：(.+)$/);
    if (bound) { cur.boundaries = bound[1].trim(); continue; }
    const src = line.match(/^\s*-\s*出处：(.+)$/);
    if (src) { cur.source = src[1].trim(); }
  }
  if (cur) out.push(cur);
  return out.filter((c) => c.claim);
}
