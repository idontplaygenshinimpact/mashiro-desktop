// 工单「仓库证据与项目拷打」交付二回归：证据整理 → 学习文档
//
// 验收口径（对照工单原文）：
//   ① 用「手机离线评分」链路生成证据：端侧队列/服务端去重/桌面回流/推荐识别 + 对应测试——
//     引用**真实存在于本仓库**（行号动态定位，不写死），且逐条通过主流程核对（verified）；
//   ② 真实故障的修复前后证据：「带来源后缀的卡导致桌面推荐识别失败」——修复（lib/card-source.ts）
//     与回归（tests/practice-phone-review.test.mjs）都可点开；
//   ③ 无法定位到代码或记录的说法 → 待核对（不丢弃、不上假装 verified）；
//   ④ 文档发布：草稿 → 校验 → 发布；校验失败保留上一份可用版本；成功时旧版留档 prev；
//   ⑤ 文档状态区分 completed / partial / failed。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dbDir = setupTempDb("project-evidence", { isolateDataDir: true });
const PE = await import("../lib/project-evidence.ts");

/** Mashiro 仓库根（tests 从仓库根启动——动态定位真实行号用） */
const ROOT = path.resolve(import.meta.dirname, "..");
/** 在真实仓库文件里找包含 needle 的行号（1-based；找不到抛错——锚点漂移要立刻暴露） */
function findLine(repoFile, needle) {
  const text = readFileSync(path.join(ROOT, repoFile), "utf8");
  const idx = text.split("\n").findIndex((l) => l.includes(needle));
  assert.ok(idx >= 0, `锚点漂移：${repoFile} 里找不到「${needle}」——请更新测试锚点`);
  return idx + 1;
}

after(() => { cleanupTempDb(dbDir); });

test("「手机离线评分」链路：结构化结论引用真实仓库位置且全部核对通过", () => {
  const subagentOut = JSON.stringify({
    conclusions: [
      {
        claim: "手机端评分先写进端侧同步库的 changes 流，断网时不丢",
        refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "CREATE TABLE IF NOT EXISTS sync_changes") || 1, endLine: 0 }],
        evidenceType: "source",
        conditions: "仅指断网期间的评分；发布卡是另一条链路",
      },
      {
        claim: "服务端按 operationId 唯一去重：同 operationId 重放只入账一次",
        refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "operation_id TEXT UNIQUE"), endLine: 0 }],
        evidenceType: "source",
      },
      {
        claim: "桌面回流先写证据再推进游标，失败整页回滚",
        refs: [{ path: "lib/card-sync-reflow.ts", startLine: findLine("lib/card-sync-reflow.ts", "游标只前进"), endLine: 0 }],
        evidenceType: "source",
      },
      {
        claim: "带来源后缀的卡曾导致桌面推荐识别失败；修复后按稳定题目 ID 解析",
        refs: [
          { path: "lib/card-source.ts", startLine: findLine("lib/card-source.ts", "export function challengeIdFromSource"), endLine: 0 },
          { path: "tests/practice-phone-review.test.mjs", startLine: findLine("tests/practice-phone-review.test.mjs", "目标题升到首位"), endLine: 0 },
        ],
        evidenceType: "test",
        boundaries: "库内历史行不回填，读时解析",
      },
      {
        claim: "回流后目标题升到首位并显示「手机复习标记为未掌握」",
        refs: [{ path: "tests/practice-phone-review.test.mjs", startLine: findLine("tests/practice-phone-review.test.mjs", "assert.equal(after.challengeId"), endLine: 0 }],
        evidenceType: "test",
      },
    ],
  });

  const parsed = PE.parseConclusions(subagentOut, "离线评分组");
  assert.equal(parsed.length, 5, "5 条结论全部解析");
  assert.equal(parsed[1].evidenceType, "source");

  const merged = PE.mergeConclusions([parsed], ROOT);
  assert.equal(merged.conclusions.length, 5, "无重复结论");
  assert.deepEqual(merged.pending, [], "链路结论全部能定位——无待核对");
  for (const c of merged.conclusions) assert.equal(c.verified, true, `「${c.claim.slice(0, 20)}…」应核对通过：${c.verifyNote}`);

  // 跨模块关联：card-sync.ts 被端侧队列与服务端去重共享
  const viaCardSync = merged.links.some((l) => l.via.endsWith("lib/card-sync.ts"));
  assert.ok(viaCardSync, "端侧队列与服务端去重应经 card-sync.ts 关联");

  // 附录：每条可点开 + 出处 + 待核对段
  const appendix = PE.evidenceAppendix(merged);
  assert.match(appendix, /lib\/card-sync\.ts:L\d+/, "引用带行号可点开");
  assert.match(appendix, /出处：离线评分组/, "出处保留");
  assert.equal(appendix.includes("待核对（"), false, "全部核通过时无待核对段");
});

