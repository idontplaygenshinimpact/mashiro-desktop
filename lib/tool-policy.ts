// 工具策略层（tool policy before prompt，对标 OpenClaw 的"策略先于提示词"）
// 纯模块：零依赖、不 import 其他 lib 模块（自包含），后续 agent.mjs 接线时不会产生循环依赖。
//
// 核心原则：
//   - 被用户 DENY 的工具，其 schema 绝不进入 LLM prompt（filterTools 直接剔除，schema 不暴露）
//   - allow / confirm 保留在列表里（confirm 仍需运行时审批，但 schema 对模型可见）
//   - 分层优先级：显式 overrides > 激活 profile > default profile > 内置兜底（'confirm' 保守）
//
// profile 支持 `*` 通配键：匹配该层未显式列出的任意工具，用于"仅白名单可见"类 profile
// （如 interview 模式：只暴露面试相关工具，其余全部 deny）。

/** 工具权限等级（升序为可见性/权限递进） */
export type ToolLevel = "allow" | "confirm" | "deny";

/** 合法的工具权限等级集合 */
export const LEVELS: readonly ToolLevel[] = Object.freeze(["allow", "confirm", "deny"]);

/** 未知工具的内置兜底等级：保守 confirm（schema 可见，但每次调用需审批） */
export const BUILTIN_FALLBACK: ToolLevel = "confirm";

const isLevel = (v: unknown): v is ToolLevel => (LEVELS as readonly unknown[]).includes(v);

/** 单条工具策略映射（工具名或 `*` → 等级） */
export type ToolLevelMap = Record<string, ToolLevel>;

/**
 * 本应用预置 profile（createToolPolicy 不传 profiles 时使用；可被覆盖/扩展）。
 * 注意：default 层不设 `*` 通配，因此未列出工具走内置兜底 confirm。
 */
export const DEFAULT_PROFILES: Readonly<Record<string, ToolLevelMap>> = Object.freeze({
  default: {
    // 网络 / 搜索工具
    web_search: "allow",
    fetch_page: "allow",
    search_posts: "allow",
    search_knowledge: "allow",
    // 输出 / 归档工具
    // M4 修复：与运行时权限表（agent.ts TOOL_PERMISSIONS）对齐——solve_question 耗 2.4 万 token
    // 且写文件，运行时是 confirm；策略层此前写 allow 造成"双层一致"注释与事实不符。
    // confirm 在 filterTools 里仍保留 schema 可见（只是每次调用需审批），不改变行为。
    solve_question: "confirm",
    detect_questions: "allow",
    read_tool_result: "allow",
    // 学习闭环
    get_next_practice: "allow",
    get_study_plan: "allow",
    get_weak_points: "allow",
    get_memory: "allow",
    get_recent_outputs: "allow",
    remember: "allow",
    // 面试
    start_interview: "allow",
    submit_answer: "allow",
    end_interview: "allow",
    // 任务规划
    plan_task: "allow",
    // 架构 P0-1：敏感工具显式 confirm（与运行时 checkToolPermission 双层一致——
    // schema 对模型可见，但每次调用需审批；此前只靠 builtin 兜底，声明即承诺）
    record_interview_topics: "confirm",
    browse_open: "confirm",
    browse_click: "confirm",
    browse_scroll: "confirm",
    browse_type: "confirm",
    browse_screenshot: "confirm",
    browse_fetch: "confirm",
    job_search_platform: "confirm",
    spawn_subagent: "confirm",
    job_apply: "confirm",
  },
  focus: {
    // 专注模式：禁止一切浏览（web_search / fetch_page / search_posts），其余沿用 default
    web_search: "deny",
    fetch_page: "deny",
    search_posts: "deny",
  },
  interview: {
    // 模拟面试模式：仅面试相关工具可见，其余全部 deny（`*` 通配）
    "*": "deny",
    start_interview: "allow",
    submit_answer: "allow",
    end_interview: "allow",
    get_study_plan: "allow",
    get_weak_points: "allow",
  },
});

