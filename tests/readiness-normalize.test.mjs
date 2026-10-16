// 就绪度闭环 · 考点归一化（AC4 的关键一环：JD 写法 ≠ 题库写法时缺口还能不能匹配上）
//
// 锁的回归（v0.2 定稿 §A3 + §D；评审第 3 条）：
//   ① 匹配阶梯唯一入口 matchText：L2 归一化相等 → L3 词边界包含 → L4 词典原子/别名 → L5 相似兜底，
//      禁止调用方自己挑某一层（两套判据对同一对词结论相反正是原设计的病根）；
//   ② **跨写法必须命中**：JD 写「防抖」、题库题叫「debounce」→ 必须判为同一考点（AC4 核心，
//      也是"风险 1：不做归一化则 state 恒为 unknown"的直接反例）；
//   ③ 一对多别名「防抖节流」必须拆出 {防抖, 节流} 两个原子（定稿硬要求：不得靠调阈值）；
//   ④ **不得误并**：语义无关的考点必须判为不同（归一化放宽阈值是最容易引入的假阳性）；
//   ⑤ 词典未覆盖的自造考点 → dictMiss 标记，绝不兜成 mastered，也不与"有证据"混同；
//   ⑥ 词典源优先级：knowledge_tree（人工 kws 别名，唯一权威）优先，低优先级源不得覆盖同一 atom。
// 全程临时库（setupTempDb）+ mockLLM，零联网、不碰真实 data/。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { setupTempDb, cleanupTempDb, clearAllTables, mockLLM, resetMemoryState } from "./helpers.mjs";

const dbDir = setupTempDb("readiness-normalize", { isolateDataDir: true });
mockLLM();
const { db } = await import("../lib/db.ts");
const { memory } = await import("../lib/memory.ts");

// 权威别名表（生产数据里就是 settings.knowledge_tree[].points[].kws，定稿 §D 指定为唯一权威别名源）。
// 为什么必须自带：临时库的 settings 是空的，仓库默认树没有英文别名——不注入就测不到别名路径。
const TREE = [{
  id: "fe", title: "前端",
  points: [
    { id: "debounce", title: "防抖", kws: ["debounce", "防抖节流"] },
    { id: "throttle", title: "节流", kws: ["throttle"] },
    { id: "loop", title: "事件循环", kws: ["event loop"] },
    { id: "closure", title: "闭包", kws: ["closure"] },
  ],
}];
function seedTree() {
  db.prepare("INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES ('knowledge_tree', ?, ?)")
    .run(JSON.stringify(TREE), Date.now());
}
seedTree();

const R = await import("../lib/readiness.ts");
const now = Date.now();

