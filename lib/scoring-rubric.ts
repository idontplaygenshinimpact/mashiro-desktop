// 评分依据（人工审过的判据 + 判定逻辑）
//
// 为什么单独一层：原来 short-interview 只做「关键词包含」，三类答案判不准——
//   · 正确改述（"先失败就整体失败" vs 判据"提前 reject"）→ 误判遗漏；
//   · 明确答反（"其余任务会被取消" vs 判据"其余任务继续执行"）→ 关键词命中，误判通过；
//   · 只答一半 → 只能看出"没全中"，说不清是漏还是错。
// 这里给每条判据配「人工审过的等价说法（accept）」与「明确相反的说法（contradict）」：
//   - 命中任一 accept → hit；命中任一 contradict → contradict（优先级最高，答反不能被关键词救回）；
//   - 规则判不了且答案有实质内容 → review（待复核），不猜通过也不猜错误。
//
// 判据文本必须与卡上的 keyPoints 原文一致（发布卡时从 RETEST_QUESTIONS 带入），
// 否则匹配不上会退回通用规则。当前覆盖 3 个考点 × 各 2 个换场景问法。

export type PointVerdict = "hit" | "miss" | "contradict";
export type StageState = "pass" | "partial" | "fail" | "review";

export interface PointRubric {
  /** 判据原文（与 keyPoints 一致） */
  point: string;
  /** 人工审过的等价说法：正确改述按命中算 */
  accept: string[];
  /** 明确相反的说法：命中即判「答反」，优先级高于 accept */
  contradict: string[];
}

export interface PointJudgement {
  point: string;
  verdict: PointVerdict;
  /** 判定依据：命中的原话片段 / 相反的表述；未提及时为空 */
  evidence: string;
}

export interface StageJudgement {
  state: StageState;
  /** review（待复核）时为 null：既不算通过也不算失败 */
  passed: boolean | null;
  points: PointJudgement[];
  hits: string[];
  misses: string[];
  contradicted: string[];
  basis: string;
}

/**
 * 3 个考点的判据（人工撰写 + 逐条审过等价说法与相反说法）。
 * 对应样卡：Promise.all 失败语义 / 微任务与宏任务顺序 / var-let 提升与 TDZ。
 * 每个考点两个换场景问法的要点都覆盖，保证短面试（variant 0）与隔天复测（variant 1）同一套判据。
 */