/** 生效等级决策（level + 来源 + 命中键 + 原因文案） */
export interface PolicyDecision {
  level: ToolLevel;
  source: "override" | "profile" | "default" | "builtin";
  key: string;
  reason: string;
}

/**
 * 在某一层（profile 或 overrides）内查找工具等级。
 * 先精确匹配工具名，再退到 `*` 通配；都没有则返回 null（表示该层未决策）。
 */
function lookupLayer(map: Record<string, unknown>, toolName: string): { level: ToolLevel; key: string } | null {
  if (!map || typeof map !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(map, toolName)) {
    return { level: map[toolName] as ToolLevel, key: toolName };
  }
  if (Object.prototype.hasOwnProperty.call(map, "*")) {
    return { level: map["*"] as ToolLevel, key: "*" };
  }
  return null;
}

/** 从工具条目（string / { name } / { function: { name } }）提取工具名 */
function toolNameOf(tool: unknown): string | null {
  if (typeof tool === "string") return tool;
  if (!tool || typeof tool !== "object") return null;
  const t = tool as { function?: { name?: unknown }; name?: unknown };
  if (t.function && typeof t.function.name === "string") return t.function.name;
  if (typeof t.name === "string") return t.name;
  return null;
}

/** 策略对象（createToolPolicy 返回） */
export interface ToolPolicy {
  profiles: Record<string, ToolLevelMap>;
  overrides: ToolLevelMap;
  effectiveLevel: (toolName: string, opts?: { activeProfile?: string }) => PolicyDecision;
  filterTools: (tools: unknown[], opts?: { activeProfile?: string }) => { allowed: unknown[]; hidden: unknown[]; hiddenCount: number };
  validate: () => { ok: boolean; errors: string[] };
  serialize: () => string;
  deserialize: typeof deserialize;
}

/**
 * 创建工具策略对象。
 * @param opts.profiles 命名 profile → 工具名到等级的映射；缺省用 DEFAULT_PROFILES。
 * @param opts.overrides 显式覆盖（最高优先级），同样支持 `*` 通配。
 */
