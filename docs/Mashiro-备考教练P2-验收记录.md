# Mashiro 备考教练 · P2 连续备考与周回顾 · 验收记录

2026-12-10 · WorkBuddy 实施与自测 · 对应工单：[Mashiro 实施工单 P2]

口径：本轮用**可控时间样例**（round 递增模拟隔天）验证规则链路；真实自然日的一周观察需在连续使用后复跑，不预填。全程未调用任何模型（判分走 scoring-rubric 规则路径，周报走 SQL 统计）。

## 一、实现（新增能力）

| 文件 | 内容 |
|---|---|
| `lib/weekly-review.ts` | 周回顾：三项有明确分母的指标 + 已练/仍漏答/已验证记录入口；分母 0 时 percent=null（区分「无数据」与「0%」） |
| `lib/contracts/weekly.ts` | zod 契约 |
| `plugins/job-hunter/routes/weekly.ts` | `GET /api/weekly/review`（query 契约，roleId 可选），注册进 server.ts |
| `lib/retest.ts` | 补「离线同步」预置复测题（P0 贯穿考点），两问法：实现（评分先存哪/怎么去重）→ 证明（一次消费/推荐变化），判据来自真实源码证据 |
| `tests/weekly-review.test.mjs` | 4 条：空库口径/三项指标/周范围/自评守卫 |

三项指标口径（如实标注）：
1. **推荐后开始练习** = 本周已勾选/完成的推荐考点 / 岗位推荐考点数（need=1）。无曝光事件表，分母为近似口径，不冒充真实曝光转化率。
2. **到期复测完成率** = 本周到期且有作答的任务 / 本周到期任务。
3. **完成后通过率** = 本周到期且有效评分通过 / 本周有有效评分的任务。

## 二、完整闭环（真实执行，可复跑）

脚本 `scripts/verify-p2-continuity.mjs` → 结果 `data/p0-acceptance/p2-continuity-result.json`。

| 步骤 | 实测 |
|---|---|
| 首次漏答 → 建任务 | task `rt_mxhk0yelrbe8`；重复加入仍 1 条活动任务 |
| 标记已学 → 隔天到期 | markLearned ok |
| 换场景 | variant 0→1；题目从「手机断网时评分先存在哪…」变为「桌面怎么证明一次评分只被消费一次，而且推荐确实因此变了？」 |
| 独立作答 → 通过 | 任务 `state=verified`；同 submission 重放幂等 |
| 掌握状态更新 | 考点 `readiness_gaps.state = mastered` |
| 周回顾三项指标 | 推荐后开始 1/1；到期复测完成 1/1；完成复测通过 1/1 |

## 三、既有能力复核（未改动，回归确认）

- **续评**：评分失败答案已落库、同 submission 重评只一条记录（retest.saveAnswer/judgeAttempt 幂等）。
- **自评不改掌握**：`hasOpenTask` 守卫仍生效，清单勾选/复习自评只记学习行为；独立复测通过才清薄弱点（weekly-review 测试第 4 条）。
- **提醒直达 / 稍后 / 完成移除**：现有 autonomy 勿扰与去重逻辑、today-brief 复用（本轮未改，链路已在既有回归覆盖）。
- **任务归并**：移动端与桌面端对同一考点发的复测请求按统一考点 ID 归并（P0 e2e 已验任务 ID 不变）。

## 四、待验 / 边界

- **真实一周自然观察**：本环境无法跨越自然日期；隔天换场景为 round 递增的可控样例。需连续使用一周后复跑 `buildWeeklyReview()` 与 `verify-p2-continuity.mjs`，填入真实分子分母。
- **提醒点击埋点**：无「提醒点击 → 任务」的曝光/点击记录表，周报指标①用推荐考点集合近似分母；如需精确转化率，需新增埋点（本轮未做，如实标注）。
- **手机自评影响排期**：现有 reviewCard 自评只记学习行为，不改掌握（符合工单）；其影响排期部分沿用 FSRS 复习调度，本轮未单独量化。
