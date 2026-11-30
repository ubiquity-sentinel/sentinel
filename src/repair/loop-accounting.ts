import { rowStateError } from "./loop-types.ts";
/** Repair loop internals: accounting. */
import {
  findReservationV1,
  type RepairStateSnapshotV1,
} from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { hasTakeoverCustody } from "../github/existing-pr-takeover-provenance.ts";
import { reviewCheckoutBusyProofRef } from "../github/reviewer-policy.ts";
import { candidateBranch, reviewOperationKey } from "./keys.ts";
import { cooldownProofRef, runBoundsProofRef } from "./loop-bounds.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { loadSnapshot, persistTransition, persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  RunBoundsV1,
  StepResultV1,
} from "./loop-types.ts";
import { clearIntent, countReviewRound, markBlocked } from "./transitions.ts";

export async function settleAndBlock(
  deps: RepairCycleDepsV1,
  reservationId: string,
  outcome: "submitted" | "ambiguous",
  record: WorkRecordV1,
  message: string,
  now: number,
): Promise<WorkRecordV1 | { kind: "state_error"; detail: string }> {
  // Settlement is done before the record moves: an uncertain start must be
  // charged (ambiguous) before the task is blocked for authoritative
  // disposition; a proven completed run settles as submitted.
  const settled = await deps.budget.settleModelStart({
    id: reservationId,
    outcome,
    proofRef: null,
  });
  if (settled.status !== "settled" && settled.status !== "idempotent") {
    // Keep the implementation intent pending so the next cycle reconciles
    // this same charge before writing a terminal blocker or attempt memory.
    return { kind: "state_error", detail: "budget settlement failed" };
  }
  return markBlocked(record, "other", message, now);
}

/**
 * Persist a record transition after a settlement write: the settlement moved
 * the authoritative head, so the exact new state is reread first and the
 * transition is applied against it (never a stale CAS reapply).
 */
export async function persistAfterSettlement(
  deps: RepairCycleDepsV1,
  bounds: RunBoundsV1,
  mutate: (draft: RepairStateSnapshotV1) => void,
): Promise<StepResultV1> {
  const fresh = await loadSnapshot(deps, bounds);
  if (fresh === null) {
    return { kind: "state_error", detail: "repair state unavailable" };
  }
  return persistTransition(deps, fresh, mutate);
}

/** Classify the exact evidence for an already-settled ordinary review refund. */
export function refundedReviewIntentStatus(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
): "none" | "unproved" | "proved" {
  const intent = record.intent;
  if (intent?.kind !== "review_request" || intent.requestId === null) {
    return "none";
  }
  const charge = findReservationV1(snapshot, intent.requestId);
  if (charge?.outcome !== "confirmed_not_submitted") return "none";

  const { pr, head, base } = record.target;
  const branch = hasTakeoverCustody(record)
    ? record.target.branch
    : candidateBranch(record.id);
  if (
    pr === null || head === null || branch === null || intent.pr !== pr ||
    intent.branch !== branch || intent.expectedHead !== head ||
    intent.observedBase !== base || intent.resultId !== null ||
    charge.purpose !== "review_request" || charge.taskId !== record.id ||
    !sameRepositoryIdentity(charge.repository, record.repository) ||
    charge.head !== head ||
    charge.attempt !== record.counters.reviewRounds + 1 ||
    intent.key !== reviewOperationKey(pr, head, charge.attempt) ||
    (charge.proofRef !== runBoundsProofRef(charge.id) &&
      charge.proofRef !== cooldownProofRef(charge.id) &&
      charge.proofRef !== reviewCheckoutBusyProofRef(charge.id))
  ) return "unproved";
  return "proved";
}

/** Finish an ordinary review refund whose charge was already settled. */
export async function reconcileRefundedReviewIntent(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1 | null> {
  const status = refundedReviewIntentStatus(context.snapshot, record);
  if (status === "none") return null;
  if (status === "unproved") {
    return {
      kind: "deferred",
      detail: "refunded review intent identity unproved",
    };
  }

  // Observe only the already-settled charge. The compare-and-swap clears this
  // exact intent and advances its ordinal together, once across restarts.
  const now = deps.clock.now();
  const cleared = countReviewRound(clearIntent(record, now), now);
  const saved = await persistWork(deps, context, cleared);
  return saved.kind === "progress" ? { ...saved, yield: true } : saved;
}

/**
 * Durable settlement of one review admission. "ambiguous" preserves the
 * charge for a lost/uncertain response; "submitted" records the confirmed
 * invocation; "confirmed_not_submitted" refunds a start that is provably
 * never submitted and requires the restricted run-bound proof ref. An
 * already-charged terminal outcome is idempotent in effect and never adds a
 * second charge; a contradictory terminal outcome stops safely.
 */
export async function settleReviewCharge(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  reservationId: string,
  outcome: "submitted" | "ambiguous" | "confirmed_not_submitted",
  proofRef: string | null = null,
): Promise<StepResultV1> {
  const settled = await deps.budget.settleModelStart({
    id: reservationId,
    outcome,
    proofRef,
  });
  if (settled.status === "settled" || settled.status === "idempotent") {
    return { kind: "progress" };
  }
  if (settled.status === "invalid") {
    // A contradictory terminal outcome: reconcile the exact reservation
    // before deciding. An already charged (submitted/ambiguous) reservation
    // preserves the charge; anything else fails closed.
    const read = await loadSnapshot(deps, context.bounds);
    if (read === null) {
      return { kind: "state_error", detail: "repair state unavailable" };
    }
    const existing = findReservationV1(read.snapshot, reservationId);
    if (
      existing !== undefined &&
      (existing.outcome === "submitted" || existing.outcome === "ambiguous")
    ) {
      return { kind: "progress" };
    }
    return rowStateError(
      "review charge contradiction",
      "review_first_accounting",
    );
  }
  return { kind: "state_error", detail: "review budget settlement failed" };
}