export function createToolPolicy({ profiles, overrides }: { profiles?: Record<string, Record<string, string>>; overrides?: Record<string, string> } = {}): ToolPolicy {
  // 注意区分"未传"（undefined → 用预置）与"显式传 null/非法"（保留给 validate 报错）
  const mergedProfiles = profiles === undefined ? DEFAULT_PROFILES : profiles;
  const mergedOverrides = overrides === undefined ? {} : overrides;

  // 内部拷贝，隔离外部后续修改（调用方拿到对象后再改不影响本策略）
  const profileMap: Record<string, ToolLevelMap> = {};
  if (mergedProfiles && typeof mergedProfiles === "object" && !Array.isArray(mergedProfiles)) {
    for (const [name, map] of Object.entries(mergedProfiles)) {
      profileMap[name] = map && typeof map === "object" && !Array.isArray(map)
        ? { ...(map as Record<string, unknown>) } as ToolLevelMap
        : {};
    }
  }
  const overrideMap: ToolLevelMap = mergedOverrides && typeof mergedOverrides === "object" && !Array.isArray(mergedOverrides)
    ? { ...(mergedOverrides as Record<string, unknown>) } as ToolLevelMap
    : {};

  /**
   * 计算某工具在当前激活 profile 下的生效等级。
   */
  function effectiveLevel(toolName: string, { activeProfile }: { activeProfile?: string } = {}): PolicyDecision {
    const name = String(toolName);

    // 1. 显式 overrides（最高优先级）
    const ov = lookupLayer(overrideMap, name);
    if (ov) {
      return { level: ov.level, source: "override", key: ov.key, reason: `override: ${ov.key}=${ov.level}` };
    }

    // 2. 激活 profile（未命中或 profile 名非法时跳过）
    if (activeProfile && profileMap[activeProfile]) {
      const p = lookupLayer(profileMap[activeProfile], name);
      if (p) {
        return { level: p.level, source: "profile", key: p.key, reason: `profile "${activeProfile}": ${p.key}=${p.level}` };
      }
    }

    // 3. default profile
    const d = lookupLayer(profileMap.default, name);
    if (d) {
      return { level: d.level, source: "default", key: d.key, reason: `default profile: ${d.key}=${d.level}` };
    }

    // 4. 内置兜底
    return { level: BUILTIN_FALLBACK, source: "builtin", key: "*", reason: `builtin fallback (unknown tool): ${BUILTIN_FALLBACK}` };
  }

  /**
   * 过滤工具列表：deny 的工具被剔除（schema 不进 prompt），allow/confirm 保留。
   * 不修改原数组。
   */
  function filterTools(tools: unknown[], { activeProfile }: { activeProfile?: string } = {}): { allowed: unknown[]; hidden: unknown[]; hiddenCount: number } {
    const list = Array.isArray(tools) ? tools : [];
    const allowed: unknown[] = [];
    const hidden: unknown[] = [];
    for (const tool of list) {
      const name = toolNameOf(tool);
      // 无法识别名称的工具：保守保留（可见），避免误杀
      if (name == null) {
        allowed.push(tool);
        continue;
      }
      const { level } = effectiveLevel(name, { activeProfile });
      if (level === "deny") hidden.push(tool);
      else allowed.push(tool);
    }
    return { allowed, hidden, hiddenCount: hidden.length };
  }

  /**
   * 校验 profiles / overrides 结构。返回 { ok, errors[] }。
   */
  function validate(): { ok: boolean; errors: string[] } {
    const errors: string[] = [];
    if (!mergedProfiles || typeof mergedProfiles !== "object" || Array.isArray(mergedProfiles)) {
      errors.push("profiles 必须是对象（{ name: { tool: level } }）");
    } else {
      for (const [pname, map] of Object.entries(mergedProfiles)) {
        if (!map || typeof map !== "object" || Array.isArray(map)) {
          errors.push(`profile "${pname}" 必须是对象（{ tool: level }）`);
          continue;
        }
        for (const [tool, level] of Object.entries(map)) {
          if (!isLevel(level)) {
            errors.push(`profile "${pname}" 工具 "${tool}" 等级非法: "${level}"（应为 allow/confirm/deny）`);
          }
        }
      }
    }
    if (!mergedOverrides || typeof mergedOverrides !== "object" || Array.isArray(mergedOverrides)) {
      errors.push("overrides 必须是对象（{ tool: level }）");
    } else {
      for (const [tool, level] of Object.entries(mergedOverrides)) {
        if (!isLevel(level)) {
          errors.push(`override 工具 "${tool}" 等级非法: "${level}"（应为 allow/confirm/deny）`);
        }
      }
    }
    return { ok: errors.length === 0, errors };
  }

  /** 序列化为 JSON 字符串（用于持久化，如 widget settings）。 */
  function serialize(): string {
    return JSON.stringify({ profiles: profileMap, overrides: overrideMap });
  }

  const policy: ToolPolicy = {
    profiles: profileMap,
    overrides: overrideMap,
    effectiveLevel,
    filterTools,
    validate,
    serialize,
    deserialize,
  };
  return policy;
}

/**
 * 从序列化 JSON 重建策略对象（顶层导出，供持久化恢复）。
 * @param json JSON 字符串或 { profiles, overrides } 对象
 */
export function deserialize(json: string | { profiles?: Record<string, Record<string, string>>; overrides?: Record<string, string> } | null | undefined): ToolPolicy {
  const data = typeof json === "string" ? JSON.parse(json) : json;
  return createToolPolicy({
    profiles: data && data.profiles,
    overrides: data && data.overrides,
  } as { profiles?: Record<string, Record<string, string>>; overrides?: Record<string, string> });
}
