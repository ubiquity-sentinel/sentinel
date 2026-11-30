/** Protect the one detached review checkout shared by this target's native sessions. */
import { portOk } from "../contracts/ports.ts";
import type { PreparedStructuredReviewV1 } from "../github/codex-reviewer.ts";
import {
  PREPARE_UNSETTLED_DETAIL,
  reviewCheckoutBusyRefusal,
} from "../github/reviewer-policy.ts";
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
  const releaseOrdinary = () => {
    ordinaryOwners--;
    available();
  };
  const holdOrdinary = () => {
    ordinaryOwners++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseOrdinary();
      }
    };
  };
  const snapshot: GitReviewSnapshotCaptureV1 = {
    async capture(input) {
      if (candidateOwner) return reviewCheckoutBusyRefusal();
      ordinaryOwners++;
      try {
        const result = await source.capture(input);
        if (result.ok) captured.add(result.value.digest);
        return result;
      } finally {
        releaseOrdinary();
      }
    },
    acquirePreparation(digest) {
      if (candidateOwner || !captured.has(digest)) return null;
      return holdOrdinary();
    },
  };
  const reviewer: CodexReviewPrepareCapabilityV1 = {
    async prepare(input) {
      // A candidate may have detached this checkout at another commit during
      // the gap between ordinary snapshot capture and session preparation.
      if (candidateOwner || !captured.has(input.snapshot.digest)) {
        return reviewCheckoutBusyRefusal();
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
    acquireOrdinary(): Disposable | null {
      if (candidateOwner) {
        waiting = true;
        return null;
      }
      return { [Symbol.dispose]: holdOrdinary() };
    },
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
