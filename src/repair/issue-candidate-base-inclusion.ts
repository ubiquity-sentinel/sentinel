import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { routeIncludedCandidateToBaseSatisfaction } from "./candidate-base-satisfaction.ts";
import { isIssueCandidateHeld } from "./issue-candidate-markers.ts";
import { candidateBranch, pullRequestIntentKey } from "./keys.ts";
import { candidatePublicationProof } from "./loop-candidate-review-publication.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { readReviewTaskStatement } from "./loop-task-context.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";

/**
 * Called only after reconciliation of a saved create proves no pull exists.
 * Inclusion is an observation of the base, with independent task acceptance
 * delegated to the same native base-satisfaction path as any other candidate.
 */
export async function reconcileCandidateAlreadyOnBase(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<StepResultV1 | null> {
  const { intent, target } = record;
  const { base, head, branch, candidateState, retiredOwnPr } = target;
  if (
    record.source.kind !== "issue" || !isIssueCandidateHeld(record) ||
    !sameRepositoryIdentity(record.repository, config.repository) ||
    target.pr !== null || head === null || head === base ||
    branch !== candidateBranch(record.id) ||
    candidateState?.publishedHead !== head ||
    intent?.kind !== "pull_request" || intent.branch !== branch ||
    intent.expectedHead !== head || intent.observedBase !== base ||
    intent.key !== pullRequestIntentKey(head, retiredOwnPr)
  ) return null;

  const deadline = context.bounds.runDeadline;
  const baseRef = `refs/heads/${config.baseBranch}`;
  const first = await deps.github.readRef(baseRef);
  if (!first.ok || first.value?.ref !== baseRef) {
    return {
      kind: "deferred",
      detail: "candidate base observation unavailable",
    };
  }
  const tip = first.value.sha;
  if (tip === base) return null;
  if (tip !== head) {
    const ancestry = await deps.github.readCommitAncestry?.(
      head,
      tip,
      deadline,
    );
    if (!ancestry?.ok) {
      return {
        kind: "deferred",
        detail: "candidate base ancestry unavailable",
      };
    }
    if (!ancestry.value) return null;
  }

  const proof = await candidatePublicationProof(deps, context, record);
  if ("kind" in proof) {
    // A changed task can requalify the candidate through ordinary work after
    // the current create intent has been reconciled as absent.
    return proof.kind === "deferred" ? null : proof;
  }
  const branchRef = `refs/heads/${branch}`;
  const published = await deps.github.readRef(branchRef);
  if (
    !published.ok || published.value?.ref !== branchRef ||
    published.value.sha !== head
  ) {
    return {
      kind: "deferred",
      detail:
        "candidate publication branch unavailable during base observation",
    };
  }
  const confirmed = await deps.github.readRef(baseRef);
  if (
    !confirmed.ok || confirmed.value?.ref !== baseRef ||
    confirmed.value.sha !== tip
  ) {
    return {
      kind: "deferred",
      detail: "candidate base moved during inclusion observation",
    };
  }
  const task = await readReviewTaskStatement(deps, record);
  if (task === "read_failed") {
    return {
      kind: "deferred",
      detail: "candidate task observation unavailable during base inclusion",
    };
  }
  if (
    !task || typeof task === "string" || task.digest !== proof.input.task.digest
  ) {
    return null;
  }
  if (deps.clock.now() >= deadline) {
    return {
      kind: "margin",
      detail: "candidate base observation crossed run deadline",
    };
  }
  return await routeIncludedCandidateToBaseSatisfaction(
    deps,
    context,
    record,
    proof.ready,
    tip,
  );
}
