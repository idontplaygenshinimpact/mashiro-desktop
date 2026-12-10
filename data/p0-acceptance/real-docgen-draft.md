# 真实模型生成草稿（离线同步考点）

# 手机离线评分与桌面推荐回流 · 学习文档草稿

## 1. 一句话定位

手机端在离线状态下对复习卡打分，评分以 `operationId + baseVersion` 幂等写入同步库；桌面端通过带游标的变更流把已确认评分回流到主库的学习事件与到期时间，并用 `challengeIdFromSource` 保证评分能匹配回推荐题目。

## 2. 核心实现

**评分先写哪、怎么去重：**
- 手机评分是 `ReviewOperation`：`operationId / cardId / baseVersion / rating(0-3) / occurredAt`（card-sync.ts）。
- 服务端用 zod 校验后写入变更流；`SyncChangeEntry` 显式区分 `kind: "publish" | "review"`，`seq + operationId` 是稳定去重凭据（card-sync.ts 注释）。
- 桌面回流侧幂等靠 `sync_consumed_reviews(card_id, version)` 唯一约束：**先写证据，再推进 `settings.sync_reflow_cursor`**（card-sync-reflow.ts 头注释）。
- 游标只前进：并发/乱序响应不得把已推进的游标写回（`advanceCursor`）。
- 匹配推荐：`challengeIdFromSource` 只取 `practice:` 后的稳定题目 ID，忽略 ` · 来源` 后缀——修复了“评分收到了、推荐却没变”的 bug（card-source.ts 注释）。
- 未匹配本地卡的评分只记待关联，不伪造学习证据。

## 3. 面试三层追问与参考答案

**Q1（实现）：离线评分重放多次，为什么不会重复记学习事件？**
A：每条评分有唯一 `operationId`，回流时以 `(card_id, version)` 写入 `sync_consumed_reviews` 唯一索引；重复拉取同一 seq 时插入冲突即跳过，事务内先写证据再推进游标，崩溃后重放也安全。

**Q2（边界）：如果评分对应的卡在桌面端不存在（未发布/已删）怎么办？**
A：不伪造学习证据，只记 `unlinked` 待关联；同时 `challengeIdFromSource` 兼容老格式（无后缀）、` | ` 分隔、全角空格，历史行读取时解析、无需回填。

**Q3（证明）：怎么证明“评分收到了、推荐却没变”这类 bug 不会复发？**
A：根因是消费端把 `practice:` 后整串当题目 ID。现在发布与解析共用 `sourceIdForChallenge` / `challengeIdFromSource` 两个互逆函数（“反向拼装：发布链路与测试共用，保证两端口径一致”），分隔符只认 `·`/`|`/全角空格，避免误伤含连字符的 ID；测试覆盖两种格式。

## 4. 关键源码证据

| 证据 | 位置 |
|---|---|
| `SyncChangeEntry`：`seq + operationId` 是稳定去重凭据 | lib/card-sync.ts（接口定义处注释） |
| `ReviewOperation` 结构（operationId/baseVersion/rating 0-3） | lib/card-sync.ts |
| `challengeIdFromSource` 解析稳定题目 ID、分隔符正则 `/\s*[·|]\s*|\u3000/` | lib/card-source.ts |
| `sourceIdForChallenge` 反向拼装保证两端口径一致 | lib/card-source.ts |
| 幂等契约：`sync_consumed_reviews(card_id, version)` 唯一、先写证据再推进游标 | lib/card-sync-reflow.ts 头注释 |
| 游标只前进、未匹配只记待关联 | lib/card-sync-reflow.ts 头注释 |
| 回流安全：仅 HTTPS 或本机 HTTP，token ≥32 字符 | lib/card-sync-reflow.ts `resolveSyncSource` |
| 服务端 zod 校验 Review（rating 0-3、baseVersion 正整数） | lib/card-sync-server.ts |

（注：给定源码为截取片段，行号未完整给出，以上以 file + 符号名定位。）