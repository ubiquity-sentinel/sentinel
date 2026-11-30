/** Protect the one detached review checkout shared by this target's native sessions. */
import { portError, portOk } from "../contracts/ports.ts";
import type { PreparedStructuredReviewV1 } from "../github/codex-reviewer.ts";
import { PREPARE_UNSETTLED_DETAIL } from "../github/reviewer-policy.ts";
import type {
  CodexReviewPrepareCapabilityV1,
  GitReviewSnapshotCaptureV1,
} from "../github/review-transport-contracts.ts";

export function shareCandidateReviewCheckout(
  source: GitReviewSnapshotCaptureV1,
  native: CodexReviewPrepareCapabilityV1,
) {
  let ordinaryOwners = 0;
  let candidateOwner = false;
  let waiting = false;
  const captured = new Set<string>();
  const listeners = new Set<() => void>();
  const available = () => {
    if (!waiting || candidateOwner || ordinaryOwners) return;
    waiting = false;
    for (const listener of listeners) listener();
  };
  const busy = () =>
    portError("unavailable", "independent review checkout is in use");
  const releaseOrdinary = () => {
    ordinaryOwners--;
    available();
  };
  const snapshot: GitReviewSnapshotCaptureV1 = {
    async capture(input) {
      if (candidateOwner) return busy();
      ordinaryOwners++;
      try {
        const result = await source.capture(input);
        if (result.ok) captured.add(result.value.digest);
        return result;
      } finally {
        releaseOrdinary();
      }
    },
  };
  const reviewer: CodexReviewPrepareCapabilityV1 = {
    async prepare(input) {
      // A candidate may have detached this checkout at another commit during
      // the gap between ordinary snapshot capture and session preparation.
      if (candidateOwner || !captured.has(input.snapshot.digest)) {
        return busy();
      }
      ordinaryOwners++;
      const prepared = await native.prepare(input);
      if (!prepared.ok) {
        if (prepared.error.detail !== PREPARE_UNSETTLED_DETAIL) {
          releaseOrdinary();
        }
        return prepared;
      }
      const session = prepared.value;
      let released = false;
      const owned: PreparedStructuredReviewV1 = {
        execution: session.execution,
        threadId: session.threadId,
        invocationId: session.invocationId,
        requestId: session.requestId,
        ownerRunId: session.ownerRunId,
        latestStartAt: session.latestStartAt,
        settleBy: session.settleBy,
        startAttempted: () => session.startAttempted(),
        start: () => session.start(),
        async close() {
          const outcome = await session.close();
          if (outcome.settled && !released) {
            released = true;
            releaseOrdinary();
          }
          return outcome;
        },
      };
      return portOk(owned);
    },
  };
  return {
    snapshot,
    reviewer,
    acquireCandidate(): (() => void) | null {
      if (candidateOwner || ordinaryOwners) {
        waiting = true;
        return null;
      }
      candidateOwner = true;
      captured.clear();
      let released = false;
      return () => {
        if (!released) {
          released = true;
          candidateOwner = false;
          available();
        }
      };
    },
    onAvailable(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
