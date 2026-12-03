// M4 端到端验证：对运行中的同步服务复现五项关键行为
// 用法：先启动服务（见 docs/数据闭环 HTTPS 章节），再 node scripts/verify-card-sync-m4.mjs
// 不依赖真机——用 HTTPS 客户端直连，凭据从环境变量读（不写死）。
import assert from "node:assert/strict";

const base = process.env.MIANSHI_CARD_SYNC_URL || "https://127.0.0.1:8911";
const token = process.env.MIANSHI_CARD_SYNC_TOKEN || "";
if (!token) throw new Error("请设置 MIANSHI_CARD_SYNC_TOKEN");
const cardId = `verify_${Date.now().toString(36)}`;
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
const req = async (path, body, opts = {}) => {
  const r = await fetch(new URL(path, base), {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
    ...opts,
  });
  return { status: r.status, body: await r.json() };
};

console.log("[M4] 服务健康检查");
const health = await fetch(new URL("/api/health", base), { signal: AbortSignal.timeout(5000) });
assert.equal(health.status, 200);

console.log("[M4] ① 发布 + 增量拉取");
const card = { id: cardId, question: "复测样题：Promise.all 失败后其余任务是否继续？", answer: "会继续；需 allSettled 收集全部结果", sourceId: "practice:verify_001" };
const pub = await req("/api/sync/cards", card);
assert.equal(pub.status, 200, JSON.stringify(pub.body));
const pulled = await req("/api/sync/cards?after=0&limit=100");
assert.equal(pulled.status, 200);
const found = pulled.body.cards.find((c) => c.id === cardId);
assert.ok(found, "增量拉取应包含新卡");
assert.equal(found.version, 1);
assert.equal(found.sourceId, card.sourceId);
console.log("  卡片", cardId, "版本", found.version, "游标", pulled.body.cursor);

console.log("[M4] ② 重复发布幂等（ID/版本不变）");
const pub2 = await req("/api/sync/cards", card);
assert.equal(pub2.status, 200);
assert.equal(pub2.body.card.id, found.id);
assert.equal(pub2.body.card.version, found.version, "重复发布不推进版本");
const pull2 = await req("/api/sync/cards?after=0&limit=100");
assert.equal(pull2.body.cards.filter((c) => c.id === cardId).length, 1, "增量流中仍只有一条");

console.log("[M4] ③ 重复提交只写一次（同 operationId）");
const op = { operationId: `op_${cardId}`, cardId, baseVersion: 1, rating: 3, occurredAt: Date.now() };
const r1 = await req("/api/sync/reviews", op);
assert.equal(r1.status, 200, JSON.stringify(r1.body));
const r2 = await req("/api/sync/reviews", op); // 模拟"服务端已写入但客户端没收到响应"
assert.equal(r2.status, 200);
assert.equal(r2.body.sequence, r1.body.sequence, "同一操作返回相同 sequence（未重复写入）");
console.log("  评分 sequence", r1.body.sequence);

console.log("[M4] ④ 旧版本冲突（409）");
// 先合法地再评一次，把版本推进到 2；然后用 baseVersion=1（旧版本）提交 → 409
const op2 = { ...op, operationId: `op_2_${cardId}`, baseVersion: 2, rating: 1 };
const advanced = await req("/api/sync/reviews", op2);
assert.equal(advanced.status, 200, JSON.stringify(advanced.body));
const stale = { ...op, operationId: `op_stale_${cardId}`, baseVersion: 1, rating: 2 };
const conflict = await req("/api/sync/reviews", stale);
assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
assert.ok(conflict.body.card, "冲突响应应带最新卡供客户端合并");

console.log("[M4] ⑤ 重启后读回（需重启服务后单独执行下一条命令）");
console.log("  当前卡状态：", JSON.stringify((await req("/api/sync/cards?after=0&limit=100")).body.cards.find((c) => c.id === cardId)));
console.log("[M4] ✅ 五项接口验证完成（重启与备份另见 ⑤）");
console.log("完成标记：" + cardId);
