/** V1 work readers ignore opaque evidence references and honor indefinite manual waits. */
import { type GitSha, isGitSha, isSha256Hex } from "../contracts/brands.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";

const PREFIX = "artifact:issue-review-first/v1/";
export const REVIEW_FIRST_MIGRATED_REF = PREFIX + "migrated";
const PENDING = PREFIX + "preserving/";
const MODE = PREFIX + "candidate";
const ATTEMPT = PREFIX + "attempt/";
const CORRECTION = PREFIX + "correction/";

export function isIssueCandidateMode(record: WorkRecordV1): boolean {
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && e.ref === MODE
  );
}

/** No candidate review has started while the existing custody operation is pending. */
export function pendingIssueCandidatePreservation(
  record: WorkRecordV1,
): boolean {
  const intent = record.intent;
  if (
    intent?.kind !== "candidate_preservation" || !intent.requestId ||
    intent.expectedHead !== record.target.head ||
    intent.observedBase !== record.target.base
  ) return false;
  const ref = PENDING +
    [record.target.base, record.target.head, intent.requestId].join("/");
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && e.ref === ref
  );
}

/** Prior-controller acknowledgment leaves this opaque marker and the exact proof. */
export function hasPreservedIssueCandidateMarker(
  record: WorkRecordV1,
): boolean {
  const preserved = record.target.candidateState?.preserved;
  if (
    !preserved || record.target.base !== preserved.base ||
    record.target.head !== preserved.head ||
    !preserved.operationKey.startsWith("impl:")
  ) return false;
  const reservation = preserved.operationKey.slice("impl:".length);
  if (!isSha256Hex(reservation)) return false;
  const ref = PENDING + [preserved.base, preserved.head, reservation].join("/");
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && e.ref === ref
  );
}

export function isIssueCandidateHeld(record: WorkRecordV1): boolean {
  return record.nextStep === "work" && record.wait?.until === null &&
    ((isIssueCandidateMode(record) && record.wait.reason === "manual") ||
      (pendingIssueCandidatePreservation(record) &&
        record.wait.reason === "unavailable"));
}

/** Preserve the legacy historical recovery port's existing in-flight shape. */
export function candidateHoldReason(
  record: WorkRecordV1,
): "unavailable" | "manual" {
  return record.intent?.kind === "candidate_preservation"
    ? "unavailable"
    : "manual";
}

export function holdIssueCandidate(
  record: WorkRecordV1,
  now: number,
): WorkRecordV1 {
  const preserving = record.intent?.kind === "candidate_preservation" &&
    record.intent.requestId !== null;
  const refs = preserving
    ? [
      PENDING +
      [record.target.base, record.target.head, record.intent!.requestId].join(
        "/",
      ),
    ]
    : [MODE, REVIEW_FIRST_MIGRATED_REF];
  const prior = preserving ? clearIssueCandidateMode(record) : record;
  const evidence = prior.evidence.filter((e) =>
    e.kind !== "review_receipt" ||
    (!e.ref.startsWith(PENDING) &&
      (!preserving || e.ref !== REVIEW_FIRST_MIGRATED_REF))
  );
  for (const ref of refs) {
    if (!evidence.some((e) => e.kind === "review_receipt" && e.ref === ref)) {
      evidence.push({ kind: "review_receipt", ref });
    }
  }
  const reason = candidateHoldReason(record);
  const since = record.wait?.reason === reason ? record.wait.since : now;
  return {
    ...record,
    evidence,
    nextStep: "work",
    blocker: null,
    wait: { reason, since, until: null },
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

/** Native review was paid for this exact candidate; a mechanical refresh needs its own review. */
export function hasBoundIssueCandidateReview(
  record: Pick<WorkRecordV1, "evidence">,
): boolean {
  return record.evidence.some((e) =>
    e.kind === "review_receipt" &&
    /^artifact:issue-review-first\/v1\/bound\/[0-9a-f]{64}\/[0-9a-f]{64}\/[1-9][0-9]*$/
      .test(e.ref)
  );
}

/** Restricted maintenance proxies may return a refusing function for unknown members. */
export function issueReviewFirstEnabled(deps: {
  issueReviewFirst?: boolean;
  state: {
    issueCandidateReviews?:
      import("../contracts/issue-candidate-review.ts").IssueCandidateReviewStoreV1;
  };
  github: {
    issueCandidateReview?:
      import("../contracts/issue-candidate-review.ts").IssueCandidateReviewPortV1;
  };
}): boolean {
  return deps.issueReviewFirst === true ||
    typeof deps.state.issueCandidateReviews?.read === "function" ||
    typeof deps.github.issueCandidateReview?.run === "function";
}

/** Only a successful preservation acknowledgment begins work under the new reader. */
export function afterIssueCandidatePreservation(
  prior: WorkRecordV1,
  acknowledged: WorkRecordV1,
  now: number,
): WorkRecordV1 {
  return pendingIssueCandidatePreservation(prior)
    ? holdIssueCandidate(acknowledged, now)
    : acknowledged;
}
