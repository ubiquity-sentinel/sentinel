import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { isIssueCandidateHeld } from "./issue-candidate-markers.ts";
import { candidateBranch, pullRequestIntentKey } from "./keys.ts";
import { candidatePublicationProof } from "./loop-candidate-review-publication.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { persistWork } from "./loop-state.ts";
import { readReviewTaskStatement } from "./loop-task-context.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { markTerminalBlocked } from "./transitions.ts";

/**
 * Called only after reconciliation of a saved create proves no pull exists.
 * Park an included head and retire its obsolete create intent.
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
    intent.key !== pullRequestIntentKey(head, retiredOwnPr) ||
    intent.pr !== null || intent.requestId !== null || intent.resultId !== null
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
  const now = deps.clock.now();
  if (now >= deadline) {
    return {
      kind: "margin",
      detail: "candidate base observation crossed run deadline",
    };
  }
  let requalify = false;
  const persisted = await persistWork(
    deps,
    context,
    markTerminalBlocked(
      record,
      "other",
      "reviewed candidate is already included in the base",
      now,
    ),
    context.head ?? undefined,
    async () => {
      const task = await readReviewTaskStatement(deps, record);
      if (task === "read_failed") {
        return {
          kind: "deferred",
          detail:
            "candidate task observation unavailable during base inclusion",
        };
      }
      const { issueNumber, taskDigest } = proof.ready.binding;
      if (
        !task || typeof task === "string" || task.issueNumber !== issueNumber ||
        task.digest !== taskDigest
      ) {
        requalify = true;
        return {
          kind: "deferred",
          detail: "candidate task changed during base inclusion",
        };
      }
      if (deps.clock.now() >= deadline) {
        return {
          kind: "margin",
          detail: "candidate base observation crossed run deadline",
        };
      }
      return null;
    },
  );
  return requalify ? null : persisted;
}
