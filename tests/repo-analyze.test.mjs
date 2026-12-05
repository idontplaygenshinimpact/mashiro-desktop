// 工单「仓库证据与项目拷打」交付一回归：读取截断与版本问题
//
// 锁的行为（对应验收口径）：
//   ① **组尾证据确实进入模型上下文**：超长单文件按行范围切块后，头部/中部/尾部的独立证据
//     都出现在送入模型的素材里（旧实现 slice 头部 + 默认 6000 截断会丢尾部）；
//   ② maxContext 与组内容同源（subagentOptsFor）——不再有"预算一块、上限另一块"两套数字；
//   ③ 子任务失败保留已完成结果，失败片段可单独补跑（不重复分析已完成组）；
//   ④ 修改选中模块源码后旧结果标过期（指纹变化）；换选同名仓库时各加载各自的结果；
//   ⑤ 展示分析过 / 部分分析 / 待补读 的文件清单（三态可区分）。
// 全程临时库 + 假 runner（不调 LLM、零联网）。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setupTempDb, cleanupTempDb } from "./helpers.mjs";

const dbDir = setupTempDb("repo-analyze", { isolateDataDir: true });
const RA = await import("../lib/repo-analyze.ts");

/** 造一个临时仓库：一个超长文件（约 1200 行、约 50KB——超组预算但低于 fileCap，首/中/尾放独立证据）+ 若干小文件 */
function makeRepo(tag) {
  const dir = mkdtempSync(path.join(tmpdir(), `repo-${tag}-`));
  const libDir = path.join(dir, "lib");
  mkdirSync(libDir, { recursive: true });
  const lines = [];
  lines.push("// HEAD-EVIDENCE-<" + tag + ">：评分先写进端侧队列");
  for (let i = 0; i < 550; i += 1) lines.push(`export const filler_${i} = ${i}; // 填充行`);
  lines.push("// MID-EVIDENCE-<" + tag + ">：断网重试去重靠 operation_id 唯一");
  for (let i = 550; i < 1100; i += 1) lines.push(`export const more_${i} = ${i};`);
  lines.push("// TAIL-EVIDENCE-<" + tag + ">：回流游标只前进不回退");
  lines.push(""); // 与真实文件一致：末行有换行
  writeFileSync(path.join(libDir, "big-module.ts"), lines.join("\n"), "utf8");
  writeFileSync(path.join(libDir, "small-a.ts"), `// 小文件 A（${tag}）\nexport const a = 1;\n`, "utf8");
  writeFileSync(path.join(libDir, "small-b.ts"), `// 小文件 B\nexport const b = 2;\n`, "utf8");
  return dir;
}

/** 收集假 runner 收到的全部素材（= 模型实际收到的上下文并集） */
function recordingRunner(log) {
  return async (group, index) => {
    log.push({ index, content: group.content, bytes: group.bytes });
    return { ok: true, result: `分析结果 #${index}（${group.bytes} 字符）` };
  };
}

after(() => { cleanupTempDb(dbDir); });

