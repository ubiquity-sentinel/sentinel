import type { GitSha } from "../contracts/brands.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { CI_PRE_REVIEW_PENDING_PREFIX } from "./ci-first-policy.ts";
import {
  hasBoundIssueCandidateReview,
  hasPreservedIssueCandidateMarker,
  isIssueCandidateMode,
  REVIEW_FIRST_MIGRATED_REF,
} from "./issue-candidate-markers.ts";
import { pullRequestIntentKey, pushIntentKey } from "./keys.ts";

export type ReviewFirstMigrationDecisionV1 =
  | {
    decision: "migrate";
    reason:
      | "legacy_ci_pending"
      | "legacy_ci_park"
      | "legacy_publication_wait"
      | "preserved_unpublished"
      | "rollback_ci_park";
  }
  | {
    decision: "leave";
    reason:
      | "ordinary_delivery"
      | "ordinary_review"
      | "owner_landing"
      | "completed"
      | "non_candidate"
      | "recorded_operation"
      | "already_reviewed"
      | "already_migrated"
      | "no_legacy_wait";
  };

export const LEGACY_REVIEW_PREFIX = "artifact:issue-review-first/v1/legacy-pr/";

export function hasReviewFirstEvidence(
  record: WorkRecordV1,
  ref: string,
): boolean {
  return record.evidence.some((item) =>
    item.kind === "review_receipt" && item.ref === ref
  );
}

export function isReviewFirstMigrated(record: WorkRecordV1): boolean {
  return hasReviewFirstEvidence(record, REVIEW_FIRST_MIGRATED_REF);
}

export function legacyReviewRef(record: WorkRecordV1): string {
  const { pr, base, head } = record.target;
  return LEGACY_REVIEW_PREFIX +
    [pr, record.counters.reviewRounds, base, head].join("/");
}

export function exactLegacyPublicationIntent(
  record: WorkRecordV1,
  head: GitSha,
): boolean {
  const intent = record.intent;
  if (intent?.kind !== "pull_request" && intent?.kind !== "push") return false;
  return intent.key ===
      (intent.kind === "pull_request"
        ? pullRequestIntentKey(head, record.target.retiredOwnPr)
        : pushIntentKey(head)) &&
    intent.branch === record.target.branch && intent.expectedHead === head &&
    intent.observedBase === record.target.base && intent.pr === null &&
    intent.requestId === null && intent.resultId === null;
}

/** Identify stored shapes before any issue, PR, branch or custody observation. */
export function classifyReviewFirstMigration(
  record: WorkRecordV1,
): ReviewFirstMigrationDecisionV1 {
  const { target, intent, nextStep, wait, blocker } = record;
  if (nextStep === "delivery") {
    return { decision: "leave", reason: "ordinary_delivery" };
  }
  if (nextStep === "review") {
    return { decision: "leave", reason: "ordinary_review" };
  }
  if (nextStep === "done") return { decision: "leave", reason: "completed" };
  if (record.ownerLanding !== undefined) {
    return { decision: "leave", reason: "owner_landing" };
  }
  if (
    record.source.kind !== "issue" || target.head === null ||
    target.head === target.base || target.branch === null
  ) return { decision: "leave", reason: "non_candidate" };
  if (target.selfMerge !== undefined || record.retiredPullClosure != null) {
    return { decision: "leave", reason: "recorded_operation" };
  }

  const ciPark = nextStep === "blocked" && target.pr !== null &&
    intent === null && blocker?.kind === "other" &&
    blocker.message.startsWith(CI_PRE_REVIEW_PENDING_PREFIX);
  if (isIssueCandidateMode(record) || isReviewFirstMigrated(record)) {
    return ciPark && !isIssueCandidateMode(record) &&
        !hasBoundIssueCandidateReview(record) &&
        hasReviewFirstEvidence(record, legacyReviewRef(record))
      ? { decision: "migrate", reason: "rollback_ci_park" }
      : { decision: "leave", reason: "already_migrated" };
  }

  const descriptor = target.candidateState?.preserved;
  const preservedWork = nextStep === "work" && intent === null &&
    (wait === null || (wait.reason === "unavailable" && wait.until !== null)) &&
    descriptor?.head === target.head && descriptor.base === target.base;
  const publishedHead = target.candidateState?.publishedHead;
  // A numbered publication with a different predecessor and the exact
  // preservation marker proves a successor independently of prior reviews.
  if (
    preservedWork && target.pr !== null && publishedHead != null &&
    publishedHead !== target.head && hasPreservedIssueCandidateMarker(record)
  ) return { decision: "migrate", reason: "preserved_unpublished" };

  if (
    record.counters.reviewRounds > 0 || hasBoundIssueCandidateReview(record)
  ) {
    return { decision: "leave", reason: "already_reviewed" };
  }
  if (preservedWork && target.pr === null) {
    return { decision: "migrate", reason: "preserved_unpublished" };
  }
  if (intent !== null) {
    return nextStep === "work" &&
        (wait === null ||
          (wait.reason === "unavailable" && wait.until !== null)) &&
        exactLegacyPublicationIntent(record, target.head)
      ? { decision: "migrate", reason: "legacy_publication_wait" }
      : { decision: "leave", reason: "recorded_operation" };
  }
  if (ciPark) return { decision: "migrate", reason: "legacy_ci_park" };
  if (
    nextStep === "work" && target.pr !== null && wait?.reason === "ci_pending"
  ) {
    return { decision: "migrate", reason: "legacy_ci_pending" };
  }
  return { decision: "leave", reason: "no_legacy_wait" };
}
