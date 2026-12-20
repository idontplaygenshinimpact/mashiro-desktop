# Mashiro 备考教练 · P1 岗位缺口产出可练题 · 验收记录

2026-12-10 · WorkBuddy 实施与自测 · 对应工单：[Mashiro 实施工单 P1] · 样例：[data/p0-acceptance](../data/p0-acceptance)

口径：本轮新增能力为真实实现 + 自动化验证；真实面经抓取依赖 cookie/网络，本轮用「有相关面经」的模拟采集结果（含真实链接形状/原句/考点）走通全链，不冒充已实际抓取。人工判分样本为构造标注，误判如实记录。

## 一、实现（新增能力）

| 文件 | 内容 |
|---|---|
| `lib/db.ts` | v14 迁移：`question_candidates` 表（role_id/point/question/source_type/source_url/source_quote/reason/criteria_json/status/dedupe_key UNIQUE/adopted_challenge_id）+ 索引 |
| `lib/question-candidates.ts` | 核心：`upsertCandidate`（dedupe_key 幂等、重复采集追加出处、判据更完整者胜）、`listCandidates`、`adoptToPractice`（复用题库 challenges）、`writeBackToGap`（写回 readiness_gaps）、`checkJudging`（复用 scoring-rubric 判分）、`normalizePoint`（中英别名归并） |
| `lib/contracts/candidates.ts` | zod 契约 5 组（upsert/generate/list/adopt/write-back） |
| `plugins/job-hunter/routes/candidates.ts` | 5 条路由，注册进 server.ts |
| `desktop/renderer/panel-readiness.js` | 就绪度面板新增「💡 岗位候选题」区块：来源标注（面经/题库/项目证据/AI 拟写）、相关原句、纳入理由、判据、出处链接、待核对标记、「纳入练习」按钮（幂等、深链到题目） |

## 二、三组输入（真实执行，可复跑）

脚本 `scripts/verify-p1-candidates.mjs` → 结果 `data/p0-acceptance/p1-candidates-result.json`。

| 场景 | 结果 |
|---|---|
| ① 有相关面经 | 候选题 status=ready，带来源链接、原句「一面：讲讲宏任务微任务执行顺序…」、纳入理由、2 条判据 |
| ② 重复采集 | reused=true、同一 ID、两处出处都保留（nowcoder + juejin） |
| ③ 无相关面经 | 题库补题（bank、ready）；项目场景 AI 拟写（status=pending、aiWritten=true）待核对 |

相似问法归到同一考点：`手写防抖 debounce` 与 `防抖` 归一化后同一键，两条问法都保留、各自出处不丢（回归第 4 条）。

判据不足的题 status=pending，采纳接口拒绝并返回人话错误「待核对，不能采纳为可评分练习」（路由回归第 2 条）。

## 三、完整闭环

候选题 → 查看依据（原句/理由/判据/出处）→ 纳入练习（生成 `challengeId: cand_qc_*`）→ 作答 → 结果写回原岗位考点（`readiness_gaps.state` 更新为 mastered/weak）。采纳与写回均幂等（回归第 5 条 + 路由第 1 条）。

## 四、人工标注判分（5 例，记录实际误判）

用共享 `judgeAnswer`（人工审过的 accept/contradict + 通用规则）判：完整答案、漏答、关键词堆砌、等价正确答法、证据不足。结果 `data/p0-acceptance/candidate-judging-samples.json`。

| 样本 | 预期 | 实际 | 是否误判 |
|---|---|---|---|
| 完整答案 | pass | pass | 否 |
| 等价正确答法（microtask/macrotask 中英写法） | pass | fail（partial，命中 1/3） | **是（已修复）** |
| 漏答 | fail | fail | 否 |
| 关键词堆砌 | fail | pass | **是（已修复）** |
| 证据不足 | fail | fail | 否 |

两类误判在初版验收中被发现，随后于 2026-12-20 修复，复测后 5 例全部符合预期（误判数 2 → 0，见 `data/p0-acceptance/p1-candidates-result.json`）：
- **修复一（中英等价）**：`lib/scoring-rubric.ts` 新增 `TECH_SYNONYMS` / `canonicalizeTech`，在通用兜底 `coversPoint` 里对答案与判据做双向归一（microtask↔微任务、debounce↔防抖 等）。**只改通用兜底路径，不动已人工审过的 AUDITED_RUBRICS**。
- **修复二（关键词堆砌）**：新增 `isKeywordDump`，答案只有短术语、无解释性连接词/动词时，即使字面全中也不判 pass，降为 partial 并给出人话理由。

## 五、回归与门禁

新增回归：`tests/question-candidates.test.mjs`（6 条：三组输入/幂等/归并/采纳写回/判分）、`tests/candidate-routes.test.mjs`（2 条：路由闭环/待核对拒绝）、`tests/scoring-rubric-synonyms.test.mjs`（5 条：同义词归一/等价答法/关键词堆砌/人工判据不受影响/coversPoint）。面板测试 `readiness-panel-render.test.mjs` 更新请求计数（8→9，新增候选题请求）并加候选题上屏断言。

全量门禁见 `data/p0-acceptance/logs/final-gates3.log`（lint/typecheck/typecheck:desktop 全 0，1588 单元 + 40 集成全绿，0 失败/0 跳过）。

## 六、待验 / 边界

- 真实面经抓取（牛客/掘金 cookie、联网）：本轮用模拟采集结果，未实际抓取。
- Electron GUI 里候选题区块的实际点击体验：面板渲染由 jsdom 测试覆盖，真窗口截图待补。
- 判分误判已修复；同义词表目前覆盖常见前端术语，小众术语的中英等价仍可能漏判，遇到具体误判再按同样方式补表。
