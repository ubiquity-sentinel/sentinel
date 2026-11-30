/** Settle the exact enrolled merge before consuming its durable intent. */
import type { GitSha } from "../contracts/brands.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { privateGateMergeIntentReference } from "./keys.ts";
import { CHECK_POLL_MS } from "./loop-bounds.ts";
import { persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { mergedExactlyOnBase, mergedOffTipMessage } from "./merge-off-tip.ts";
import { clearIntent, markBlocked, setWait } from "./transitions.ts";

export async function settlePrivateGateLanding(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  mergeSha: GitSha | null,
): Promise<StepResultV1 | null> {
  const gate = deps.github.privateGate;
  const intent = record.intent;
  const { base, head, pr } = record.target;
  if (
    gate === undefined || intent?.kind !== "merge" || head === null ||
    pr === null
  ) {
    return null;
  }
  const reference = privateGateMergeIntentReference(intent.key, pr, head);
  if (reference === null) return null;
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
  if (gate.recordLanding === undefined || mergeSha === null) {
    return await wait();
  }
  try {
    const [parents, tree] = await Promise.all([
      deps.github.readCommitParents?.(mergeSha),
      deps.github.readCommitTree?.(mergeSha),
    ]);
    if (
      !parents?.ok || parents.value === null || !tree?.ok || tree.value === null
    ) {
      return await wait();
    }
    if (!mergedExactlyOnBase(parents.value, base, head)) {
      const now = deps.clock.now();
      return await persistWork(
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
    }
    const saved = await gate.recordLanding({
      reference,
      workId: record.id,
      pullNumber: pr,
      base,
      head,
      mergeSha,
      tree: tree.value,
    });
    return saved.ok ? null : await wait();
  } catch {
    return await wait();
  }
}
