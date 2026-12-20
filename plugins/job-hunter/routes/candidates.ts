// 岗位缺口候选题域路由（P1）
// 链路：岗位缺口 → 候选问题（来源/原句/判据）→ 查看依据 → 纳入练习 → 作答 → 结果写回原考点
import { withContract } from "#lib/routes/contract.mjs";
import {
  CandidateGenerateInput, CandidateGenerateOutput,
  CandidateGenerateFromGapsInput,
  CandidateListInput, CandidateListOutput,
  CandidateAdoptInput, CandidateAdoptOutput,
  CandidateWriteBackInput, CandidateWriteBackOutput,
} from "#lib/contracts/candidates.mjs";
import * as candidates from "#lib/question-candidates.mjs";
import type { Router } from "#lib/routes/router.mjs";

export function registerCandidateRoutes(router: Router): void {
  router.route("/api/candidates/generate", "POST", withContract(
    (input) => {
      let created = 0, reused = 0;
      const out = [];
      for (const item of input.items) {
        const r = candidates.upsertCandidate(item);
        if (!r.ok) continue;
        if (r.reused) reused += 1; else created += 1;
        if (r.candidate) out.push(r.candidate);
      }
      return { ok: true, created, reused, candidates: out };
    },
    { input: CandidateGenerateInput, output: CandidateGenerateOutput }
  ));

  router.route("/api/candidates/generate-from-gaps", "POST", withContract(
    (input) => candidates.generateCandidatesFromGaps(input.roleId),
    { input: CandidateGenerateFromGapsInput, output: CandidateGenerateOutput }
  ));

  router.route("/api/candidates/list", "GET", withContract(
    (input) => ({ ok: true, candidates: candidates.listCandidates(input.roleId, input.point) }),
    { input: CandidateListInput, output: CandidateListOutput, src: "query" }
  ));

  router.route("/api/candidates/adopt", "POST", withContract(
    (input) => candidates.adoptToPractice(input.candidateId),
    { input: CandidateAdoptInput, output: CandidateAdoptOutput }
  ));

  router.route("/api/candidates/write-back", "POST", withContract(
    (input) => candidates.writeBackToGap(input.roleId, input.point, input.passed),
    { input: CandidateWriteBackInput, output: CandidateWriteBackOutput }
  ));
}
