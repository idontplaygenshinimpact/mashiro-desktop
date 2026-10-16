// 就绪度闭环 · 分母口径与落库健壮性（针对独立验收 D4 / D5 的补强用例）
//
// 背景：docs/验收报告-就绪度闭环.md 的 D4/D5 是本迭代最不能接受的两类缺陷——
//   D4：`RequiredPointSchema.point.max(40)` 让超长考点被 zod **静默丢弃** → 它从 jdCoverage 分母消失
//       → 整块变"无数据"被剔除 → **分数反而升高**。"丢数据让分数变高"必须绝迹。
//   D5：两条归一化同键的考点 → gapIdFor 只由 roleId+point 决定 → 两行 id 相同 → PRIMARY KEY 冲突
//       → 整岗位缺口**永不落库**（persisted=false、readiness_gaps 0 行）→ 定稿"A2 物化缓存表"形同虚设，
//       且每次请求全量重算、无任何告警。
//
// 本文件锁的是**修复后的目标行为**（不是现状）：
//   ① 超长考点不得静默消失：要么原样/截断后仍留在 required_points 且计入 jdCoverage 分母，
//      要么在显式字段里被披露 —— 两者都不成立即判红；且**不得因为丢弃而抬高总分**；
//   ② 分母口径：只数 need=1；need=0 与被丢弃/去重掉的考点都不得进入分母；
//   ③ 同键考点：确定性去重 + upsert 幂等 + persisted=true + 落库行数与返回条数一致 + 二次调用结果一致；
//   ④ 四档分值 exact：mastered=1 / learning=0.5 / weak=0.25 / unknown=0（值错一位则整条公式全错）。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-coverage", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");
const R = await import("../lib/readiness.ts");

const now = Date.now();
/** 明确超过 40 字的考点（旧 D4 的触发条件：曾被 zod max(40) 静默丢弃） */
const LONG_POINT = "超长考点" + "很长".repeat(25); // 54 字：>40 但 < 新上限 80
/** 超过新上限（POINT_MAX_LEN=80）的考点：应被**截断**而不是丢弃，且截断必须可见 */
const OVER_MAX_POINT = "超长考点" + "很长".repeat(45); // 94 字

/** 纯函数测试用的最小索引：三块里只有 jd 块可用（无面试、无薄弱点、cleared=0） */
const EMPTY_IDX = { interviews: [], weakPoints: [] };
function gap(state, need = 1, point = `p_${state}`) {
  return { id: `rg_x_${point}`, roleId: "r1", point, display: point, source: "jd", need, state, evidence: "e", priority: 0, dictMiss: false, updatedAt: now };
}
function makeRole(points = []) {
  const r = R.createTargetRole({ company: "某公司", title: "前端", jdText: "JD 正文" });
  assert.equal(r.ok, true);
  if (points.length) R.saveRolePoints(r.role.id, points);
  return r.role.id;
}
/** readiness_gaps 里该岗位的真实行数（直接查库，不信返回值自述） */
function storedRows(roleId) {
  if (!R.hasTable("readiness_gaps")) return -1;
  return db.prepare("SELECT COUNT(*) n FROM readiness_gaps WHERE role_id=?").get(roleId).n;
}
/**
 * 收集实现可能用来"披露被丢弃考点"的各个位置（D4 若选"丢弃但可见"分支时用）。
 * 当前实现走的是**截断保留**路径（dropped 恒 0），故此辅助函数暂未被调用；
 * 前缀 `_` 是仓库 eslint 对"有意保留的未用变量"的约定（no-unused-vars 允许 /^_/）。
 */
