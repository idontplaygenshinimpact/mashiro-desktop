// 驾驶舱周回顾 UI 回归：P2 周回顾后端原本无前端入口——切到驾驶舱应拉取 /api/weekly/review 并渲染
// 三项指标（分子/分母/百分比，分母 0 显示 —）与已练/仍漏答/已验证记录入口。
import test from "node:test";
import assert from "node:assert/strict";
import { withPanel, tick } from "./panel-helper.mjs";

test("驾驶舱周回顾：三项指标 + 三类记录上屏，分母 0 不显示 0%", async () => {
  await withPanel(async ({ window }) => {
    const weekly = {
      ok: true,
      range: { fromDay: "2026-12-14", toDay: "2026-12-20", fromTs: 0, toTs: 1 },
      metrics: {
        startedAfterRecommendation: { numerator: 2, denominator: 4, percent: 50, basis: "岗位推荐考点近似口径" },
        dueRetestCompleted: { numerator: 1, denominator: 2, percent: 50, basis: "本周到期复测" },
        passedAmongCompleted: { numerator: 0, denominator: 0, percent: null, basis: "无有效评分" },
      },
      records: [
        { point: "防抖", display: "防抖", kind: "practiced", entry: "daily_action_log:防抖:2026-12-20" },
        { point: "离线同步", display: "离线同步", kind: "stillMissing", entry: "retest:rt_1" },
        { point: "事件循环", display: "事件循环", kind: "verified", entry: "retest:rt_2" },
      ],
      note: "真实记录汇总",
    };
    const weeklyCalls = [];
    window.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/api/weekly/review")) {
        weeklyCalls.push(u);
        return { ok: true, json: async () => weekly };
      }
      return {
        ok: true,
        json: async () => ({ ok: true, items: [], list: [], plan: { items: [] }, week: {}, weekSeries: [], report: {}, progress: {}, tasks: [] }),
      };
    };
    window.document.querySelector('.tab[data-tab="dashboard"]').click();
    await tick(100);
    assert.ok(weeklyCalls.length >= 1, "切到驾驶舱应请求周回顾接口");
    const box = window.document.getElementById("dashboard-weekly");
    assert.ok(box, "周回顾容器存在于驾驶舱");
    const text = box.textContent;
    assert.ok(text.includes("推荐后开始练习") && text.includes("2/4") && text.includes("50%"), "指标①分子分母百分比");
    assert.ok(text.includes("到期复测完成") && text.includes("1/2"), "指标②");
    assert.ok(text.includes("完成复测通过") && text.includes("0/0"), "指标③分母 0 保留 0/0");
    assert.ok(!text.includes("NaN") && !text.includes("undefined"), "不出现脏值");
    assert.ok(text.includes("已练 1") && text.includes("仍漏答 1") && text.includes("已验证 1"), "三类记录分组上屏");
    assert.ok(text.includes("retest:rt_1"), "记录入口可见");
  });
});
