// 驾驶舱安全块回归：显示哈希链完整性 + 近 7 天事件计数 + 最近事件（脱敏）
import test from "node:test";
import assert from "node:assert/strict";
import { withPanel, tick } from "./panel-helper.mjs";

test("驾驶舱安全与审计块：哈希链状态、事件计数与最近事件上屏", async () => {
  await withPanel(async ({ window }) => {
    const calls = [];
    window.fetch = async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("/api/security/report")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            windowDays: 7,
            total: 2,
            bySeverity: { info: 1, warn: 1, critical: 0 },
            byCategory: { tool: 1, egress: 1 },
            chain: { ok: true, total: 5 },
            recent: [
              { id: 2, ts: 1792180035163, category: "egress", severity: "warn", event: "egress.blocked", toolName: "llm", detail: "no-overseas 阻断 api.openai.com" },
              { id: 1, ts: 1792180000000, category: "tool", severity: "info", event: "tool.allow", toolName: "search_posts", detail: "" },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: true, items: [], list: [], plan: { items: [] }, week: {}, weekSeries: [], report: {}, progress: {}, tasks: [] }) };
    };
    window.document.querySelector('.tab[data-tab="dashboard"]').click();
    await tick(100);
    assert.ok(calls.some((u) => u.includes("/api/security/report")), "切到驾驶舱应请求安全报告");
    const box = window.document.getElementById("dashboard-security");
    assert.ok(box, "安全区块容器存在");
    const text = box.textContent;
    assert.ok(text.includes("安全与审计"), "标题上屏");
    assert.ok(text.includes("完整") && text.includes("5"), "哈希链完整性 + 条数");
    assert.ok(text.includes("egress.blocked") && text.includes("egress/egress.blocked"), "最近事件上屏");
    assert.ok(text.includes("警告") && text.includes("2"), "事件计数上屏");
    assert.ok(!text.includes("NaN") && !text.includes("undefined"), "无脏字面量");
  });
});