export const AUDITED_RUBRICS: PointRubric[] = [
  // ---------- 考点 1：Promise.all 失败语义 ----------
  {
    point: "提前 reject",
    accept: ["先失败就整体失败", "一个失败立刻失败", "任意一个 reject 就 reject", "fail-fast", "立即 reject", "马上返回失败", "rejects immediately", "reject immediately", "immediately rejects", "rejects as soon as", "rejects right away"],
    contradict: ["等全部完成才失败", "要等所有 promise 结束才 reject", "都失败以后才", "都失败才整体返回失败", "after all of them fail", "after all promises fail", "only after all fail", "not reject early", "does not reject early", "doesn't reject early", "won't reject early", "never rejects early", "never reject early"],
  },
  {
    point: "其余任务继续执行",
    accept: ["其他请求还在跑", "剩下两个仍会执行", "不会被中断", "其它 promise 照常跑完", "继续在后台执行", "other promises keep running", "keep running", "not cancelled", "continue running", "still running"],
    contradict: ["其余任务会被取消", "剩下两个会停", "其他请求会被中止", "全部停止"],
  },
  {
    point: "Promise.allSettled",
    accept: ["allSettled", "等全部结束再判断", "收集每个结果", "返回 status 数组"],
    contradict: [],
  },
  {
    point: "不会自动取消",
    accept: ["只是不再收集结果", "聚合提前结束不代表取消", "不会自动取消", "需要自己取消"],
    contradict: ["会自动取消", "Promise.all 会取消其它请求"],
  },
  {
    point: "不会停",
    accept: ["不会停", "继续跑", "照常执行", "各自独立执行"],
    contradict: ["会一起停", "会被一起取消"],
  },
  {
    point: "各自 Promise 独立",
    accept: ["每个 promise 独立", "互不影响", "各自独立", "独立状态"],
    contradict: ["共享状态", "一个失败全都失败"],
  },
  {
    point: "AbortController",
    accept: ["abortController", "controller.abort", "取消令牌"],
    contradict: [],
  },
  {
    point: "需显式传 signal",
    accept: ["传 signal", "把 signal 传进去", "需要显式取消", "手动调用 abort"],
    contradict: ["自动传 signal", "不需要 signal"],
  },

  // ---------- 考点 2：微任务与宏任务顺序 ----------
  {
    point: "同步栈先清空",
    accept: ["先执行同步代码", "调用栈清空后再谈异步", "同步先跑完"],
    contradict: ["先执行微任务再执行同步代码", "宏任务优先于同步代码"],
  },
  {
    point: "微任务队列全部清空",
    accept: ["清空所有微任务", "微任务全部执行完", "把微任务队列清空", "microtask queue is fully drained", "microtask queue is drained", "drain the microtask queue", "all microtasks are cleared", "microtasks are cleared after each macrotask", "每个宏任务开始前会全部清空", "每个宏任务结束后清空微任务"],
    contradict: ["只执行一个微任务"],
  },
  {
    point: "每轮只取一个宏任务",
    accept: ["一次取一个宏任务", "每轮一个宏任务", "逐个执行宏任务", "takes only one macrotask", "one macrotask per round", "one macrotask at a time", "only one macrotask"],
    contradict: ["一次清空宏任务队列", "一轮执行所有宏任务", "把宏任务队列一次清空", "一次清空所有宏任务", "一次清空宏任务", "所有宏任务一次执行完"],
  },
  {
    point: "微任务优先于下一个宏任务",
    accept: ["微任务先于宏任务", "先微后宏", "微任务优先级更高", "before the next macrotask", "run before the next macrotask", "microtasks run before macrotasks"],
    contradict: ["宏任务先于微任务", "先宏后微", "宏任务优先于微任务", "macrotasks run before microtasks", "macrotasks before microtasks", "macrotask before microtask", "macrotask runs before microtask"],
  },
  {
    point: "主线程微任务先",
    accept: ["主线程的先执行", "直接 queueMicrotask 先", "外层微任务先"],
    contradict: ["setTimeout 里的先执行"],
  },
  {
    point: "宏任务内的微任务在本轮宏任务后",
    accept: ["该宏任务结束后执行", "在本轮宏任务末尾清空", "宏任务执行完再跑微任务"],
    contradict: ["宏任务内的微任务插到当前同步代码里"],
  },
  {
    point: "每轮清空微任务",
    accept: ["每轮都清空微任务", "每次宏任务后清空"],
    contradict: [],
  },

  // ---------- 考点 3：var/let 提升与 TDZ ----------
  {
    point: "var 声明提升到函数顶并初始化 undefined",
    accept: ["var 提升后是 undefined", "声明前访问得到 undefined", "提升并初始化为 undefined", "hoisted to the top of the function", "hoisted and initialized to undefined", "initialized to undefined"],
    contradict: ["var 声明前访问报错", "var 不会提升"],
  },
  {
    point: "let/const 提升但不初始化",
    accept: ["let 也提升但不初始化", "提升但不赋值", "只提升未初始化", "hoisted but not initialized", "hoisted without initialization", "also hoisted"],
    contradict: ["let 不会提升"],
  },
  {
    point: "TDZ 是声明前访问报错区间",
    accept: ["暂时性死区", "tdz", "声明前访问抛 ReferenceError", "声明之前访问会报错", "temporal dead zone", "referenceerror before declaration"],
    contradict: ["声明前访问返回 undefined", "let 在声明前访问返回 undefined", "let 在声明前访问其实是返回 undefined", "let 声明前访问返回 undefined"],
  },
  {
    point: "块级作用域",
    accept: ["块级作用域", "只在代码块内有效", "花括号内有效"],
    contradict: ["函数作用域", "let 是函数作用域"],
  },
  {
    point: "let 输出 0,1,2",
    accept: ["输出 0,1,2", "0 1 2", "每轮拿到自己的 i"],
    contradict: ["输出 3,3,3"],
  },
  {
    point: "var 输出 3,3,3",
    accept: ["输出 3,3,3", "3 3 3", "都是 3"],
    contradict: ["输出 0,1,2"],
  },
  {
    point: "let 每次迭代新建绑定",
    accept: ["每轮新建绑定", "每次迭代都有新的 i", "每轮独立变量"],
    contradict: ["共用一个 i"],
  },
  {
    point: "var 函数作用域共享",
    accept: ["共享同一个变量", "函数作用域共享", "共用一个 i"],
    contradict: ["每轮独立"],
  },
  // ---------- 通用高频概念（人工审过正反说法；防把"答成相邻概念 / 明确否定定义"判为命中） ----------
  {
    // 防抖 ≠ 节流：把"固定时间间隔触发"当防抖定义 = 概念互换，必须判答反
    point: "防抖",
    accept: ["等用户停止", "停止后再执行", "停止触发后再执行", "停止后才执行", "最后一次触发", "重新计时", "wait until", "after the user stops", "after user stops", "reset the timer", "restart the timer"],
    contradict: ["固定时间间隔触发", "固定间隔触发", "固定频率触发", "每隔固定时间", "按固定频率", "fixed interval", "at a fixed interval", "every fixed interval"],
  },
  {
    // 节流：按固定间隔触发（与防抖互为易混概念，双方都写反面说法，避免对比句误伤也避免互换答反被放过）
    point: "节流",
    accept: ["固定时间间隔触发", "固定间隔触发", "固定频率触发", "每隔固定时间", "按固定频率", "固定时间触发一次", "每个固定时间", "按固定间隔", "fixed interval", "at a fixed interval", "every fixed interval", "once every fixed"],
    contradict: ["等用户停止", "停止后再执行", "停止触发后再执行", "停止后才执行", "after the user stops", "after user stops"],
  },
  {
    point: "闭包",
    accept: ["记住词法作用域", "记住定义时的作用域", "引用外层", "引用了外部", "词法环境", "函数和其词法", "外部变量的引用", "lexical scope", "lexical environment", "outer scope", "outer variable"],
    contradict: ["复制了一份", "复制一份", "拷贝了一份", "拷贝一份", "把变量复制", "把变量拷贝", "copies the variable", "copy of the variable", "copied the variable"],
  },
];

