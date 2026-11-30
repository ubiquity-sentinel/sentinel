import {
  issueCandidateAttemptKey,
  type IssueCandidateIntentV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import {
  expectExactKeys,
  expectNonEmptyString,
  expectPattern,
  expectRecord,
  fail,
} from "../contracts/validation.ts";
import {
  parseExecution,
  type ReviewJournalExecutionV1,
} from "./journal-metadata.ts";

export interface CandidateReviewOwnerRegistrationV1 {
  intent: IssueCandidateIntentV1;
  ownerRunId: string;
}

export interface CandidateReviewOwnerArmV1 {
  requestId: string;
  execution: ReviewJournalExecutionV1;
}

export interface CandidateReviewOwnerCustodyV1 {
  registerCandidateReview(
    input: CandidateReviewOwnerRegistrationV1,
  ): Promise<void>;
  armCandidateReview(input: CandidateReviewOwnerArmV1): Promise<void>;
  settledCandidateReview(input: { requestId: string }): Promise<void>;
}

function requestId(value: unknown): string {
  return expectPattern(
    value,
    "$.requestId",
    /^issue-review:[0-9a-f]{64}$/,
    "invalid_pattern",
    "expected candidate review request identity",
    77,
  );
}

export async function parseCandidateReviewOwnerRegistration(
  value: unknown,
): Promise<CandidateReviewOwnerRegistrationV1> {
  const obj = expectRecord(value, "$");
  expectExactKeys(obj, ["intent", "ownerRunId"], "$");
  const intent = parseIssueCandidateReviewRowV1(obj.intent);
  if (
    intent.phase !== "intent" ||
    requestId(intent.requestId) !==
      `issue-review:${await issueCandidateAttemptKey(intent)}`
  ) fail("$.intent", "invalid_lifecycle", "candidate review intent mismatch");
  return {
    intent,
    ownerRunId: expectNonEmptyString(obj.ownerRunId, "$.ownerRunId", 256),
  };
}

export function parseCandidateReviewOwnerArm(
  value: unknown,
): CandidateReviewOwnerArmV1 {
  const obj = expectRecord(value, "$");
  expectExactKeys(obj, ["requestId", "execution"], "$");
  return {
    requestId: requestId(obj.requestId),
    execution: parseExecution(obj.execution, "$.execution"),
  };
}

export function parseCandidateReviewOwnerSettled(
  value: unknown,
): { requestId: string } {
  const obj = expectRecord(value, "$");
  expectExactKeys(obj, ["requestId"], "$");
  return { requestId: requestId(obj.requestId) };
}