test("组尾证据进入模型上下文：首/中/尾三个独立证据都被送入", async () => {
  const dir = makeRepo("tail");
  try {
    const log = [];
    const analysis = await RA.runRepoAnalysis(dir, { runner: recordingRunner(log) });
    assert.equal(analysis.ok, true, JSON.stringify(analysis.error || ""));
    const received = log.map((x) => x.content).join("\n\n");
    assert.match(received, /HEAD-EVIDENCE-<tail>/, "头部证据必须进上下文");
    assert.match(received, /MID-EVIDENCE-<tail>/, "中部证据必须进上下文");
    assert.match(received, /TAIL-EVIDENCE-<tail>/, "组尾证据必须进上下文（旧 slice 头部 + 默认 6000 会丢）");
    // 尾部证据带行范围（用户/评审能看到"证据在文件哪里"）
    assert.match(received, /big-module\.ts \(L\d+-L\d+/, "片段要带行范围");
    // 每组都不超预算
    for (const x of log) assert.ok(x.bytes <= RA.REPO_GROUP_BUDGET, `组 ${x.index} 超预算：${x.bytes}`);
    // 全部文件 analyzed
    assert.equal(analysis.files.filter((f) => f.status === "analyzed").length, analysis.files.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("subagentOptsFor：maxContext 跟随内容长度（默认 6000 截断的结构性杜绝）", () => {
  const long = "x".repeat(30000);
  const opts = RA.subagentOptsFor(long);
  assert.ok(opts.maxContext >= 30000, `maxContext 必须 ≥ 内容长度，实得 ${opts.maxContext}`);
  assert.equal(RA.subagentOptsFor("短内容").maxContext, RA.REPO_GROUP_BUDGET, "短内容也至少给组预算（避免误截）");
});

test("超长单文件：行片段连续覆盖全文件（无行空洞），多文件正确分组", async () => {
  const dir = makeRepo("chunks");
  try {
    const frags = RA.chunkRepoFile(path.join(dir, "lib", "big-module.ts"), "lib/big-module.ts");
    assert.ok(frags.length >= 2, `超长文件应切成多片段，实得 ${frags.length}`);
    // 行连续：上一片段 endLine + 1 = 下一片段 startLine
    for (let i = 1; i < frags.length; i += 1) {
      assert.equal(frags[i].startLine, frags[i - 1].endLine + 1, `片段 ${i} 行范围出现空洞`);
    }
    const fileLines = readFileSync(path.join(dir, "lib", "big-module.ts"), "utf8").split("\n").length;
    assert.equal(frags.at(-1).endLine, fileLines, `最后一片段要覆盖到文件末行（含末尾空行，组尾证据不丢），实得 ${frags.at(-1).endLine} vs ${fileLines}`);
    // 多文件分组：三个文件的片段都进组（不丢文件）
    const allFrags = [
      ...RA.collectRepoFiles(dir, {}).flatMap((rel) => RA.chunkRepoFile(path.join(dir, rel), rel)),
    ];
    const groups = RA.planRepoGroups(allFrags);
    const covered = new Set(groups.flatMap((g) => g.fragments.map((f) => f.path)));
    assert.ok(covered.has("lib/big-module.ts") && covered.has("lib/small-a.ts") && covered.has("lib/small-b.ts"), "分组要覆盖全部文件的片段");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("子任务失败：保留已完成组，失败组可单独补跑且不重复分析", async () => {
  const dir = makeRepo("fail");
  try {
    let calls = 0;
    const flaky = async (group, index) => {
      calls += 1;
      if (index === 1) return { ok: false, error: "模拟：这一组子任务失败" };
      return { ok: true, result: `组 ${index} 完成` };
    };
    const first = await RA.runRepoAnalysis(dir, { runner: flaky });
    assert.equal(first.ok, true, "只有部分组失败时整体仍算成功（保留已完成）");
    assert.deepEqual(first.failedGroups, [1], "失败组下标要如实列出");
    assert.notEqual(first.results[0], "", "已完成组的结果保留");
    assert.equal(first.results[1], "", "失败组无结果");
    // 三态清单：analyzed / partial / pending 可区分
    // （本仓库形状：大文件跨两组 → partial；小组件文件跟失败组同组 → pending；无"全 analyzed"文件也合法）
    const cov = RA.analysisCoverage(first);
    assert.ok(cov.partial.length >= 1, `应有部分分析的文件，实得 ${JSON.stringify(cov)}`);
    assert.ok(cov.analyzed.length + cov.pending.length >= 1, "分析过/待补读的文件至少有一类");

    // 补跑：只跑失败组，已完成组不重复分析
    let retryCalls = 0;
    const fixed = async (group, index) => { retryCalls += 1; return { ok: true, result: `补跑组 ${index} 完成` }; };
    const second = await RA.rerunFailedGroups(first, { runner: fixed });
    assert.equal(second.ok, true);
    assert.deepEqual(second.failedGroups, [], "补跑后无失败组");
    assert.equal(retryCalls, 1, `补跑只应执行失败的那一组，实得 ${retryCalls} 次`);
    assert.notEqual(second.results[0], "", "已完成组结果未被覆盖");
    assert.match(second.results[1], /补跑组 1/, "失败组结果已补上");
    assert.ok(calls >= 2, "首轮确实跑过多个组");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("版本缓存：修改源码后旧结果标过期；同名不同仓库各存各的", async () => {
  const dirA = makeRepo("vA");
  const dirB = makeRepo("vB"); // 与 dirA 同名（临时目录 basename 不同——用同名子目录模拟同名仓库）
  try {
    // 造两个"同名"仓库：<tmp>/same-name/{a,b}——basename 相同，路径不同
    const root = mkdtempSync(path.join(tmpdir(), "repos-same-name-"));
    const repoA = path.join(root, "same-name", "a");
    const repoB = path.join(root, "same-name", "b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(path.join(repoA, "m.ts"), "export const which = 'A';\n", "utf8");
    writeFileSync(path.join(repoB, "m.ts"), "export const which = 'B';\n", "utf8");

    const fpA = RA.repoFingerprint(repoA);
    assert.equal(RA.isRepoAnalysisStale(null, repoA), true, "无缓存 = 过期（需分析）");

    // 分析 + 存缓存（scope 不同 → 键不同；同名不同仓库 → 键也不同）
    const runner = async () => ({ ok: true, result: "ok" });
    const a1 = await RA.runRepoAnalysis(repoA, { runner });
    const keyA = RA.repoAnalysisCacheKey(repoA, a1.fingerprint, "全部源码");
    const keyB = RA.repoAnalysisCacheKey(repoB, RA.repoFingerprint(repoB), "全部源码");
    assert.notEqual(keyA, keyB, "同名仓库必须各有各的缓存键");
    RA.saveRepoAnalysisCache(keyA, { ...a1, cachedAt: Date.now(), scope: "全部源码" });

    const hit = RA.loadRepoAnalysisCache(keyA);
    assert.ok(hit && hit.results.length === a1.results.length, "同名仓库 A 命中自己的缓存");
    assert.equal(RA.isRepoAnalysisStale(hit, repoA), false, "刚分析完不算过期");

    // 修改 A 的源码 → 指纹变 → 旧结果标过期；B 不受影响
    appendFileSync(path.join(repoA, "m.ts"), "\nexport const added = true; // 新改动\n", "utf8");
    assert.equal(RA.isRepoAnalysisStale(hit, repoA), true, "修改源码后旧分析必须标过期");
    const hitB = RA.loadRepoAnalysisCache(keyB);
    assert.equal(hitB, null, "B 从未分析过，不能命中 A 的缓存");

    void dirA; void dirB; void fpA; // 上面的 mkdtempRepo 仅用于同超长文件场景复用，本用例核心在同名仓库
    rmSync(root, { recursive: true, force: true });
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
