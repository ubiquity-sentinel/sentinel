import { type GitSha, isGitSha } from "../contracts/brands.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports.ts";
import { findReservationV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { hasPreservedIssueCandidateMarker } from "./issue-candidate-markers.ts";
import { candidatePreservationRef } from "./keys.ts";
import { existingHeadContinuationShape } from "./loop-eligibility.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";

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

/** Check the actual base tip independently of a lagging PR snapshot. */
export async function verifyMigrationBase(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  baseBranch: string,
  snapshotBase: GitSha,
): Promise<StepResultV1 | null> {
  const ref = `refs/heads/${baseBranch}`;
  const live = await deps.github.readRef(ref);
  if (!live.ok || live.value === null) {
    return {
      kind: "deferred",
      detail: "legacy pull request base observation unavailable",
    };
  }
  const tip = live.value.sha;
  if (tip === snapshotBase) return null;
  const ancestry = await deps.github.readCommitAncestry?.(
    snapshotBase,
    tip,
    context.bounds.runDeadline,
  );
  if (ancestry?.ok !== true || !ancestry.value) {
    return {
      kind: "deferred",
      detail: "legacy pull request base ancestry unavailable",
    };
  }
  const confirmed = await deps.github.readRef(ref);
  return confirmed.ok && confirmed.value?.sha === tip ? null : {
    kind: "deferred",
    detail: "legacy pull request base moved during observation",
  };
}

/**
 * An authenticated already-open PR can establish its exact published object.
 * Unpublished candidates still need the ordinary preservation ref and restore.
 */
export async function verifyMigrationCustody(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  pull: GitHubPullRequestV1 | null,
  head: GitSha,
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
    pull?.state === "open" && pull.head === head &&
    pull.number === record.target.pr && existingHeadContinuationShape(record)
  ) {
    const tree = await deps.github.readCommitTree?.(head);
    return tree?.ok === true && isGitSha(tree.value);
  }
  const restored = await deps.github.issueCandidateReview?.restore(record);
  return restored?.ok === true;
}
