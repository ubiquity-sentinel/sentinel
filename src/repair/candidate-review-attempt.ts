import type { BudgetReservationV1 } from "../contracts/budget-reservation.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import type { IssueCandidateIntentV1 } from "../contracts/issue-candidate-review.ts";
import { findReservationV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { settleReviewCharge } from "./loop-accounting.ts";
import { candidateReviewDeferred } from "./loop-candidate-review-binding.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { loadSnapshot, persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";

type AttemptIdentity = Omit<IssueCandidateIntentV1, "phase">;

export function reservationRequest(intent: AttemptIdentity) {
  const { repository, taskId, head } = intent.binding;
  return {
    repository,
    taskId,
    head,
    attempt: intent.round,
    purpose: "review_request" as const,
  };
}

export function matchesReservation(
  charge: BudgetReservationV1 | undefined,
  intent: AttemptIdentity,
): charge is BudgetReservationV1 {
  const request = reservationRequest(intent);
  return charge !== undefined &&
    charge.id === intent.reservationId &&
    sameRepositoryIdentity(charge.repository, request.repository) &&
    charge.taskId === request.taskId && charge.head === request.head &&
    charge.attempt === request.attempt && charge.purpose === request.purpose &&
    charge.outcome !== "confirmed_not_submitted";
}

export function sameWork(
  context: LoopContextV1,
  record: WorkRecordV1,
): boolean {
  const current = context.snapshot.work.find((work) => work.id === record.id);
  return current !== undefined &&
    canonicalStringify(current) === canonicalStringify(record);
}

export function countCandidateRound(
  record: WorkRecordV1,
  round: number,
  now: number,
): WorkRecordV1 {
  return record.counters.reviewRounds >= round ? record : {
    ...record,
    updatedAt: now,
    counters: { ...record.counters, reviewRounds: round },
  };
}

export async function settleCandidateAttempt(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  attempt: AttemptIdentity,
  outcome: "submitted" | "ambiguous",
  allowAbsent = false,
): Promise<LoopContextV1 | StepResultV1> {
  const current = await loadSnapshot(deps, context.bounds);
  if (current === null) {
    return {
      kind: "state_error",
      detail: "candidate review accounting unavailable",
    };
  }
  if (!sameWork(current, record)) {
    return candidateReviewDeferred("candidate review work record changed");
  }
  const charge = findReservationV1(current.snapshot, attempt.reservationId);
  if (allowAbsent && charge === undefined) return current;
  if (!matchesReservation(charge, attempt)) {
    return candidateReviewDeferred("candidate review reservation mismatch");
  }
  if (
    charge.outcome === "reserved" ||
    (outcome === "submitted" && charge.outcome === "ambiguous")
  ) {
    const settled = await settleReviewCharge(deps, current, charge.id, outcome);
    if (settled.kind !== "progress") return settled;
    const fresh = await loadSnapshot(deps, context.bounds);
    if (fresh === null || !sameWork(fresh, record)) {
      return candidateReviewDeferred(
        "candidate review work changed during settlement",
      );
    }
    return fresh;
  }
  return current;
}

/** Finish the old slot before a new cursor can own a reservation. */
export async function accountRetiredCandidateAttempt(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  attempt: AttemptIdentity,
  outcome: "submitted" | "ambiguous",
  allowAbsent = false,
): Promise<StepResultV1 | null> {
  const previous = findReservationV1(context.snapshot, attempt.reservationId);
  const settled = await settleCandidateAttempt(
    deps,
    context,
    record,
    attempt,
    outcome,
    allowAbsent,
  );
  if ("kind" in settled) return settled;
  const charge = findReservationV1(settled.snapshot, attempt.reservationId);
  const accountingChanged = charge?.outcome !== previous?.outcome
    ? { kind: "progress" } as const
    : null;
  // A human landing can already be immutable when an owned result arrives.
  // Its exact reservation may still settle without rewriting the work row.
  if (charge === undefined || record.nextStep === "done") {
    return accountingChanged;
  }
  const counted = countCandidateRound(record, attempt.round, deps.clock.now());
  return counted === record
    ? accountingChanged
    : persistWork(deps, settled, counted, settled.head ?? undefined);
}
