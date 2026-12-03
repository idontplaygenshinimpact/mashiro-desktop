// 演示模式护栏：预置评分必须明确标注，且只能走独立库（绝不污染个人备考库）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dbSrc = readFileSync(new URL("../lib/db.ts", import.meta.url), "utf8");
const routeSrc = readFileSync(new URL("../plugins/job-hunter/routes/retest.ts", import.meta.url), "utf8");
const retestSrc = readFileSync(new URL("../lib/retest.ts", import.meta.url), "utf8");
const panelSrc = readFileSync(new URL("../desktop/renderer/panel-readiness.js", import.meta.url), "utf8");

test("D1：演示模式走独立库（retest-demo.db），显式 MIANSHI_DB_PATH 优先级更高", () => {
  assert.match(dbSrc, /MIANSHI_DEMO_MODE === "1"/, "应识别演示开关");
  assert.match(dbSrc, /retest-demo\.db/, "演示模式应使用独立库文件");
  const idxDemo = dbSrc.indexOf('DEMO_MODE ? "retest-demo.db"');
  const idxOverride = dbSrc.indexOf("process.env.MIANSHI_DB_PATH");
  assert.ok(idxOverride < idxDemo, "显式 DB_PATH 必须优先于演示库（测试隔离不能被演示覆盖）");
});

test("D2：预置评分带 demo 标记，且不调用模型", () => {
  assert.match(routeSrc, /isDemoMode\(\)/, "路由应判定演示模式");
  assert.match(routeSrc, /judgeAttemptDemo/, "演示分支应走预置评分");
  assert.match(routeSrc, /demo: true/, "返回值必须带 demo:true（前端据此上屏）");
  assert.match(retestSrc, /【演示数据】/, "预置判词的 basis 必须自证是演示数据");
});

test("D3：前端把演示标记醒目呈现（不会被误认为真实成绩）", () => {
  assert.match(panelSrc, /演示数据：预置评分/, "弹窗徽标要标注演示模式");
  assert.match(panelSrc, /res\.demo/, "结果区要检测 demo 标记");
  assert.match(panelSrc, /未调用模型/, "结果区要写明未调用模型");
});

test("D4：演示开关只影响判分，不绕过幂等与事务写回", () => {
  assert.match(routeSrc, /getAttemptBySubmission\(input\.submissionId\)/, "演示模式也必须走幂等检查");
  assert.match(routeSrc, /gradeAttempt\(/, "演示结果也要走事务写回");
});