test("无法定位到代码或记录的说法 → 待核对（不丢弃、不假装通过）", () => {
  const claims = PE.parseConclusions(JSON.stringify({
    conclusions: [
      { claim: "离线评分让复习效率提升 50%", refs: [], evidenceType: "user" },
      { claim: "评分数据存在云数据库", refs: [{ path: "lib/不存在的文件.ts", startLine: 1, endLine: 2 }], evidenceType: "source" },
    ],
  }), "用户口径");
  const merged = PE.mergeConclusions([claims], ROOT);
  assert.equal(merged.pending.length, 2, "无引用 + 引用不存在 → 两条都待核对");
  assert.match(merged.pending[0].reason, /无文件引用/);
  assert.match(merged.pending[1].reason, /不存在/);
  const appendix = PE.evidenceAppendix(merged);
  assert.match(appendix, /### 待核对/, "待核对清单要出现在附录里");
  assert.match(appendix, /效率提升 50%/, "说法本体保留（评审能看到哪句话缺证据）");
  assert.match(appendix, /· ⚠️ 待核对/, "结论行也要带待核对标记");
});

test("文档发布：草稿→校验→发布；失败保留旧版；成功旧版留档", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "doc-pub-"));
  try {
    const docPath = path.join(dir, "项目·Mashiro-学习文档.md");
    writeFileSync(docPath, "# 旧版（可用）\n\n正文……\n", "utf8");

    // 校验失败 → 草稿删除、旧版原样保留、无 prev（旧版没被覆盖过）
    const bad = PE.publishDocDraft(docPath, "# 新草稿（缺章节）\n", () => ({ ok: false, error: "缺【源码要点】章节" }));
    assert.equal(bad.ok, false);
    assert.equal(bad.status, "failed");
    assert.equal(existsSync(`${docPath}.draft.md`), false, "未通过校验的草稿不发布");
    assert.equal(readFileSync(docPath, "utf8").includes("旧版（可用）"), true, "校验失败必须保留上一份可用版本");
    assert.equal(bad.previousPath, "");

    // 校验通过 → 转正 + 旧版留档 prev
    const good = PE.publishDocDraft(docPath, "# 新版（含全部章节）\n\n## 源码要点\n", () => ({ ok: true, status: "completed" }));
    assert.equal(good.ok, true);
    assert.equal(good.status, "completed");
    assert.match(readFileSync(docPath, "utf8"), /新版（含全部章节）/, "新文档已发布");
    assert.equal(existsSync(`${docPath}.draft.md`), false, "草稿已转正（无残留）");
    assert.equal(good.previousPath, `${docPath}.prev.md`, "旧版留档路径");
    assert.match(readFileSync(`${docPath}.prev.md`, "utf8"), /旧版（可用）/, "旧版可打开（回看/回滚）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("文档状态：completed / partial / failed 三态区分", () => {
  const full = `# 文档\n\n${"正文".repeat(400)}`;
  assert.equal(PE.docStatusOf(full, 1.0), "completed");
  assert.equal(PE.docStatusOf(full, 0.8), "partial", "章节出现率 < 95% → partial");
  assert.equal(PE.docStatusOf("# 太短\n", 1.0), "failed", "过短 = 生成失败");
  assert.equal(PE.docStatusOf(`${"x".repeat(600)}（生成失败——超时）`, 1.0), "failed", "失败标记 = failed");
});

test("end-to-end：结构化证据 → 附录 → 与章节拼成完整文档并发布", () => {
  // 用真实仓库的两条结论（一正一"待核对"）走完整链路：解析 → 合并 → 附录 → 草稿发布
  const raw = PE.parseConclusions(JSON.stringify({
    conclusions: [
      { claim: "同步服务对同一 operationId 幂等", refs: [{ path: "lib/card-sync.ts", startLine: findLine("lib/card-sync.ts", "operation_id TEXT UNIQUE"), endLine: 0 }], evidenceType: "source", source: "证据组" },
      { claim: "离线模式省电 30%", refs: [], evidenceType: "user", source: "用户口径" },
    ],
  }), "证据组");
  const merged = PE.mergeConclusions([raw], ROOT);
  const appendix = PE.evidenceAppendix(merged);
  const doc = `# 项目·Mashiro 学习文档\n\n## 项目概览\n（概览正文）\n\n${appendix}\n`;
  const dir = mkdtempSync(path.join(tmpdir(), "doc-e2e-"));
  try {
    mkdirSync(dir, { recursive: true });
    const docPath = path.join(dir, "项目·Mashiro-学习文档.md");
    const r = PE.publishDocDraft(docPath, doc, (c) => ({
      ok: c.includes("## 项目概览") && c.includes("## 证据附录"),
      status: c.includes("待核对") ? "partial" : "completed",
    }));
    assert.equal(r.ok, true);
    assert.equal(r.status, "partial", "有待核对项 → 文档状态 partial（如实区分）");
    const published = readFileSync(docPath, "utf8");
    assert.ok(published.includes("lib/card-sync.ts:L"), "发布后的文档含可点开引用");
    assert.match(published, /同步服务对同一 operationId 幂等/, "结论本体在文档里");
    assert.match(published, /离线模式省电 30%/, "待核对说法也在（评审可见）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
