/** V1 work readers ignore opaque evidence references and honor indefinite manual waits. */
import { type GitSha, isGitSha, isSha256Hex } from "../contracts/brands.ts";
import { MaxItems } from "../contracts/validation.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";

const PREFIX = "artifact:issue-review-first/v1/";
export const REVIEW_FIRST_MIGRATED_REF = PREFIX + "migrated";
const PENDING = PREFIX + "preserving/";
const MODE = PREFIX + "candidate";
const ATTEMPT = PREFIX + "attempt/";
const CORRECTION = PREFIX + "correction/";
const V2 = "artifact:issue-review-first/v2/";
const MODE_V2 = V2 + "candidate";
const ATTEMPT_V2 = V2 + "attempt/";
const CORRECTION_V2 = V2 + "correction/";

/** All review-first phases leave opaque references that the V1 reader preserves. */
export function hasReviewFirstMarker(
  record: Pick<WorkRecordV1, "evidence">,
): boolean {
  return record.evidence.some(({ kind, ref }) =>
    kind === "review_receipt" && (ref.startsWith(PREFIX) || ref.startsWith(V2))
  );
}

/** Check the actual proposed evidence after the marker writers have deduplicated it. */
export function issueCandidateEvidenceOverCapacity(
  record: Pick<WorkRecordV1, "evidence">,
): boolean {
  return record.evidence.length > MaxItems.evidenceRefs &&
    hasReviewFirstMarker(record);
}

/** Reserve space for both preservation and its acknowledged review hold. */
export function issueCandidateStartEvidenceOverCapacity(
  record: WorkRecordV1,
  now: number,
): boolean {
  return issueCandidateEvidenceOverCapacity(holdIssueCandidate({
    ...record,
    intent: null,
    evidence: issueCandidateHoldEvidence(record, true),
  }, now));
}

function hasV2Mode(record: WorkRecordV1): boolean {
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && e.ref === MODE_V2
  );
}

export function isIssueCandidateMode(record: WorkRecordV1): boolean {
  return record.evidence.some((e) =>
    e.kind === "review_receipt" && (e.ref === MODE || e.ref === MODE_V2)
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

function issueCandidateHoldEvidence(
  record: WorkRecordV1,
  preserving: boolean,
): WorkRecordV1["evidence"] {
  const prior = preserving ? clearIssueCandidateMode(record) : record;
  return prior.evidence.filter((e) =>
    e.kind !== "review_receipt" ||
    (!e.ref.startsWith(PENDING) &&
      (!preserving || e.ref !== REVIEW_FIRST_MIGRATED_REF))
  );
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
    : [hasV2Mode(record) ? MODE_V2 : MODE, REVIEW_FIRST_MIGRATED_REF];
  const evidence = issueCandidateHoldEvidence(record, preserving);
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
      (e.ref !== MODE && e.ref !== MODE_V2 && !e.ref.startsWith(CORRECTION) &&
        !e.ref.startsWith(CORRECTION_V2) &&
        !e.ref.startsWith(ATTEMPT) && !e.ref.startsWith(ATTEMPT_V2))
    ),
  };
}

interface CandidateCorrectionAnchor {
  key: string;
  attemptKey: string;
  head: GitSha;
  base: GitSha;
  feedbackDigest: string;
}

export function candidateCorrectionAnchor(
  record: WorkRecordV1,
): CandidateCorrectionAnchor | null {
  if (!isIssueCandidateMode(record)) return null;
  const refs = record.evidence.filter((e) =>
    e.kind === "review_receipt" &&
    (e.ref.startsWith(CORRECTION) || e.ref.startsWith(CORRECTION_V2))
  );
  if (refs.length !== 1) return null;
  const ref = refs[0]!.ref;
  const modern = ref.startsWith(CORRECTION_V2);
  const parts = ref.slice((modern ? CORRECTION_V2 : CORRECTION).length).split(
    "/",
  );
  const attemptKey = modern ? parts.shift() : parts[0];
  const [key, base, head, feedbackDigest] = parts;
  if (
    parts.length !== 4 || !isSha256Hex(attemptKey) || !isSha256Hex(key) ||
    !isGitSha(base) ||
    !isGitSha(head) || !isSha256Hex(feedbackDigest) ||
    record.target.base !== base || record.target.head !== head
  ) return null;
  return { key, attemptKey, head, base, feedbackDigest };
}

export function markCandidateCorrection(
  record: WorkRecordV1,
  input: Omit<CandidateCorrectionAnchor, "attemptKey"> & {
    attemptKey?: string;
  },
  now: number,
): WorkRecordV1 {
  const held = holdIssueCandidate(record, now);
  const evidence = held.evidence.filter((e) =>
    e.kind !== "review_receipt" ||
    (!e.ref.startsWith(CORRECTION) && !e.ref.startsWith(CORRECTION_V2))
  );
  evidence.push({
    kind: "review_receipt",
    ref:
      (input.attemptKey ? CORRECTION_V2 + input.attemptKey + "/" : CORRECTION) +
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
      e.kind !== "review_receipt" ||
      (!e.ref.startsWith(CORRECTION) && !e.ref.startsWith(CORRECTION_V2))
    ),
  };
}

export function candidateReviewAttempt(
  record: WorkRecordV1,
):
  | { key: string; attemptKey: string; round: number; highestRound: number }
  | null {
  if (!isIssueCandidateMode(record)) return null;
  const refs = record.evidence.filter((e) =>
    e.kind === "review_receipt" &&
    (e.ref.startsWith(ATTEMPT) || e.ref.startsWith(ATTEMPT_V2))
  );
  if (refs.length !== 1) return null;
  const ref = refs[0]!.ref;
  const modern = ref.startsWith(ATTEMPT_V2);
  const parts = ref.slice((modern ? ATTEMPT_V2 : ATTEMPT).length).split("/");
  const attemptKey = modern ? parts.shift() : parts[0];
  const [key, roundText, highText] = parts;
  if (
    parts.length !== 3 || !isSha256Hex(key) || !isSha256Hex(attemptKey) ||
    !/^[1-9][0-9]*$/.test(roundText) || !/^[1-9][0-9]*$/.test(highText)
  ) return null;
  const round = Number(roundText), highestRound = Number(highText);
  return Number.isSafeInteger(round) && Number.isSafeInteger(highestRound) &&
      highestRound >= round
    ? { key, attemptKey, round, highestRound }
    : null;
}

export function markCandidateReviewAttempt(
  record: WorkRecordV1,
  input: { key: string; attemptKey?: string; round: number },
  now: number,
): WorkRecordV1 {
  const held = holdIssueCandidate(record, now);
  const highestRound = Math.max(
    input.round,
    candidateReviewAttempt(held)?.highestRound ?? 0,
  );
  const modern = input.attemptKey !== undefined || hasV2Mode(held);
  const evidence = held.evidence.filter((e) =>
    e.kind !== "review_receipt" ||
    (e.ref !== MODE && e.ref !== MODE_V2 && !e.ref.startsWith(ATTEMPT) &&
      !e.ref.startsWith(ATTEMPT_V2))
  );
  const address = modern
    ? ATTEMPT_V2 + (input.attemptKey ?? input.key) + "/"
    : ATTEMPT;
  evidence.push({ kind: "review_receipt", ref: modern ? MODE_V2 : MODE }, {
    kind: "review_receipt",
    ref: address + [input.key, input.round, highestRound].join("/"),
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
