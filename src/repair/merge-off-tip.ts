/**
 * Repair loop internals: a merge is booked only on exactly its reviewed base.
 *
 * GitHub's merge API guards only the head, and branch rules no longer gate a
 * merge (owner directive 2026-10-24), so a base that moved between the review
 * and the merge makes the merged tree one no CI ran on (live 2026-10-24:
 * Passport PRs 154 and 171). A merge commit is the reviewed tree only when
 * its parents are exactly [reviewed base, reviewed head]; a squash commit
 * (#331, `src/contracts/target-delivery.ts`) only when its single parent is
 * the reviewed base and its tree is exactly the reviewed head's tree. The
 * port refuses a moved base before the call (`base_mismatch`) and reports any
 * other landing as `merged_off_tip`.
 */
import type { GitSha } from "../contracts/brands.ts";
import type { MergeOutcomeV1, PortResultV1 } from "../contracts/ports.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { isNativeQueueTarget } from "../github/native-queue-guard.ts";
import {
  QUEUE_MODE_CEILING,
  QUEUE_PROOF_ACTIVATED,
} from "../github/queue-runtime-policy.ts";
import type { RepairCycleDepsV1 } from "./loop-types.ts";

/** Park message prefix of a merge that landed off its reviewed base. */
export const MERGED_OFF_TIP_PREFIX = "the merge landed off its reviewed base: ";

type OffTipOutcome = Extract<MergeOutcomeV1, { outcome: "merged_off_tip" }>;

/**
 * Whether a merge observed on `repository` may be the native queue's own
 * merge, which has the queue's parents and keeps its own proof: only on a
 * native queue target while the queue can merge or its delivery proof is
 * activated. With both off (the shipped configuration) Sentinel merges there
 * through the REST path like anywhere else, so the parents are checked
 * (stage-1 review, 2026-10-25: a lost response after an off-tip merge was
 * otherwise booked).
 */
export function queueMayHaveMerged(
  repository: WorkRecordV1["repository"],
): boolean {
  return isNativeQueueTarget(repository) &&
    (QUEUE_MODE_CEILING !== "off" || QUEUE_PROOF_ACTIVATED);
}

/** True only for a merge commit on exactly [base, head]. */
export function mergedExactlyOnBase(
  parents: readonly GitSha[],
  base: GitSha,
  head: GitSha,
): boolean {
  return parents.length === 2 && parents[0] === base && parents[1] === head;
}

/** The commit reads a landing proof needs. */
export interface MergeLandingReadsV1 {
  readonly parents: (sha: GitSha) => Promise<PortResultV1<GitSha[] | null>>;
  readonly tree?: (sha: GitSha) => Promise<PortResultV1<GitSha | null>>;
  readonly requireTree?: true;
  readonly requireMergeParents?: true;
}

/**
 * How one merge commit landed: `exact` on the reviewed tree (a merge commit on
 * exactly [base, head], or a squash commit on exactly [base] whose tree is
 * the head's tree), `off_tip` with its parents otherwise, and `unavailable`
 * when a needed commit cannot be read (never booked unproven). A
 * single-parent commit is never exact without the tree capability.
 */
export async function mergeLanding(
  reads: MergeLandingReadsV1,
  mergeSha: GitSha,
  base: GitSha,
  head: GitSha,
): Promise<
  | { readonly kind: "exact" }
  | { readonly kind: "off_tip"; readonly parents: GitSha[] }
  | "unavailable"
> {
  let parents;
  try {
    parents = await reads.parents(mergeSha);
  } catch {
    return "unavailable";
  }
  if (!parents.ok || parents.value === null) return "unavailable";
  const listed = parents.value;
  const pairMatches = mergedExactlyOnBase(listed, base, head);
  if (pairMatches && reads.requireTree !== true) return { kind: "exact" };
  const offTip = { kind: "off_tip" as const, parents: listed };
  if (
    !pairMatches &&
    (reads.requireMergeParents === true || listed.length !== 1 ||
      listed[0] !== base)
  ) {
    return offTip;
  }
  if (reads.tree === undefined) {
    return reads.requireTree === true ? "unavailable" : offTip;
  }
  let merged;
  let reviewed;
  try {
    merged = await reads.tree(mergeSha);
    reviewed = await reads.tree(head);
  } catch {
    return "unavailable";
  }
  if (
    !merged.ok || !reviewed.ok || merged.value === null ||
    reviewed.value === null
  ) return "unavailable";
  return merged.value === reviewed.value ? { kind: "exact" } : offTip;
}

/** The fixed park message naming the merge, its parents and the expected pair. */
export function mergedOffTipMessage(
  outcome: OffTipOutcome,
  base: GitSha,
): string {
  if (mergedExactlyOnBase(outcome.parents, base, outcome.head)) {
    return `${MERGED_OFF_TIP_PREFIX}merge ${outcome.mergeSha} has the reviewed parents and a different tree`;
  }
  return `${MERGED_OFF_TIP_PREFIX}merge ${outcome.mergeSha} has parents ${
    outcome.parents.join(",") || "none"
  }, not ${base},${outcome.head}`;
}

/**
 * How a pull request the loop observed merged (merge-intent reconciliation)
 * landed: the bookable `merged` outcome on exactly [reviewed base, head], the
 * `merged_off_tip` outcome otherwise, or `unavailable` when the merge commit
 * cannot be read (a bounded wait). Unenrolled native queue landings and
 * unenrolled hosts without commit reads keep their original handling.
 */
export async function observedMergeLanding(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  head: GitSha,
  mergeSha: GitSha,
): Promise<MergeOutcomeV1 | "unavailable"> {
  const merged: MergeOutcomeV1 = { outcome: "merged", head, mergeSha };
  const read = deps.github.readCommitParents;
  const enrolled = deps.github.privateGate !== undefined;
  if (
    !enrolled && (read === undefined || queueMayHaveMerged(record.repository))
  ) {
    return merged;
  }
  if (read === undefined) return "unavailable";
  const tree = deps.github.readCommitTree;
  const landing = await mergeLanding(
    {
      parents: (sha) => read.call(deps.github, sha),
      ...(tree === undefined
        ? {}
        : { tree: (sha: GitSha) => tree.call(deps.github, sha) }),
      // The native merge proved the immutable reviewed head has the tested
      // gate tree before issuing its expected-head merge.
      ...(enrolled ? { requireTree: true } : {}),
    },
    mergeSha,
    record.target.base,
    head,
  );
  if (landing === "unavailable") return "unavailable";
  return landing.kind === "exact"
    ? merged
    : { outcome: "merged_off_tip", head, mergeSha, parents: landing.parents };
}
