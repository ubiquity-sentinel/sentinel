import { type GitSha, isGitSha } from "../contracts/brands.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports.ts";
import type { ReviewTaskStatementV1 } from "../contracts/review-task-acceptance.ts";
import {
  allReservationsV1,
  findReservationV1,
} from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { hasPreservedIssueCandidateMarker } from "./issue-candidate-markers.ts";
import { candidatePreservationRef, reviewOperationKey } from "./keys.ts";
import { existingHeadContinuationShape } from "./loop-eligibility.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import type { LoopContextV1, RepairCycleDepsV1 } from "./loop-types.ts";
import { reviewAuthorizesMerge } from "./review-gate.ts";
import { latestCompletedReview } from "./review-round-cap.ts";

/** A prior controller could acknowledge custody without entering candidate review mode. */
export function acknowledgedIssueCandidate(
  context: LoopContextV1,
  record: WorkRecordV1,
): boolean {
  const descriptor = record.target.candidateState?.preserved;
  if (
    record.nextStep !== "work" || record.intent !== null ||
    record.wait !== null || descriptor == null ||
    !hasPreservedIssueCandidateMarker(record)
  ) return false;

  const producer = findReservationV1(
    context.snapshot,
    descriptor.operationKey.slice("impl:".length),
  );
  return producer !== undefined && producer.taskId === record.id &&
    sameRepositoryIdentity(producer.repository, record.repository) &&
    producer.head === descriptor.base &&
    producer.attempt === record.counters.attempts &&
    (producer.purpose === "implementation" || producer.purpose === "retry") &&
    producer.outcome === "submitted";
}

/** A saved admission for the exact PR-bound review an ordinary watcher resumes. */
function hasPendingReviewAdmission(
  context: LoopContextV1,
  record: WorkRecordV1,
  pr: number,
  head: GitSha,
): boolean {
  const { intent, wait, counters } = record;
  const round = counters.reviewRounds;
  const reservations = allReservationsV1(context.snapshot).filter((row) =>
    row.purpose === "review_request" && row.taskId === record.id &&
    sameRepositoryIdentity(row.repository, record.repository) &&
    row.head === head && row.outcome !== "confirmed_not_submitted"
  );

  if (intent?.kind === "review_request") {
    const matches = reservations.filter((row) =>
      (row.attempt === round || row.attempt === round + 1) &&
      intent.key === reviewOperationKey(pr, head, row.attempt) &&
      intent.requestId === row.id
    );
    return matches.length === 1;
  }
  if (
    record.nextStep !== "review" || round === 0 ||
    (wait?.reason !== "review_pending" && wait?.reason !== "review_quota")
  ) return false;
  return reservations.filter((row) =>
    row.attempt === round &&
    (row.outcome === "submitted" || row.outcome === "ambiguous")
  ).length === 1;
}

/**
 * The caller has observed the trusted PR, task, head ref and configured base.
 * An already published continuation may observe its exact existing journal or
 * carry a qualifying existing receipt through the old gates. Its native
 * commit readback only proves that published object. An unpublished candidate
 * still needs the ordinary durable object restore.
 */
export async function verifyMigrationCustody(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  pull: GitHubPullRequestV1 | null,
  head: GitSha,
  task: ReviewTaskStatementV1,
): Promise<boolean> {
  const descriptor = record.target.candidateState?.preserved;
  if (descriptor != null) {
    const ref = await candidatePreservationRef(
      record.repository,
      record.id,
      descriptor.operationKey,
    );
    if (
      descriptor.base !== record.target.base || descriptor.head !== head ||
      descriptor.ref !== ref
    ) return false;
    const preserved = await deps.github.readRef(ref);
    if (!preserved.ok || preserved.value?.sha !== head) return false;
  } else if (
    pull?.state === "open" && pull.base === record.target.base &&
    pull.head === head && pull.number === record.target.pr &&
    existingHeadContinuationShape(record)
  ) {
    if (
      !hasPendingReviewAdmission(context, record, pull.number, head) &&
      !reviewAuthorizesMerge(
        latestCompletedReview(context.snapshot, record),
        record,
        deps.github.reviewerIdentity,
        task,
      )
    ) return false;
    const tree = await deps.github.readCommitTree?.(head);
    return tree?.ok === true && isGitSha(tree.value);
  }
  const restored = await deps.github.issueCandidateReview?.restore(record);
  return restored?.ok === true;
}
