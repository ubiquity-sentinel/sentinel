import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import type {
  IssueCandidateDeadV2,
  IssueCandidateIntentV1,
  IssueCandidateReadyV1,
  IssueCandidateRunningV1,
} from "../contracts/issue-candidate-review.ts";
import {
  allReservationsV1,
  type RepairStateSnapshotV1,
} from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  accountRetiredCandidateAttempt,
  matchesReservation,
  sameWork,
} from "./candidate-review-attempt.ts";
import { candidateReviewAttempt } from "./issue-candidate-markers.ts";
import { OPERATION_MARGIN_MS } from "./loop-bounds.ts";
import {
  candidateReviewDeferred,
  type CandidateReviewInput,
  nativeCandidateCompletion,
  readCandidateAttemptPhase,
} from "./loop-candidate-review-binding.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { loadSnapshot } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";

type AttemptAddress = Pick<
  CandidateReviewInput,
  "key" | "attemptKey" | "store" | "port"
>;
type AttemptObservation = IssueCandidateReadyV1 | StepResultV1;

function pendingCharge(snapshot: RepairStateSnapshotV1, record: WorkRecordV1) {
  const cursor = candidateReviewAttempt(record);
  if (cursor === null) return null;
  const matches = allReservationsV1(snapshot).filter((row) =>
    sameRepositoryIdentity(row.repository, record.repository) &&
    row.taskId === record.id && row.attempt === cursor.round &&
    row.purpose === "review_request"
  );
  if (matches.length !== 1) return null;
  const [charge] = matches;
  return charge.outcome === "reserved" ||
      (charge.outcome === "ambiguous" &&
        record.counters.reviewRounds < cursor.round)
    ? { cursor, charge }
    : null;
}

/** Scope maintenance to a single known unsettled native reservation. */
export function candidateChargeNeedsReconciliation(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
): boolean {
  return pendingCharge(snapshot, record) !== null;
}

/** Late settlement has always been best-effort for shared state failures. */
function pendingChargeResult(result: StepResultV1 | null): StepResultV1 | null {
  return result?.kind === "progress" ||
      (result?.kind === "state_error" && result.scope === "row") ||
      (result?.kind === "deferred" && result.reason !== undefined)
    ? result
    : null;
}

