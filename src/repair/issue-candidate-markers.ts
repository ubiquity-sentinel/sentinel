/** V1 work readers ignore opaque evidence references and honor indefinite manual waits. */
import { type GitSha, isGitSha, isSha256Hex } from "../contracts/brands.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";

const PREFIX = "artifact:issue-review-first/v1/";
export const REVIEW_FIRST_MIGRATED_REF = PREFIX + "migrated";
const MODE = PREFIX + "candidate";
const ATTEMPT = PREFIX + "attempt/";
const CORRECTION = PREFIX + "correction/";

export function isIssueCandidateMode(record: WorkRecordV1): boolean {
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && e.ref === MODE
  );
}

export function isIssueCandidateHeld(record: WorkRecordV1): boolean {
  return record.nextStep === "work" && record.wait?.reason === "manual" &&
    record.wait.until === null && isIssueCandidateMode(record);
}

export function holdIssueCandidate(
  record: WorkRecordV1,
  now: number,
): WorkRecordV1 {
  const evidence = [...record.evidence];
  for (const ref of [MODE, REVIEW_FIRST_MIGRATED_REF]) {
    if (!evidence.some((e) => e.kind === "review_receipt" && e.ref === ref)) {
      evidence.push({ kind: "review_receipt", ref });
    }
  }
  const since = record.wait?.reason === "manual" ? record.wait.since : now;
  return {
    ...record,
    evidence,
    nextStep: "work",
    blocker: null,
    wait: { reason: "manual", since, until: null },
    updatedAt: now,
  };
}

export function clearIssueCandidateMode(record: WorkRecordV1): WorkRecordV1 {
  return {
    ...record,
    evidence: record.evidence.filter((e) =>
      e.kind !== "review_receipt" ||
      (e.ref !== MODE && !e.ref.startsWith(CORRECTION) &&
        !e.ref.startsWith(ATTEMPT))
    ),
  };
}

interface CandidateCorrectionAnchor {
  key: string;
  head: GitSha;
  base: GitSha;
  feedbackDigest: string;
}

export function candidateCorrectionAnchor(
  record: WorkRecordV1,
): CandidateCorrectionAnchor | null {
  if (!isIssueCandidateMode(record)) return null;
  const refs = record.evidence.filter((e) =>
    e.kind === "review_receipt" && e.ref.startsWith(CORRECTION)
  );
  if (refs.length !== 1) return null;
  const parts = refs[0]!.ref.slice(CORRECTION.length).split("/");
  const [key, base, head, feedbackDigest] = parts;
  if (
    parts.length !== 4 || !isSha256Hex(key) || !isGitSha(base) ||
    !isGitSha(head) || !isSha256Hex(feedbackDigest) ||
    record.target.base !== base || record.target.head !== head
  ) return null;
  return { key, head, base, feedbackDigest };
}

export function markCandidateCorrection(
  record: WorkRecordV1,
  input: CandidateCorrectionAnchor,
  now: number,
): WorkRecordV1 {
  const held = holdIssueCandidate(record, now);
  const evidence = held.evidence.filter((e) =>
    e.kind !== "review_receipt" || !e.ref.startsWith(CORRECTION)
  );
  evidence.push({
    kind: "review_receipt",
    ref: CORRECTION +
      [input.key, input.base, input.head, input.feedbackDigest].join("/"),
  });
  return { ...held, evidence };
}

export function clearCandidateCorrection(
  record: WorkRecordV1,
  now: number,
): WorkRecordV1 {
  const held = holdIssueCandidate(record, now);
  return {
    ...held,
    evidence: held.evidence.filter((e) =>
      e.kind !== "review_receipt" || !e.ref.startsWith(CORRECTION)
    ),
  };
}

export function candidateReviewAttempt(
  record: WorkRecordV1,
): { key: string; round: number; highestRound: number } | null {
  if (!isIssueCandidateMode(record)) return null;
  const refs = record.evidence.filter((e) =>
    e.kind === "review_receipt" && e.ref.startsWith(ATTEMPT)
  );
  if (refs.length !== 1) return null;
  const match = /^([0-9a-f]{64})\/([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(
    refs[0]!.ref.slice(ATTEMPT.length),
  );
  if (!match) return null;
  const round = Number(match[2]);
  const highestRound = Number(match[3]);
  return Number.isSafeInteger(round) && Number.isSafeInteger(highestRound) &&
      highestRound >= round
    ? { key: match[1]!, round, highestRound }
    : null;
}

export function markCandidateReviewAttempt(
  record: WorkRecordV1,
  input: { key: string; round: number },
  now: number,
): WorkRecordV1 {
  const held = holdIssueCandidate(record, now);
  const evidence = held.evidence.filter((e) =>
    e.kind !== "review_receipt" || !e.ref.startsWith(ATTEMPT)
  );
  evidence.push({
    kind: "review_receipt",
    ref: ATTEMPT +
      [
        input.key,
        input.round,
        Math.max(input.round, candidateReviewAttempt(held)?.highestRound ?? 0),
      ].join("/"),
  });
  return { ...held, evidence };
}