/** 归一化：小写、压缩空白、去掉包裹标点（中文标点保留在句中，避免误伤 "0,1,2"） */
export function normalizeText(s: unknown): string {
  return String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * 技术术语中英同义词（仅用于「无人工判据」的通用兜底匹配）。
 * 来源：P1 人工标注样本的真实误判——「microtask/macrotask 先跑完」是等价正确答法，
 * 但通用规则按中文字面匹配把它判成漏答。这里做双向归一，不改已审过的人工判据。
 * 顺序：长词在前，避免 "task" 抢先替换 "macrotask"。
 */
export const TECH_SYNONYMS: Array<[RegExp, string]> = [
  [/\bmicrotasks?\b/g, "微任务"],
  [/\bmacrotasks?\b/g, "宏任务"],
  [/\bevent\s*loops?\b/g, "事件循环"],
  [/\bprototype\s*chains?\b/g, "原型链"],
  [/\bcache\s*hits?\b/g, "缓存命中"],
  [/\blexical\s+(?:scope|environment)\b/g, "词法作用域"],
  [/\btasks?\b/g, "任务"],
  [/\bpromises?\b/g, "promise"],
  [/\bcallbacks?\b/g, "回调"],
  [/\bdebounce\b/g, "防抖"],
  [/\bthrottle\b/g, "节流"],
  [/\bcache\b/g, "缓存"],
  [/\bclosure\b/g, "闭包"],
];
/** 同义词归一（供通用判据匹配用；人工判据路径不调用，避免改变已审过的语义） */
export function canonicalizeTech(s: unknown): string {
  let t = normalizeText(s);
  for (const [re, to] of TECH_SYNONYMS) t = t.replace(re, to);
  return t;
}

/**
 * 关键词堆砌检测：答案只有若干短术语、没有解释性连接词或动词 → 不算真正作答。
 * 触发条件保守：分出的片段 >=2 且每个片段都很短（<=8 字），且不含常见解释性表达。
 * 只对通用兜底 pass 生效，不影响人工 accept 命中的答案（那些答案通常已是完整句）。
 */
export function isKeywordDump(answer: unknown): boolean {
  const raw = normalizeText(answer);
  if (!raw) return false;
  // 句子里带解释性连接词/动词 → 不是堆砌
  if (/(是|有|在|会|先|后|因为|所以|通过|使用|用|让|把|当|如果|则|但|而|并|即|指|表示|意味着|执行|返回|触发|导致|调用|发生|进行)/.test(raw)) return false;
  const parts = raw.split(/[\s,，、;；/|]+/).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.every((p) => p.length <= 8);
}

/** 通用覆盖判定（无人工判据时的兜底）：整条包含 / 英文技术词 / 分片过半 */
export function coversPoint(answerText: string, point: string): boolean {
  // 同义词归一：microtask↔微任务 等（P1 人工标注误判的修复）
  const a = canonicalizeTech(answerText);
  const p = canonicalizeTech(point);
  if (!p) return false;
  if (a.includes(p)) return true;
  const tokens = p.match(/[a-z][a-z0-9._-]{3,}/g) || [];
  if (tokens.length && tokens.some((t) => a.includes(t))) return true;
  const parts = p.split(/[，,、\s（）()]+/).filter((s) => s.length >= 2);
  if (!parts.length) return false;
  const hit = parts.filter((s) => a.includes(s)).length;
  return hit >= Math.ceil(parts.length / 2);
}

function findRubric(point: string): PointRubric | undefined {
  const p = normalizeText(point);
  return AUDITED_RUBRICS.find((r) => normalizeText(r.point) === p);
}

/**
 * 命中位置是否处于否定语境。
 * 反例（真实踩到）：判据「不会自动取消」的相反说法是「会自动取消」，
 * 而正确答案写的是"不会自动取消"——子串匹配会把否定句判成答反。
 * 这里看命中片段前面几个字是否是否定词，命中即视为"没在说反话"。
 */
function isNegated(text: string, index: number): boolean {
  // 命中片段紧前 4 字内出现否定词才算否定语境（去掉尾随空格/的，兼容"不算 提前 reject"这种带空格写法）。
  // 不扩大到整句：否则"未命中时按 LRU 淘汰"里的「未命中」会被误当否定词，把正确答法判成答反。
  const prefix = text.slice(Math.max(0, index - 5), index).replace(/[\s的]+$/, "");
  return /(并不是|并非|不是|不算|不属于|不代表|不叫|没有|不会|不能|不用|无需|并不|不|没|未|无|非|别|勿)$/.test(prefix);
}

/** 答反短语匹配：若该短语所在小句在讲"别的"判据点（如判「防抖」时小句在说「节流是固定间隔触发」），跳过——
 *  防止列举对比句把另一个概念的正确表述误当成对本判据的答反。 */
function findContradiction(text: string, phrase: string, selfPoint: string, otherPoints: string[]): string | null {
  const p = normalizeText(phrase);
  if (!p) return null;
  let from = 0;
  for (;;) {
    const idx = text.indexOf(p, from);
    if (idx === -1) return null;
    from = idx + p.length;
    if (isNegated(text, idx)) continue;
    let s = idx;
    while (s > 0 && !/[，,。.；;！!？?\n]/.test(text[s - 1])) s--;
    let e = idx + p.length;
    while (e < text.length && !/[，,。.；;！!？?\n]/.test(text[e])) e++;
    const clause = text.slice(s, e);
    // 中英同义归一后再判"这句在讲哪个判据点"（debounce/throttle → 防抖/节流）
    const clauseC = canonicalizeTech(clause);
    const self = normalizeText(selfPoint);
    if (self && !clauseC.includes(self) && otherPoints.some((op) => op && clauseC.includes(op))) continue;
    return phrase;
  }
}

/** 在文本里找"非否定语境"的片段（全部出现都被否定则视为没命中） */
function findAffirmed(text: string, phrase: string): string | null {
  const p = normalizeText(phrase);
  if (!p) return null;
  let from = 0;
  for (;;) {
    const idx = text.indexOf(p, from);
    if (idx === -1) return null;
    if (!isNegated(text, idx)) return phrase;
    from = idx + p.length;
  }
}

/**
 * 通用（无人工判据）覆盖判定，带否定语境感知：
 *   hit       —— 判据片段/英文词/分片在半数以上以非否定语境出现（与 coversPoint 口径一致）
 *   negated   —— 判据片段出现过，但全部处于否定语境（"这不是提前 reject"）→ 视作答反
 *   none      —— 没出现
 * 返回值只用于区分 hit / contradict，不改变 coversPoint 的对外行为。
 */
function coversPointAffirmed(answerText: string, point: string): "hit" | "negated" | "none" {
  const a = canonicalizeTech(answerText);
  const p = canonicalizeTech(point);
  if (!p) return "none";
  const needles = new Set<string>();
  needles.add(p);
  for (const t of p.match(/[a-z][a-z0-9._-]{3,}/g) || []) needles.add(t);
  const parts = p.split(/[，,、\s（）()]+/).filter((s) => s.length >= 2);
  const useParts = parts.length >= 2;
  let hitParts = 0;
  let sawNegated = false;
  for (const n of needles) {
    if (!n) continue;
    let from = 0;
    let affirmed = false;
    for (;;) {
      const idx = a.indexOf(n, from);
      if (idx === -1) break;
      if (isNegated(a, idx)) sawNegated = true;
      else { affirmed = true; break; }
      from = idx + n.length;
    }
    if (affirmed) return "hit";
  }
  if (useParts) {
    for (const part of parts) {
      let from = 0;
      let affirmed = false;
      for (;;) {
        const idx = a.indexOf(part, from);
        if (idx === -1) break;
        if (isNegated(a, idx)) sawNegated = true;
        else { affirmed = true; break; }
        from = idx + part.length;
      }
      if (affirmed) hitParts++;
    }
    if (hitParts >= Math.ceil(parts.length / 2)) return "hit";
  }
  return sawNegated ? "negated" : "none";
}

/** 判一条要点：contradict 优先（答反不能被 accept 里的关键词救回），但否定句不算答反 */
function judgePoint(answerText: string, point: string): PointJudgement {
  const a = normalizeText(answerText);
  const rubric = findRubric(point);
  if (rubric) {
    const selfNorm = normalizeText(point);
    const otherPoints = AUDITED_RUBRICS.map((r) => normalizeText(r.point)).filter((p) => p && p !== selfNorm);
    for (const bad of rubric.contradict) {
      const hit = findContradiction(a, bad, point, otherPoints);
      if (hit) return { point, verdict: "contradict", evidence: hit };
    }
    for (const good of rubric.accept) {
      const hit = findAffirmed(a, good);
      if (hit) return { point, verdict: "hit", evidence: hit };
    }
    // 判据本身被直接否定（"不算提前 reject"）→ 答反；同义/英文/分片兜底仍按原口径算命中
    const direct = findAffirmed(a, point);
    if (direct) return { point, verdict: "hit", evidence: direct };
    const np = normalizeText(point);
    if (np && a.includes(np)) return { point, verdict: "contradict", evidence: "判据被否定" };
    if (coversPoint(answerText, point)) return { point, verdict: "hit", evidence: point };
    return { point, verdict: "miss", evidence: "" };
  }
  const g = coversPointAffirmed(answerText, point);
  if (g === "hit") return { point, verdict: "hit", evidence: point };
  if (g === "negated") return { point, verdict: "contradict", evidence: "判据被否定" };
  return { point, verdict: "miss", evidence: "" };
}

/**
 * 判一整题。
 * 状态口径：
 *   fail     —— 有要点被明确答反（比"没提到"严重，必须重学）
 *   pass     —— 全部命中
 *   partial  —— 命中一部分（只答一半）
 *   review   —— 一条未中、也没有答反，但答案有实质内容且沾到判据片段：
 *               规则层不敢下结论，保留"待复核"交给人工/复评，不猜通过也不猜错误
 */
export function judgeAnswer(answer: string, points: string[]): StageJudgement {
  const text = String(answer ?? "");
  const list = (points || []).filter((p) => String(p || "").trim()).slice(0, 12);
  if (!list.length) {
    return { state: "review", passed: null, points: [], hits: [], misses: [], contradicted: [], basis: "这张卡没有可判定的评分要点，已标记待复核。" };
  }
  const judged = list.map((p) => judgePoint(text, p));
  const hits = judged.filter((j) => j.verdict === "hit").map((j) => j.point);
  const misses = judged.filter((j) => j.verdict === "miss").map((j) => j.point);
  const contradicted = judged.filter((j) => j.verdict === "contradict").map((j) => j.point);

  // 复述题干/反问：问号结尾且有请求词，直接判未作答（不让判据字面命中变成 pass）
  if (isQuestionEcho(text)) {
    return {
      state: "fail", passed: false, points: judged, hits: [], misses: list, contradicted: [],
      basis: "这是在复述题干或反问，不是作答；请直接写出你的理解。",
    };
  }
  // 开头就明确说「不知道/不会」：即使后文复述到判据关键词也不算作答（检索词救不回放弃作答）
  if (/^(不知道|不记得|不会|没复习|没看过|忘了)[，。,.!！\s]/.test(text.trim())) {
    return {
      state: "fail", passed: false, points: judged, hits: [], misses: list, contradicted: [],
      basis: "开头明确表示不会/不知道，判为未作答（复述到关键词也不算掌握）。",
    };
  }
  if (contradicted.length) {
    return {
      state: "fail", passed: false, points: judged, hits, misses, contradicted,
      basis: `有 ${contradicted.length} 条判据被明确答反：${contradicted.slice(0, 2).join("、")}。`,
    };
  }
  if (!misses.length) {
    // 关键词堆砌防护：只列术语、无解释的句子即使字面全中也不算真正作答（P1 人工标注误判）。
    // 加强：只复述判据条目（带连接词/泛化动词也会中招）同样不算作答。
    if (isKeywordDump(text) || isCriteriaEcho(text, list, judged.map((j) => String(j.evidence || "")))) {
      return {
        state: "partial", passed: false, points: judged, hits, misses, contradicted,
        basis: `虽然命中全部 ${list.length} 条判据关键词，但答案只是术语堆砌、没有解释关系，不能算通过。`,
      };
    }
    return { state: "pass", passed: true, points: judged, hits, misses, contradicted, basis: `命中全部 ${list.length} 条判据。` };
  }
  if (hits.length) {
    return {
      state: "partial", passed: false, points: judged, hits, misses, contradicted,
      basis: `命中 ${hits.length}/${list.length} 条，遗漏 ${misses.length} 条：${misses.slice(0, 3).join("、")}。`,
    };
  }
  // 一条未中：明确说不会/没复习 → fail（明确拒绝不进入待复核）；答案有实质内容才转待复核——
  // 判据是有限的，正确改述完全可能一个词都不沾；短答/空答直接判 fail。
  if (isExplicitRefusal(text)) {
    return {
      state: "fail", passed: false, points: judged, hits, misses, contradicted,
      basis: "明确表示不会或没复习到该考点，判为未作答。",
    };
  }
  const substantive = text.replace(/\s/g, "").length >= 24;
  if (substantive) {
    return {
      state: "review", passed: null, points: judged, hits, misses, contradicted,
      basis: "答案有实质内容但没有明确命中任何判据，规则层无法判定，已标记待复核。",
    };
  }
  return {
    state: "fail", passed: false, points: judged, hits, misses, contradicted,
    basis: `没有命中任何判据（${list.length} 条全部遗漏）。`,
  };
}

/** 复述题干/反问：结尾是问号且有请求或疑问词，长度短 → 不是作答（此前会被判据字面命中误判 pass） */
export function isQuestionEcho(answer: unknown): boolean {
  const raw = String(answer ?? "").trim();
  if (!raw || raw.length > 160) return false;
  if (/[?？]\s*$/.test(raw) && /(请(问|说明|解释|讲)|解释一下|说明一下|说说|讲一下|什么是|是什么|为什么|如何|怎么|区别|分别)/.test(raw)) return true;
  // 无问号的复述题干：「题目问的是 X、Y 和 Z 这三点。」——只报题目没有作答
  return /^(题目|问题|题干|你)(问的是|问的|要求|让)/.test(raw) && /(这[两三几]点|这些)[。.!！?？]?\s*$/.test(raw);
}

/** 明确表示不会/没复习：没有命中任何判据时判 fail，不进入待复核（避免"不知道"长句被当实质答案） */
export function isExplicitRefusal(answer: unknown): boolean {
  const t = normalizeText(answer);
  return /(^|[，。,.!！?\s])(不知道|不记得|没复习到?|没看过|没学到|忘了|忘记了|答不上来|不会|不太会)([，。,.!！?\s]|$)/.test(t);
}

/**
 * 判据复述（关键词堆砌加强版）：命中全部判据但去掉判据/命中片段后，剩下的只有连接词、泛化动词或语气词
 * → 只是在背判据条目，没有展开解释（误判修复：此前「提前 reject，其余任务继续执行，Promise.allSettled，
 * 就是这样」因含"执行"绕过了 isKeywordDump 被判 pass）。
 */
export function isCriteriaEcho(answer: unknown, points: string[], evidences: string[] = []): boolean {
  const raw = normalizeText(answer);
  if (!raw) return false;
  let rest = raw;
  const strip = [...points, ...evidences]
    .map((p) => normalizeText(p))
    .filter((p) => p.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const p of strip) rest = rest.split(p).join("");
  rest = rest.replace(/[\s，,。.;；:：!！?？、"'“”‘’()（）【】]/g, "").split("[").join("").split("]").join("");
  if (!rest) return true;
  const GENERIC = /^(就是|这样|这样子的|这么|总之|然后|所以|因此|嗯|啊|吧|呢|了|的|地|得|和|与|及|以及|还有|也|都|会|能|可以|执行|运行|工作|使用|用|是|有|存在|重要|常用|经常|考|对的|没错|大概|反正|分别|如下|如下所示|答|答案|这个|那个|它|它们|一下|一位|一样|个|[0-9]+)+$/;
  return GENERIC.test(rest);
}

/** 供测试/文档核对：某考点是否已有人工判据 */
export function hasHumanRubric(point: string): boolean {
  return !!findRubric(point);
}