/** A late durable result remains accountable after work is closed or landed. */
export async function reconcilePendingCandidateCharge(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1 | null> {
  const pending = pendingCharge(context.snapshot, record);
  const store = deps.state.issueCandidateReviews;
  if (pending === null || store === undefined) return null;
  const { cursor, charge } = pending;
  const read = <P extends "ready" | "dead" | "running" | "intent">(phase: P) =>
    readCandidateAttemptPhase(
      store,
      record.repository,
      cursor.key,
      cursor.attemptKey,
      phase,
    );
  const ownsCharge = (attempt: Omit<IssueCandidateIntentV1, "phase">) =>
    attempt.binding.issueNumber === record.related.issueNumber &&
    matchesReservation(charge, attempt);
  const settle = async (
    attempt: Omit<IssueCandidateIntentV1, "phase">,
    outcome: "submitted" | "ambiguous",
  ) => {
    if (!ownsCharge(attempt)) return null;
    const result = await accountRetiredCandidateAttempt(
      deps,
      context,
      record,
      attempt,
      outcome,
    );
    return pendingChargeResult(result);
  };
  const settleReady = async (ready: IssueCandidateReadyV1) =>
    await nativeCandidateCompletion(ready)
      ? await settle(ready, "submitted")
      : null;

  const ready = await read("ready");
  if (ready !== null) {
    return ready.kind === "issue_candidate_review"
      ? settleReady(ready)
      : ready.kind === "state_error"
      ? ready
      : null;
  }
  const dead = await read("dead");
  if (dead !== null) {
    return dead.kind === "issue_candidate_review"
      ? settle(dead, "ambiguous")
      : dead.kind === "state_error"
      ? dead
      : null;
  }
  const port = deps.github.issueCandidateReview;
  const deadline = context.bounds.runDeadline - OPERATION_MARGIN_MS;
  const retired = record.nextStep === "blocked" || record.nextStep === "done";
  if (!port || deps.clock.now() >= deadline || (!retired && !port.recover)) {
    return null;
  }
  const running = await read("running");
  if (running?.kind === "state_error") return running;
  if (
    running !== null &&
    (running.kind !== "issue_candidate_review" || !ownsCharge(running))
  ) return null;
  if (retired) {
    // Closed work will never revisit its native review step. Recover only
    // the reservation it already owns, without opening another attempt.
    const attempt = running ?? await read("intent");
    if (attempt?.kind === "state_error") return attempt;
    if (attempt?.kind !== "issue_candidate_review" || !ownsCharge(attempt)) {
      return null;
    }
    const observed = await reconcileCandidateAttempt(
      deps,
      context,
      record,
      { ...cursor, store, port },
      attempt,
    );
    if (observed.kind === "issue_candidate_review") {
      return settleReady(observed);
    }
    if (observed.kind !== "progress") return pendingChargeResult(observed);
    const sealed = await read("dead");
    if (sealed?.kind === "state_error") return sealed;
    return sealed?.kind === "issue_candidate_review"
      ? await settle(sealed, "ambiguous") ?? observed
      : observed;
  }
  if (running === null || !port.recover || port.owns?.(running.requestId)) {
    return null;
  }
  await port.recover({ running, deadline }).catch(() => undefined);
  const retained = await read("ready");
  return retained?.kind === "issue_candidate_review"
    ? settleReady(retained)
    : retained?.kind === "state_error"
    ? retained
    : null;
}

/**
 * Reconcile the old running attempt (or an expired intent with no native
 * claim). The sidecar CAS makes terminal evidence and ready bytes exclusive.
 */
export async function reconcileCandidateAttempt(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  address: AttemptAddress,
  attempt: IssueCandidateIntentV1 | IssueCandidateRunningV1,
): Promise<AttemptObservation> {
  const { key, attemptKey, port, store } = address;
  if (port.owns?.(attempt.requestId)) {
    return candidateReviewDeferred(
      "candidate native review is still owned by this run",
    );
  }
  const deadline = context.bounds.runDeadline - OPERATION_MARGIN_MS;
  if (deps.clock.now() >= deadline) {
    return candidateReviewDeferred(
      "candidate review recovery crossed run bounds",
    );
  }
  const running = attempt.phase === "running" ? attempt : null;
  const readReady = () =>
    readCandidateAttemptPhase(
      store,
      record.repository,
      key,
      attemptKey,
      "ready",
    );
  if (running !== null && port.recover !== undefined) {
    await port.recover({ running, deadline }).catch(() => undefined);
  }
  const recovered = await readReady();
  if (recovered !== null) return recovered;

  const settleBy = attempt.attempt?.settleBy;
  if (settleBy === undefined) {
    return candidateReviewDeferred(
      "candidate review has no recorded settle deadline",
    );
  }
  if (deps.clock.now() < settleBy) {
    return candidateReviewDeferred(
      "candidate native review awaits its settle deadline",
    );
  }
  if (running !== null) {
    const owner = await port.ownerStatus?.(running, deadline);
    if (!owner?.ok || owner.value !== "ended") {
      return candidateReviewDeferred(
        "candidate review owner settlement is unproved",
      );
    }
  }

  // A foreign owner can finish while its lifecycle is being observed.
  // Prefer a newly durable result, and never infer absence from a failed GET.
  const lateReady = await readReady();
  if (lateReady !== null) return lateReady;
  const current = await loadSnapshot(deps, context.bounds);
  if (
    current === null || !sameWork(current, record) ||
    deps.clock.now() >= deadline || port.owns?.(attempt.requestId)
  ) {
    return candidateReviewDeferred(
      "candidate review terminal observation changed",
    );
  }
  const { binding, reservationId, requestId, round, requestedAt } = attempt;
  const runningDigest = running === null
    ? null
    : await canonicalStringifySha256(running);
  if (deps.clock.now() >= deadline || port.owns?.(requestId)) {
    return candidateReviewDeferred(
      "candidate review terminal observation changed",
    );
  }
  const dead: IssueCandidateDeadV2 = {
    version: "v2",
    kind: "issue_candidate_review",
    phase: "dead",
    binding,
    reservationId,
    requestId,
    round,
    requestedAt,
    attempt: attempt.attempt,
    deadAt: deps.clock.now(),
    runningDigest,
    reason: "settle_deadline_expired",
  };
  const saved = await store.append(dead);
  const proved = await readCandidateAttemptPhase(
    store,
    record.repository,
    key,
    attemptKey,
    "dead",
  );
  if (
    proved?.kind === "issue_candidate_review" && (
      canonicalStringify(proved) === canonicalStringify(dead) ||
      (proved.runningDigest === dead.runningDigest &&
        proved.reservationId === dead.reservationId &&
        proved.round === dead.round)
    )
  ) return { kind: "progress" };
  const raced = await readReady();
  if (raced !== null) return raced;
  if (proved !== null && proved.kind !== "issue_candidate_review") {
    return proved;
  }
  return !saved.ok || saved.value === "ambiguous"
    ? candidateReviewDeferred("candidate review terminal write is unconfirmed")
    : candidateReviewDeferred(
      "candidate review terminal identity is unavailable",
    );
}

/** A task edit cannot discard the attempt still named by the work cursor. */
export async function reconcileOutgoingCandidateAttempt(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  input: CandidateReviewInput,
): Promise<StepResultV1 | null> {
  const cursor = candidateReviewAttempt(record);
  if (
    cursor === null || (cursor.key === input.key &&
      cursor.attemptKey === input.attemptKey)
  ) return null;
  const address = { ...cursor, store: input.store, port: input.port };
  const read = <P extends "ready" | "dead" | "running" | "intent">(phase: P) =>
    readCandidateAttemptPhase(
      input.store,
      record.repository,
      cursor.key,
      cursor.attemptKey,
      phase,
    );
  const matchesWork = (
    row: Pick<IssueCandidateIntentV1, "binding" | "round">,
  ) =>
    row.binding.taskId === record.id &&
    row.binding.issueNumber === record.related.issueNumber &&
    row.round === cursor.round;
  const accountReady = async (ready: IssueCandidateReadyV1) =>
    !matchesWork(ready) || !await nativeCandidateCompletion(ready)
      ? candidateReviewDeferred("outgoing candidate verdict identity mismatch")
      : await accountRetiredCandidateAttempt(
        deps,
        context,
        record,
        ready,
        "submitted",
      );

  const ready = await read("ready");
  if (ready !== null) {
    return ready.kind === "issue_candidate_review"
      ? accountReady(ready)
      : ready;
  }
  const dead = await read("dead");
  if (dead !== null) {
    if (dead.kind !== "issue_candidate_review") return dead;
    return matchesWork(dead)
      ? accountRetiredCandidateAttempt(
        deps,
        context,
        record,
        dead,
        "ambiguous",
        dead.runningDigest === null,
      )
      : candidateReviewDeferred(
        "outgoing candidate terminal identity mismatch",
      );
  }
  const running = await read("running");
  if (running !== null && running.kind !== "issue_candidate_review") {
    return running;
  }
  const attempt = running ?? await read("intent");
  if (attempt === null) {
    // A cursor can be claimed before any durable intent or admission exists.
    return null;
  }
  if (attempt.kind !== "issue_candidate_review") return attempt;
  if (!matchesWork(attempt)) {
    return candidateReviewDeferred(
      "outgoing candidate attempt identity mismatch",
    );
  }
  const observed = await reconcileCandidateAttempt(
    deps,
    context,
    record,
    address,
    attempt,
  );
  return observed.kind === "issue_candidate_review"
    ? accountReady(observed)
    : observed;
}