function _disclosedDrops(roleId) {
  const found = [];
  try {
    const role = R.getTargetRole(roleId);
    const rp = role?.requiredPoints || [];
    for (const p of rp) found.push(`required_points:${p.point}`);
  } catch { /* ignore */ }
  try {
    const idx = R.loadEvidenceIndex();
    for (const w of idx.warnings || []) found.push(`warnings:${w}`);
  } catch { /* ignore */ }
  return found;
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM challenges"); // clearAllTables 不含 challenges（实测）
  for (const t of ["target_roles", "readiness_gaps"]) {
    try { db.exec(`DELETE FROM ${t}`); } catch { /* ignore */ }
  }
  resetMemoryState(memory);
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 一、D4：超长考点不得静默消失（核心不变量：写进去 ≠ 没写）
// ============================================================

test("D4 超长考点：不得出现『写了考点』与『根本没写』结果完全一样（静默丢弃即红）", () => {
  const roleLong = makeRole([{ point: LONG_POINT, weight: 0.9, source: "jd" }]);
  const roleEmpty = makeRole([]);
  const gapsLong = R.rebuildGaps(roleLong).gaps;
  const gapsEmpty = R.rebuildGaps(roleEmpty).gaps;

  // 这条断言与"实现选哪种修法"无关：只要超长考点被静默丢掉，两者就完全等价 → 红
  assert.ok(
    gapsLong.length > gapsEmpty.length,
    `超长考点被静默丢弃：写了 ${LONG_POINT.length} 字考点的岗位与"空岗位"缺口集合完全一样` +
      `（long=${gapsLong.length} empty=${gapsEmpty.length}）——丢数据必须可见，不得无声无息`
  );
});

test("D4 超长考点：必须仍留在 required_points（原样或截断后仍在），并被角色读回", () => {
  const roleId = makeRole([{ point: LONG_POINT, weight: 0.9, source: "jd" }]);
  const back = R.getTargetRole(roleId).requiredPoints;
  assert.ok(
    back.length >= 1,
    `超长考点被 zod 静默丢弃：saveRolePoints 写入 1 条，getTargetRole 读回 ${back.length} 条（D4）`
  );
  assert.ok(back[0].point.length >= 2, `读回的考点名不得为空：${JSON.stringify(back[0])}`);
  // 若实现选择"截断"，必须留下可辨认前缀，而不是截成空串/单字
  assert.ok(LONG_POINT.startsWith(back[0].point.slice(0, 4)), `截断后必须保留原始前缀，实得：${back[0].point}`);
});

test("D4 丢数据不得抬高分数：超长考点必须计入 jdCoverage 分母，score 不得反而升到 100", () => {
  // 造一个"另一块有分"的场景，才能看出丢弃抬高了多少：
  // cleared=1 且无未清薄弱点 → weakCleared=1（唯一可用块 → score=100）
  db.prepare("INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('weak_cleared_count','1',?)").run(now);
  const roleId = makeRole([{ point: LONG_POINT, weight: 0.9, source: "jd" }]);
  const { gaps } = R.rebuildGaps(roleId);
  const r = R.computeReadiness(gaps, EMPTY_IDX);

  assert.equal(r.parts.jdCoverage.available, true, "超长考点被丢弃会让 jdCoverage 整块变成『无数据』——这正是分数被抬高 100 的路径");
  assert.equal(r.parts.jdCoverage.denominator, 1, "超长考点必须计入 jdCoverage 分母");
  assert.equal(r.parts.jdCoverage.value, 0, "未知状态 → 0 分（而不是『无数据』）");
  // jd(3, 0) + weakCleared(1, 1) → 100×1/4 = 25；丢弃后 jd 块被剔除 → 100
  assert.equal(r.score, 25, `不得因为丢掉考点把分数抬到 100（实得 ${r.score}）`);
});

// ============================================================
// 二、jdCoverage 分母口径
// ============================================================

test("分母口径：need=0 的考点不进 jdCoverage 分母，也不得靠它拉低掌握度", () => {
  const both = R.computeReadiness([gap("mastered", 1), gap("unknown", 0)], EMPTY_IDX);
  assert.equal(both.parts.jdCoverage.denominator, 1, "分母只数 need=1");
  assert.equal(both.parts.jdCoverage.value, 1, "要求考点全掌握 → 1（非要求考点不得稀释）");

  const onlyOptional = R.computeReadiness([gap("unknown", 0), gap("weak", 0)], EMPTY_IDX);
  assert.equal(onlyOptional.parts.jdCoverage.value, null, "一个要求考点都没有 → null（不是 0）");
  assert.equal(onlyOptional.parts.jdCoverage.available, false);
  assert.equal(onlyOptional.parts.jdCoverage.denominator, null, "无要求考点 → 分母为 null，不得写 0");
});

test("分母口径：把同一个考点从 need=0 改成 need=1，分母必须跟着变（防分母写死/漏过滤）", () => {
  const asOptional = R.computeReadiness([gap("mastered", 1), gap("mastered", 0)], EMPTY_IDX);
  const asRequired = R.computeReadiness([gap("mastered", 1), gap("mastered", 1)], EMPTY_IDX);
  assert.equal(asOptional.parts.jdCoverage.denominator, 1);
  assert.equal(asRequired.parts.jdCoverage.denominator, 2, "两个都是要求考点时分母必须是 2");
  assert.equal(asRequired.parts.jdCoverage.value, 1);
});

test("分母口径：被丢弃/去重的考点不得改变分母（要么计入，要么显式可见，不得静默影响）", () => {
  // 同键两条：去重后只应有一条进入分母
  const gaps = [gap("unknown", 1, "防抖节流")];
  const r = R.computeReadiness(gaps, EMPTY_IDX);
  assert.equal(r.parts.jdCoverage.denominator, 1, "去重后每个原子词只算一次");
  assert.equal(r.parts.jdCoverage.numerator, 0);
});

// ============================================================
// 三、D5：归一化同键考点的去重幂等 + 物化缓存真的落库
// ============================================================

test("D5 同键考点：persisted=true、真的落库、行数与返回条数一致（缓存不得形同虚设）", () => {
  const roleId = makeRole([
    { point: "防抖与节流", weight: 0.9, source: "jd" },
    { point: "防抖节流", weight: 0.9, source: "jd" },
  ]);
  const r = R.rebuildGaps(roleId);
  assert.equal(r.ok, true);
  assert.equal(r.persisted, true, "物化缓存必须写进库（D5：当前因主键冲突恒为 false）");
  assert.ok(r.gaps.length >= 1, "归一化同键的两条应合并，而不是两条都不落库");

  const rows = storedRows(roleId);
  assert.ok(rows > 0, `readiness_gaps 必须真的有行（实得 ${rows} 行）——0 行意味着每次请求全量重算`);
  assert.equal(rows, r.gaps.length, "落库行数必须与返回条数一致（不多不少）");

  const points = r.gaps.map((g) => g.point);
  assert.equal(new Set(points).size, points.length, `同一响应里不得出现重复 point：${JSON.stringify(points)}`);
});

test("D5 同键考点：重复调用是幂等的（行数不增长、返回稳定），且第二次走缓存不重算", () => {
  const roleId = makeRole([
    { point: "防抖与节流", weight: 0.9, source: "jd" },
    { point: "防抖节流", weight: 0.9, source: "jd" },
  ]);
  const first = R.rebuildGaps(roleId);
  const rowsAfterFirst = storedRows(roleId);

  const second = R.rebuildGaps(roleId);
  assert.deepEqual(
    second.gaps.map((g) => g.point).sort(),
    first.gaps.map((g) => g.point).sort(),
    "重复重建必须得到同一组考点（确定性）"
  );
  assert.deepEqual(
    second.gaps.map((g) => g.display).sort(),
    first.gaps.map((g) => g.display).sort(),
    "display 也必须稳定（去重保留哪一条要有确定规则，不得每次不同）"
  );
  assert.equal(storedRows(roleId), rowsAfterFirst, "重复调用不得产生重复行（幂等）");

  // 缓存保鲜：重建已刷新指纹 → ensureGaps 必须命中缓存
  const g = R.ensureGaps(roleId);
  assert.equal(g.ok, true);
  assert.equal(g.rebuilt, false, "指纹已刷新，第二次请求必须命中物化缓存（否则 A2 的缓存白建）");
  assert.equal(g.gaps.length, rowsAfterFirst, "读回条数与落库行数一致");
});

test("D5 同键考点：读表路径（readGaps）与写路径条数一致，且 display 不回退成空串", () => {
  const roleId = makeRole([
    { point: "防抖与节流", weight: 0.9, source: "jd" },
    { point: "防抖节流", weight: 0.9, source: "jd" },
  ]);
  R.rebuildGaps(roleId);
  const read = R.readGaps(roleId);
  assert.equal(read.available, true, "表存在 → available:true");
  assert.ok(read.gaps.length > 0, "读路径不得为空（D5 当前 0 行）");
  for (const g of read.gaps) {
    assert.ok(g.display && g.display.length > 0, `display 不得为空：${JSON.stringify(g)}`);
    assert.ok(g.point && g.point.length > 0);
  }
  assert.equal(new Set(read.gaps.map((g) => g.point)).size, read.gaps.length, "读路径也不得有重复 point");
});

// ============================================================
// 四、四档分值 exact（值错一位则整条公式全错）
// ============================================================

test("四档分值精确：mastered=1 / learning=0.5 / weak=0.25 / unknown=0（逐档断言）", () => {
  const cases = [
    ["mastered", 1],
    ["learning", 0.5],
    ["weak", 0.25],
    ["unknown", 0],
  ];
  for (const [state, expected] of cases) {
    // 三块里只有 jd 可用 → score = 100 × (3×v)/3 = 100v
    const r = R.computeReadiness([gap(state, 1)], EMPTY_IDX);
    assert.equal(r.parts.jdCoverage.value, expected, `${state} 档的分值必须是 ${expected}`);
    assert.equal(r.parts.jdCoverage.numerator, expected, `${state} 档分子`);
    assert.equal(r.parts.jdCoverage.denominator, 1, `${state} 档分母`);
    assert.equal(r.score, expected * 100, `${state} 档总分必须是 ${expected * 100}（唯一可用块）`);
  }
});

test("四档分值：导出的 STATE_VALUE 与实测行为一致（常量与实现不得各说各话）", () => {
  assert.deepEqual(R.STATE_VALUE, { mastered: 1, learning: 0.5, weak: 0.25, unknown: 0 }, "四档常量被改动会立刻暴露");
  for (const state of R.GAP_STATES) {
    const r = R.computeReadiness([gap(state, 1)], EMPTY_IDX);
    assert.equal(r.parts.jdCoverage.value, R.STATE_VALUE[state], `${state}: 实现取值必须等于导出常量`);
  }
});

test("四档分值：四档混合时的加权平均精确（1+0.5+0.25+0)/4 = 0.4375", () => {
  const gaps = [gap("mastered"), gap("learning"), gap("weak"), gap("unknown")];
  const r = R.computeReadiness(gaps, EMPTY_IDX);
  assert.equal(r.parts.jdCoverage.value, 0.4375, "四档等权平均");
  assert.equal(r.parts.jdCoverage.numerator, 1.75, "分子 = Σ 四档值");
  assert.equal(r.parts.jdCoverage.denominator, 4);
  assert.equal(r.score, 43.8, "只有 jd 块可用 → score = 100 × 0.4375 = 43.75 → 43.8（一位舍入）");
});

test("四档分值：unknown 档是『可用但 0 分』，不是『无数据』（两者绝不能混同）", () => {
  const withUnknown = R.computeReadiness([gap("unknown", 1)], EMPTY_IDX);
  assert.equal(withUnknown.parts.jdCoverage.available, true, "有要求考点 → 该块可用");
  assert.equal(withUnknown.score, 0, "unknown 档 → 0 分（而不是 null）");
  assert.notEqual(withUnknown.score, null, "0 分与『没数据』必须区分：这里是 0 分");

  const noPoints = R.computeReadiness([], EMPTY_IDX);
  assert.equal(noPoints.score, null, "一个考点都没有 → null");
  assert.equal(noPoints.parts.jdCoverage.available, false);
});

// ============================================================
// 五、"不静默"必须落到可观测的出参上（D4/D5 的共同根因）
// ============================================================

test("D4 不静默：超过上限的考点被截断保留，且截断必须在告警里可见", () => {
  const roleId = makeRole([{ point: OVER_MAX_POINT, weight: 0.9, source: "jd" }]);
  const rep = R.rolePointsReport(roleId);
  assert.equal(rep.points.length, 1, "截断后仍要在留档里（不是丢弃）");
  assert.equal(rep.dropped, 0, "超长考点是『截断』而不是『丢弃』");
  assert.equal(rep.truncated, 1, `必须统计到 1 条被截断，实得 ${rep.truncated}`);
  assert.equal(rep.points[0].point.length, R.POINT_MAX_LEN, `截断到 ${R.POINT_MAX_LEN} 字`);
  assert.ok(rep.points[0].truncated === true, "条目自身要带 truncated 标记，便于前端提示");
  assert.ok(OVER_MAX_POINT.startsWith(rep.points[0].point), "截断必须保留原文前缀（不得从中间乱切）");

  const warnings = R.rolePointWarnings(roleId);
  assert.ok(Array.isArray(warnings), "告警必须是数组");
  assert.ok(
    warnings.some((w) => w.includes(String(R.POINT_MAX_LEN)) || w.includes("截断")),
    `截断必须出现在可回传的告警里（界面要能提示"有 N 个考点被截断"）：${JSON.stringify(warnings)}`
  );
  assert.equal(R.POINT_MAX_LEN, 80, "截断上限是 80 字（zod 不再设 max，超长一律截断保留）");
});

test("D4 反向：40–80 字之间的考点既不被丢弃也不被截断（旧 max(40) 已撤销的护栏）", () => {
  assert.ok(LONG_POINT.length > 40 && LONG_POINT.length <= R.POINT_MAX_LEN, "前置：54 字，落在旧上限与新上限之间");
  const roleId = makeRole([{ point: LONG_POINT, weight: 0.9, source: "jd" }]);
  const rep = R.rolePointsReport(roleId);
  assert.equal(rep.points.length, 1, ">40 字的考点不得再被丢弃");
  assert.equal(rep.points[0].point, LONG_POINT, "未超新上限 → 原样保留，不做任何截断");
  assert.equal(rep.truncated, 0, "没超上限就不该报截断（防告警恒真）");
  assert.deepEqual(R.rolePointWarnings(roleId), [], "正常长度不得产生告警");
});

test("D5 不静默：同键重复必须在告警/计数里可见（合并了但没人知道 = 判红）", () => {
  const roleId = makeRole([
    { point: "防抖与节流", weight: 0.9, source: "jd" },
    { point: "防抖节流", weight: 0.9, source: "jd" },
  ]);
  assert.ok(R.roleDuplicatePointCount(roleId) >= 1, "归一化同键必须被计数（D5 的可见性）");
  const warnings = R.rolePointWarnings(roleId);
  assert.ok(
    warnings.some((w) => w.includes("归一化") || w.includes("合并") || w.includes("重复")),
    `同键合并必须出现在告警里：${JSON.stringify(warnings)}`
  );
  const r = R.rebuildGaps(roleId);
  assert.equal(typeof r.duplicates, "number", "rebuildGaps 要回传 duplicates 计数");
  assert.ok(r.duplicates >= 1, `去重条数必须如实上报，实得 ${r.duplicates}`);
  assert.equal(r.persisted, true);
});

test("D4/D5 负向：没有异常数据时告警必须为空（防告警恒真、变成噪音）", () => {
  const roleId = makeRole([
    { point: "事件循环", weight: 0.9, source: "jd" },
    { point: "防抖", weight: 0.9, source: "jd" },
  ]);
  assert.equal(R.roleDuplicatePointCount(roleId), 0, "无同键 → 0");
  assert.deepEqual(R.rolePointWarnings(roleId), [], "正常数据不得产生任何告警");
  const r = R.rebuildGaps(roleId);
  assert.equal(r.duplicates, 0, "无同键 → duplicates 0");
  assert.equal(r.persisted, true);
});

// ============================================================
// 六、按实现方约定的契约逐条钉死（api-dev 回执：三层披露 / 去重规则 / source 归一）
// ============================================================

test("D4 三层披露必须同时在：dropped=0 且考点在 gaps 里且 need=1 且 warnings 非空（任一层缺失即红）", () => {
  const roleId = makeRole([{ point: OVER_MAX_POINT, weight: 0.9, source: "jd" }]);
  // 第①层：解析报告
  const rep = R.rolePointsReport(roleId);
  assert.equal(rep.dropped, 0, "超长属于『截断』，不算 dropped");
  assert.equal(rep.truncated, 1);
  // 第②层：缺口里真的有它，且 need 没被截断弄丢
  const { gaps } = R.rebuildGaps(roleId);
  const kept = gaps.find((g) => String(g.display).startsWith("超长考点"));
  assert.ok(kept, `截断后的考点必须出现在 gaps 里：${JSON.stringify(gaps.map((g) => g.display))}`);
  assert.equal(kept.need, 1, "weight 0.9 ≥ 0.6 → need=1（截断不得把 need 弄丢）");
  assert.equal(R.computeReadiness(gaps, EMPTY_IDX).parts.jdCoverage.denominator, 1, "计入分母");
  // 第③层：可回传给界面的告警
  assert.ok(R.rolePointWarnings(roleId).length > 0, "最后一道披露：warnings 必须非空");
});

test("dropped 语义收窄：只统计『没有考点名』的条目；超长算 truncated 不算 dropped", () => {
  const rep = R.parseRequiredPointsReport([
    { weight: 0.9 },                          // 没有考点名 → dropped
    { point: "", weight: 0.9 },               // 空串 → dropped
    { point: OVER_MAX_POINT, weight: 0.9 },   // 超长 → truncated（保留），不算 dropped
  ]);
  assert.equal(rep.dropped, 2, `只有『没有考点名』才计 dropped，实得 ${rep.dropped}`);
  assert.equal(rep.truncated, 1, "超长计 truncated");
  assert.equal(rep.points.length, 1, "超长那条必须留下来");
});

test("D5 去重规则：保留首条原词（display 确定性），need 取并集（不得把 need=1 弄丢）", () => {
  const roleId = makeRole([
    { point: "防抖节流", weight: 0.3, source: "jd" },    // 首条：need=0
    { point: "防抖与节流", weight: 0.9, source: "jd" },  // 次条同键：need=1
  ]);
  const r = R.rebuildGaps(roleId);
  assert.equal(r.gaps.length, 1, "归一化同键 → 只留一条");
  assert.equal(r.duplicates, 1, "去重条数如实上报");
  assert.equal(r.gaps[0].display, "防抖节流", "保留首条原词（按 required_points 原序，确定性）");
  assert.equal(r.gaps[0].need, 1, "need 取并集 max(0,1)=1——重复条目不得把 need=1 悄悄降成 0（那是静默改统计口径）");
  assert.equal(storedRows(roleId), 1, "落库 1 行");
});

test("source 归一：parseRequiredPoints 输出恒为 jd|interview（未知值归一为 jd，绝不因此丢掉整条考点）", () => {
  const rep = R.parseRequiredPointsReport([
    { point: "事件循环", weight: 0.9, source: "manual" },  // 枚举外
    { point: "防抖", weight: 0.9, source: "interview" },
    { point: "跨域", weight: 0.9 },                        // 缺省
  ]);
  assert.equal(rep.points.length, 3, "枚举外/缺省的 source 不得让整条考点被丢弃（那也是静默丢数据）");
  assert.equal(rep.dropped, 0);
  for (const p of rep.points) {
    assert.ok(["jd", "interview"].includes(p.source), `解析后的 source 必须归一为 jd|interview，实得 ${p.source}`);
  }
  assert.equal(rep.points[0].source, "jd", "未知 source 归一为 jd");
  assert.equal(rep.points[1].source, "interview", "interview 原样保留");
  assert.deepEqual(rep.points.map((p) => p.point), ["事件循环", "防抖", "跨域"], "顺序必须保持原序（去重取首条靠它）");
});
