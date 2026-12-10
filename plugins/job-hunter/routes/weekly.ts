// 周回顾域路由（P2）：三项有分母的闭环指标 + 已练/仍漏答/已验证记录入口。规则统计，不调模型。
import { withContract } from "#lib/routes/contract.mjs";
import { WeeklyReviewInput, WeeklyReviewOutput } from "#lib/contracts/weekly.mjs";
import * as weekly from "#lib/weekly-review.mjs";
import type { Router } from "#lib/routes/router.mjs";

export function registerWeeklyRoutes(router: Router): void {
  router.route("/api/weekly/review", "GET", withContract(
    (input) => weekly.buildWeeklyReview(input.roleId),
    { input: WeeklyReviewInput, output: WeeklyReviewOutput, src: "query" }
  ));
}
