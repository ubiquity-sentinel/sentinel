/** Settle the exact enrolled merge before consuming its durable intent. */
import type { GitSha } from "../contracts/brands.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports.ts";
import type { PrivateGateDeliveryPortV1 } from "../contracts/private-gate.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { privateGateMergeIntentReference } from "./keys.ts";
import { completeHumanMerge } from "./human-merge.ts";
import { CHECK_POLL_MS } from "./loop-bounds.ts";
import { persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { mergedOffTipMessage } from "./merge-off-tip.ts";
import { clearIntent, markBlocked, setWait } from "./transitions.ts";

export function privateGateLandingReference(record: WorkRecordV1) {
  const { pr, head } = record.target;
  return record.intent?.kind !== "merge" || pr === null || head === null
    ? null
    : privateGateMergeIntentReference(record.intent.key, pr, head);
}

/** Called only after an ordinary landing disposition has been saved. */
export async function publishPrivateGateOrdinaryLandingComment(
  gate: PrivateGateDeliveryPortV1 | undefined,
  record: WorkRecordV1,
  landedHead: GitSha,
): Promise<void> {
  const { pr, base, head } = record.target;
  if (pr === null || base === null) return;
  const reference = head === landedHead
    ? privateGateLandingReference(record)
    : null;
  try {
    await gate?.publishLandedComment?.({
      workId: record.id,
      pullNumber: pr,
      head: landedHead,
      base,
      ...(reference === null ? {} : { reference }),
    });
  } catch {
    // Comment availability does not change the ordinary landing disposition.
  }
}

export async function settlePrivateGateLanding(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  mergeSha: GitSha | null,
  observedPull?: GitHubPullRequestV1,
): Promise<StepResultV1 | null> {
  const reference = privateGateLandingReference(record);
  if (reference === null) return null;
  const gate = deps.github.privateGate;
  if (gate === undefined) return null;
  const { base, head, pr, branch } = record.target;
  const wait = () => {
    const now = deps.clock.now();
    return persistWork(
      deps,
      context,
      setWait(record, {
        reason: "unavailable",
        since: record.wait?.since ?? now,
        until: now + CHECK_POLL_MS,
      }, now),
    );
  };
  if (mergeSha === null || pr === null || head === null) {
    return await wait();
  }
  try {
    const read = observedPull === undefined
      ? await deps.github.readPullRequest(pr)
      : null;
    const pull = observedPull ?? (read?.ok ? read.value : null);
    if (
      pull === null || pull.number !== pr || pull.headRef !== branch ||
      pull.state !== "merged" || pull.mergeSha !== mergeSha
    ) return await wait();
    const actor = deps.github.publicationIdentity;
    if (
      pull.head !== head || (actor && pull.mergedBy && pull.mergedBy !== actor)
    ) {
      return await completeHumanMerge(deps, context, record, pull, mergeSha);
    }
    if (!actor || pull.mergedBy !== actor || gate.recordLanding === undefined) {
      return await wait();
    }
    const [parents, tree] = await Promise.all([
      deps.github.readCommitParents?.(mergeSha),
      deps.github.readCommitTree?.(mergeSha),
    ]);
    if (
      !parents?.ok || parents.value === null || !tree?.ok || tree.value === null
    ) return await wait();
    const saved = await gate.recordLanding({
      reference,
      workId: record.id,
      pullNumber: pr,
      base,
      head,
      mergeSha,
      tree: tree.value,
    }, { baseRef: pull.baseRef, parents: parents.value });
    if (!saved.ok) return await wait();
    if (saved.value === "other_destination") {
      return await completeHumanMerge(deps, context, record, pull, mergeSha);
    }
    if (saved.value === "off_tip") {
      const now = deps.clock.now();
      const blocked = await persistWork(
        deps,
        context,
        markBlocked(
          clearIntent(record, now),
          "other",
          mergedOffTipMessage({
            outcome: "merged_off_tip",
            head,
            mergeSha,
            parents: parents.value,
          }, base),
          now,
        ),
      );
      if (blocked.kind === "progress") {
        await publishPrivateGateOrdinaryLandingComment(gate, record, pull.head);
      }
      return blocked;
    }
    return null;
  } catch {
    return await wait();
  }
}