function addChallenge({ id, title, done = 1, wrongCount = 0 } = {}) {
  db.prepare(
    `INSERT INTO challenges (id,title,category,difficulty,frequency,time_limit,description,done,wrong_count,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(id, title, "handwrite", 2, 3, 20, "", done, wrongCount, now);
}
/** 命中判定（走唯一入口 matchText，与生产同一条代码路径） */
function hit(a, b) {
  const dict = R.buildDict();
  return R.matchText(R.prepareText(a, dict), R.prepareText(b, dict));
}

beforeEach(async () => {
  await clearAllTables();
  db.exec("DELETE FROM target_roles");
  db.exec("DELETE FROM readiness_gaps");
  resetMemoryState(memory);
  seedTree(); // 知识树是本文件的测试前提，每个用例重建（清表会连带删掉它）
});

after(() => { cleanupTempDb(dbDir); });

// ============================================================
// 一、跨写法匹配（AC4 核心）
// ============================================================

test("考点归一化：JD 写中文、题库写英文别名 → 判为同一考点（AC4 跨写法，L4 词典原子）", () => {
  const m = hit("防抖", "debounce");
  assert.equal(m.matched, true, "『防抖』与『debounce』是同一考点——不命中则缺口永远匹配不上（AC4 恒 unknown）");
  assert.equal(m.layer, "L4", "必须靠词典别名层命中（说明真的用上了 kws 权威别名表）");
  assert.equal(m.atom, "防抖", `evidence 要能写明命中的是哪个原子，实得 atom=${m.atom}`);
  for (const [a, b, atom] of [["节流", "throttle", "节流"], ["事件循环", "event loop", "事件循环"], ["闭包", "closure", "闭包"]]) {
    const mm = hit(a, b);
    assert.equal(mm.matched, true, `『${a}』与『${b}』必须判为同一考点`);
    assert.equal(mm.atom, atom, `命中原子应为 ${atom}`);
  }
});

test("考点归一化（端到端 AC4）：题库题叫 debounce、JD 考点写『防抖』→ judgePoint 判 mastered", () => {
  addChallenge({ id: "c_en", title: "debounce", done: 1 });
  const idx = R.loadEvidenceIndex();
  const v = R.judgePoint("防抖", idx);
  assert.equal(v.state, "mastered", "跨写法必须能命中已完成的题库题——这正是 AC4 要证明的");
  assert.ok(v.evidence.includes("debounce"), `evidence 要点名真实命中对象：${v.evidence}`);
  assert.ok(v.evidence.includes("L4"), `evidence 要写明命中层级与原子（评审硬性补充 1）：${v.evidence}`);
});

test("考点归一化（端到端 AC4）：state 分布不恒为 unknown（要求考点至少命中一类真实证据）", () => {
  addChallenge({ id: "c1", title: "debounce", done: 1 });          // mastered（跨写法）
  addChallenge({ id: "c2", title: "throttle", done: 0, wrongCount: 3 }); // weak（跨写法）
  db.prepare(
    `INSERT INTO study_plan_items (id,date,topic,why,source,verify_question,done,reviewed,level,from_interview,grp,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run("p1", "2026-10-17", "closure", "w", "s", "q", 0, 0, "必会", 0, "", now); // learning（跨写法）

  const r = R.createTargetRole({ company: "A", title: "前端", jdText: "JD" });
  R.saveRolePoints(r.role.id, [
    { point: "防抖", weight: 0.9, source: "jd" },
    { point: "节流", weight: 0.9, source: "jd" },
    { point: "闭包", weight: 0.9, source: "jd" },
    { point: "闻所未闻的考点zzz", weight: 0.9, source: "jd" },
  ]);
  const { gaps } = R.rebuildGaps(r.role.id);
  const states = gaps.map((g) => g.state);
  const known = states.filter((s) => s !== "unknown").length;
  assert.equal(known, 3, `4 个考点里应有 3 个命中真实证据（AC4：分布不得恒为 unknown），实得 ${states.join(",")}`);
  assert.deepEqual(
    Object.fromEntries(gaps.map((g) => [g.display, g.state])),
    { 防抖: "mastered", 节流: "weak", 闭包: "learning", 闻所未闻的考点zzz: "unknown" }
  );
});

// ============================================================
// 二、匹配阶梯的层次与边界
// ============================================================

test("考点归一化：L2 归一化相等 —— 空格/大小写/标点差异不算不同考点", () => {
  for (const [a, b] of [["防抖", " 防抖 "], ["React Hooks", "react hooks"], ["事件循环", "事件循环。"]]) {
    const m = hit(a, b);
    assert.equal(m.matched, true, `『${a}』与『${b}』必须相等匹配`);
    assert.equal(m.layer, "L2", `『${a}』~『${b}』应走 L2 归一化相等，实得 ${m.layer}`);
  }
});

test("考点归一化：L3 词边界包含（短考点 ⊂ 长考点）——『事件循环』⊂『事件循环微任务』", () => {
  const m = hit("事件循环", "事件循环微任务");
  assert.equal(m.matched, true, "包含关系必须命中（题库写得更长不能导致缺口失配）");
  assert.equal(m.layer, "L3");
  assert.equal(m.atom, "事件循环", "命中的是较短的一侧");
});

test("考点归一化：**不得误并** —— 语义无关的考点必须判为不同（放宽阈值最易引入的假阳性）", () => {
  const negatives = [
    ["防抖", "二分查找"],
    ["事件循环", "原型链"],
    ["闭包", "CSS 布局"],
    ["节流", "数据库索引"],
    ["防抖", "爬虫"],
  ];
  for (const [a, b] of negatives) {
    const m = hit(a, b);
    assert.equal(m.matched, false, `『${a}』与『${b}』不是同一考点，却被判为同一（假阳性会污染缺口台账）：${m.reason}`);
  }
});

test("考点归一化：区分度——同一批考点对里，真同义必须命中、无关必须不命中（成对断言防单侧调参）", () => {
  const positives = [["防抖", "debounce"], ["事件循环", "事件循环微任务"], ["节流", "throttle"]];
  const negatives = [["防抖", "二分查找"], ["节流", "事件循环"]];
  for (const [a, b] of positives) assert.equal(hit(a, b).matched, true, `真同义漏判：${a} ~ ${b}`);
  for (const [a, b] of negatives) assert.equal(hit(a, b).matched, false, `无关误判：${a} ~ ${b}`);
});

// ============================================================
// 三、一对多别名：必须拆原子对（定稿硬要求，不得靠调阈值）
// ============================================================

test("考点归一化：一对多别名『防抖节流』拆出 {防抖,节流} 两个原子（不是当成一个复合词）", () => {
  const dict = R.buildDict();
  const atoms = R.dictAtomHits("防抖节流", dict).map((h) => h.atom);
  assert.deepEqual(atoms.slice().sort(), ["节流", "防抖"], `『防抖节流』必须同时命中两个原子，实得 ${JSON.stringify(atoms)}`);
  // 两个方向都要能用：复合写法能匹配到任一单原子考点
  assert.equal(hit("防抖节流", "防抖").matched, true, "复合写法要能匹配『防抖』");
  assert.equal(hit("防抖节流", "节流").matched, true, "复合写法要能匹配『节流』");
});

test("考点归一化：splitAtoms 按分隔符/连词/中英边界拆词（『防抖与节流』不是新考点）", () => {
  assert.deepEqual(R.splitAtoms("防抖/throttle").sort(), ["throttle", "防抖"].sort());
  assert.deepEqual(R.splitAtoms("防抖与节流").sort(), ["节流", "防抖"].sort());
  assert.deepEqual(R.splitAtoms("防抖、节流；闭包").sort(), ["闭包", "节流", "防抖"].sort());
  assert.deepEqual(R.splitAtoms("防抖debounce"), ["防抖", "debounce"], "中英边界要拆开");
  assert.deepEqual(R.splitAtoms(""), [], "空串 → 空数组（不抛）");
  assert.deepEqual(R.splitAtoms(null), [], "null → 空数组（不抛）");
  // 已知口径：纯拉丁 camelCase 不拆（"ReactHooks" 保持一个词元）。锁住现状，避免被误认为 bug。
  assert.deepEqual(R.splitAtoms("ReactHooks"), ["reacthooks"], "camelCase 不拆（词典按小写整词收录）");
});

// ============================================================
// 四、词典未命中：标记而不是兜底
// ============================================================

test("考点归一化：词典未覆盖的自造考点 → dictMiss=true，且绝不兜成 mastered", () => {
  addChallenge({ id: "c_any", title: "防抖", done: 1 });
  const idx = R.loadEvidenceIndex();
  const v = R.judgePoint("完全自造的考点zzz", idx);
  assert.equal(v.dictMiss, true, "词典未覆盖必须显式标记（与『有证据但状态差』区分开）");
  assert.equal(v.state, "unknown", "dictMiss 绝不能被当成 mastered 兜底");
  assert.equal(v.hits.challenge, undefined, "不得硬塞一个不相关的命中对象");
});

test("考点归一化：被词典覆盖的考点 dictMiss=false（标记不得恒为 true，否则等于没标）", () => {
  const idx = R.loadEvidenceIndex();
  assert.equal(R.judgePoint("防抖", idx).dictMiss, false, "词典源里的考点必须 dictMiss=false");
  assert.equal(R.judgePoint("事件循环", idx).dictMiss, false);
});

// ============================================================
// 五、词典源优先级（定稿 §D 的 ①–⑥）
// ============================================================

test("考点词典：knowledge_tree（人工 kws 别名）优先，低优先级源不得覆盖同一 atom", () => {
  const dict = R.buildDict({ challenges: ["防抖"], planTopics: ["防抖"], weakTopics: ["防抖"] });
  const e = dict.byAtom.get("防抖");
  assert.ok(e, "词典必须含 atom『防抖』");
  assert.equal(e.src, "knowledge_tree", "同一 atom 只能由最高优先级源持有（人工别名权威）");
  assert.deepEqual(e.aliases.slice().sort(), ["debounce", "防抖节流"].sort(), "人工别名不得被低优先级源冲掉");
  assert.ok(!dict.warnings.length || dict.warnings.every((w) => typeof w === "string"), "warnings 必须是字符串数组");
});

test("考点词典：题库/清单/薄弱点标题确实进了词典（否则 L4 层对它们失效）", () => {
  const dict = R.buildDict({ challenges: ["自研题库考点A"], planTopics: ["自研清单考点B"], weakTopics: ["自研薄弱考点C"] });
  assert.ok(dict.byAtom.has(R.prepareText("自研题库考点A").norm), "题库标题必须成为词典原子");
  assert.ok(dict.byAtom.has(R.prepareText("自研清单考点B").norm), "清单主题必须成为词典原子");
  assert.ok(dict.byAtom.has(R.prepareText("自研薄弱考点C").norm), "薄弱点主题必须成为词典原子");
});

test("考点词典：buildDict 在 settings 被清空后仍不抛（过渡期/空库容错）", () => {
  db.exec("DELETE FROM settings");
  assert.doesNotThrow(() => R.buildDict(), "空库构建词典不得抛");
  assert.ok(Array.isArray(R.buildDict().entries));
  seedTree();
});
