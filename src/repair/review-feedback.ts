/** Shared correction prompt bounds for independently reviewed candidates. */
import type { ModelCorrectionFindingV1 } from "../contracts/ports-model.ts";
import { PRIVATE_GATE_CORRECTION_TAG } from "./ci-correction-policy.ts";

export const MAX_CORRECTION_FINDINGS = 8;
export const MAX_CORRECTION_FINDING_CHARS = 2_000;
export const MAX_CORRECTION_HISTORY_RECEIPTS = 3;

export type CorrectionFindingV1 = ModelCorrectionFindingV1;

type ReviewFeedbackFinding = Omit<CorrectionFindingV1, "origin"> & {
  resolved: boolean;
};

/** Latest review first, followed by earlier rejecting reviews. */
export function boundedCorrectionFindings(
  reviews: readonly (readonly ReviewFeedbackFinding[])[],
  ciFinding: CorrectionFindingV1 | null = null,
): CorrectionFindingV1[] {
  const seen = new Set<string>();
  const findings = ciFinding === null ? [] : [ciFinding];
  for (const review of reviews.slice(0, 1 + MAX_CORRECTION_HISTORY_RECEIPTS)) {
    for (const finding of review) {
      if (finding.resolved) continue;
      const message = finding.message.slice(0, MAX_CORRECTION_FINDING_CHARS);
      const key = `${finding.severity}\u0000${
        finding.path ?? ""
      }\u0000${message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        severity: finding.severity,
        path: finding.path,
        message,
      });
      if (findings.length >= MAX_CORRECTION_FINDINGS) return findings;
    }
  }
  return findings;
}

export function renderCorrectionFeedback(
  findings: readonly CorrectionFindingV1[],
): string {
  return "Unresolved findings of the review that rejected this candidate " +
    "(fix these in the current checkout):\n" +
    findings.map((finding) =>
      `- [${finding.severity}] ${finding.path ?? "(no file)"}: ${
        finding.origin === "private_gate" &&
          finding.message.startsWith(PRIVATE_GATE_CORRECTION_TAG)
          ? finding.message.slice(PRIVATE_GATE_CORRECTION_TAG.length)
          : finding.message
      }`
    ).join("\n");
}
