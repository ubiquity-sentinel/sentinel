/**
 * Repair loop internals: routing a reviewed candidate's failed checks.
 *
 * A reviewed issue head whose checks fail is attributed against the base it
 * was reviewed against (see `ci-rejection.ts`). A candidate-caused failure
 * with a review round left returns the record to `work`: the next
 * implementation runs under the ordinary charged, monotonic admission, and only
 * after the attribution is re-derived from live check runs at that moment. A
 * red base never spends a round on a head that can still be corrected: the
 * record re-observes in a bounded wait (a later base move refreshes it as
 * usual). A head that can never be corrected (spent rounds, an undescribed
 * candidate, no exact publication) keeps the exact generation-76 terminal block
 * whatever the base shows, so a red development branch can never park it at
 * delivery and turn every base move into another charged review round.
 * Unproven attribution keeps a terminal block too.
 *
 * Check evidence stays in memory and in the correction request. The durable
 * record holds the ordinary lifecycle step, wait or blocker. Hosted writers
 * can also record the closed wait cause through the existing opt-in gate.
 */
import { ownBaseRed } from "./base-repair.ts";
import type { GitHubCheckV1 } from "../contracts/ports.ts";
import type { ModelCorrectionFindingV1 } from "../contracts/ports-model.ts";
import type {
  PrivateGateDecisionV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  attributeFailedChecks,
  baseRepairFindingOpen,
  ciCorrectable,
  ciCorrectionFinding,
  ciCorrectionRouteOpen,
  type CiDispositionV1,
  failedChecks,
  readCiChecks,
  unattributedDetail,
} from "./ci-rejection.ts";
import { RED_BASE_RECHECK_MS } from "./ci-first-policy.ts";
import { CHECK_POLL_MS } from "./loop-bounds.ts";
import { selectMergeGateChecksV1 } from "./merge-gate-checks.ts";
import {
  headAcceptedByReview,
  headTaskAcceptanceMissing,
} from "./loop-review-records.ts";
import { legacyCutoff } from "./loop-review-round-cap.ts";
import {
  currentMergeReviewReceipt,
  privateGateCorrectionFinding,
  readPrivateGateSubject,
} from "./private-gate-delivery.ts";
import {
  evaluatePrivateGate,
  privateGateTargetCheckState,
} from "./private-gate-target-checks.ts";
import { reviewAuthorizesMerge } from "./review-gate.ts";
import { persistWork } from "./loop-state.ts";
import { BASE_RED_WAIT_CAUSE, causedWait } from "./loop-wait-cause.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import {
  advanceToCorrection,
  advanceToDelivery,
  advanceToReview,
  clearIntent,
  markBlocked,
  markTerminalBlocked,
  setWait,
} from "./transitions.ts";

/**
 * Re-observation interval while the reviewed base itself is red (defined with
 * the pure red-base hold, `isRedBaseHold`, which the delivery line reads).
 */
export { RED_BASE_RECHECK_MS };

const UNAVAILABLE: StepResultV1 = {
  kind: "deferred",
  detail: "CI check observation unavailable",
};

/**
 * Attribute the failed head checks through one base observation. The base read
 * is an ordinary GitHub read under the caller's cooldown gate; a failed read
 * attributes nothing (null), and so does an unavailable base-repair
 * recognition or tip read (`ownBaseRed`).
 */
async function attributeAgainstBase(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  failed: readonly GitHubCheckV1[],
): Promise<CiDispositionV1 | null> {
  // Only the failed names are read on the base (see `gateReviewOnCi`).
  const base = await readCiChecks(
    deps.github,
    record.target.base,
    new Set(failed.map((check) => check.name)),
  );
  if (!base.ok) return null;
  return ownBaseRed(
    deps,
    record,
    attributeFailedChecks(failed, base.value.checks),
  );
}

/**
 * Live re-derivation over the record's CURRENT head: null when either read is
 * unavailable, `clean` when no check on the head failed.
 */
export async function observeHeadFailure(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
): Promise<CiDispositionV1 | { kind: "clean" } | null> {
  const head = record.target.head;
  if (head === null) return { kind: "clean" };
  const observed = deps.github.privateGate === undefined
    ? await readCiChecks(deps.github, head)
    : await deps.github.readChecks(head, undefined, { includeAllRuns: true });
  if (!observed.ok) return null;
  if (deps.github.privateGate !== undefined) {
    if (observed.value.head !== head) return null;
    const target = privateGateTargetCheckState(
      record.repository,
      observed.value.checks,
    );
    return target.kind === "failed"
      ? attributeAgainstBase(deps, record, target.failed)
      : { kind: "clean" };
  }
  const failed = failedChecks(
    selectMergeGateChecksV1(
      record.repository,
      observed.value.checks,
    ).checks,
  );
  if (failed.length === 0) return { kind: "clean" };
  return attributeAgainstBase(deps, record, failed);
}

function persistBlocked(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  detail: string,
  now: number,
): Promise<StepResultV1> {
  return persistWork(
    deps,
    context,
    markBlocked(record, "other", detail, now),
  );
}

/** Keep `since` across consecutive waits of the same reason. */
export function waitSince(
  record: WorkRecordV1,
  reason: "ci_pending" | "backoff",
  now: number,
): number {
  return record.wait?.reason === reason && record.wait.since < now
    ? record.wait.since
    : now;
}

/**
 * The pre-merge gate's failed-check disposition for a reviewed head. A record
 * that can never be corrected (not an issue task, no exact publication, every
 * review round spent by its counter or its durable ledger, an undescribed
 * candidate or an operation in flight)
 * keeps the exact legacy terminal block without a base read: a red or pending
 * base must never hold it at delivery, where each base move would refresh it
 * into another charged review round. The launcher never re-admits that block
 * (`ciRedeliveryEligible` refuses the same shapes).
 */
export async function routeFailedDeliveryChecks(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  failed: readonly GitHubCheckV1[],
  legacyDetail: string,
  now: number,
): Promise<StepResultV1> {
  // A run whose correction cell could outlive a rollback to a runtime that
  // refuses it (`ciCorrectionRouteOpen`) keeps the generation-76 block exactly
  // (no base read).
  if (
    !ciCorrectionRouteOpen(deps) ||
    !ciCorrectable(record, context.snapshot, legacyCutoff(context))
  ) {
    // Owner directive 2026-10-30 retired the CI-fix attempt cap: a spent fix
    // count never parks the head, so only the legacy detail remains.
    return persistBlocked(deps, context, record, legacyDetail, now);
  }
  const disposition = await attributeAgainstBase(deps, record, failed);
  // Transient: mutate nothing; the next turn re-observes both revisions.
  if (disposition === null) return UNAVAILABLE;
  switch (disposition.kind) {
    case "candidate":
      // The correction re-derives this attribution from live checks before
      // anything is charged; nothing about the failure is persisted.
      return persistWork(deps, context, advanceToCorrection(record, now));
    case "base_pending":
      return persistWork(
        deps,
        context,
        setWait(record, {
          reason: "ci_pending",
          since: waitSince(record, "ci_pending", now),
          until: deps.clock.now() + CHECK_POLL_MS,
        }, now),
      );
    case "base_red":
      // The same check is red on the reviewed base: the candidate cannot fix
      // it, so no correction round is spent and nothing is blocked. A moved
      // base is refreshed by the ordinary delivery step after this wait; the
      // refreshed head's review spends a round, so the rounds stay bounded by
      // the correctability check above.
      return persistWork(
        deps,
        context,
        setWait(
          record,
          causedWait(deps, {
            reason: "backoff",
            since: waitSince(record, "backoff", now),
            until: deps.clock.now() + RED_BASE_RECHECK_MS,
          }, BASE_RED_WAIT_CAUSE),
          now,
        ),
      );
    case "unattributed":
      return persistBlocked(
        deps,
        context,
        record,
        unattributedDetail(disposition.checks),
        now,
      );
  }
}

/** A verified gate failure is attributed to this candidate's exact tested tree. */
export async function routeGateFailure(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  subject: PrivateGateSubjectV1,
  mode: "advance" | "verify",
): Promise<StepResultV1> {
  const now = deps.clock.now();
  const ready = clearIntent(record, now);
  if (
    !ciCorrectionRouteOpen(deps) ||
    !ciCorrectable(ready, context.snapshot, legacyCutoff(context))
  ) {
    return persistBlocked(
      deps,
      context,
      ready,
      "private gate checks failed",
      now,
    );
  }
  const hold = await holdForPrivateGateBase(
    deps,
    context,
    ready,
    subject,
    mode,
  );
  if (hold !== null) return hold;
  return persistWork(deps, context, advanceToCorrection(ready, now));
}

async function holdForPrivateGateBase(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  subject: PrivateGateSubjectV1,
  mode: "advance" | "verify",
): Promise<StepResultV1 | null> {
  if (deps.clock.now() >= context.bounds.runDeadline) {
    return {
      kind: "margin",
      detail: "private gate base attribution crossed the run deadline",
    };
  }
  const result = await deps.github.privateGate?.evaluateBase?.(subject, mode)
    .catch(() => undefined);
  if (result?.kind === "passed") return null;
  if (result?.kind === "parked") {
    return parkUnprovenPrivateGate(deps, context, record, result.reason);
  }
  const now = deps.clock.now();
  const red = result?.kind === "failed";
  const reason = red ? "backoff" : "ci_pending";
  const wait = {
    reason,
    since: waitSince(record, reason, now),
    until: now + (red ? RED_BASE_RECHECK_MS : CHECK_POLL_MS),
  } as const;
  return persistWork(
    deps,
    context,
    setWait(
      advanceToDelivery(clearIntent(record, now), now),
      red ? causedWait(deps, wait, BASE_RED_WAIT_CAUSE) : wait,
      now,
    ),
  );
}

export function parkUnprovenPrivateGate(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  reason: string,
): Promise<StepResultV1> {
  const now = deps.clock.now();
  return persistWork(
    deps,
    context,
    markTerminalBlocked(clearIntent(record, now), "other", reason, now),
  );
}

/**
 * Before a reviewed head is refreshed onto a moved base: a head whose checks
 * already failed through its own change is corrected first, so a known-broken
 * candidate never spends a refresh and a review round. Any other observation
 * (green, pending, red base, unavailable) returns null and the refresh
 * proceeds exactly as before.
 */
export async function correctFailedHeadBeforeRefresh(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1 | null> {
  if (
    !ciCorrectionRouteOpen(deps) ||
    !ciCorrectable(record, context.snapshot, legacyCutoff(context)) ||
    !headAcceptedByReview(context.snapshot, record)
  ) return null;
  const observed = await observeHeadFailure(deps, record);
  if (observed === null || observed.kind !== "candidate") return null;
  return persistWork(
    deps,
    context,
    advanceToCorrection(record, deps.clock.now()),
  );
}

/**
 * Correction-time re-derivation for a reviewed head awaiting its CI
 * correction (`headAwaitsCiCorrection`). Only a live candidate-caused failure
 * yields the correction finding; an unavailable read defers without mutation,
 * and every other observation (green, base pending, red base, unattributed)
 * returns the head to the delivery gate that owns it — nothing is charged.
 * A head whose clean review carries no task acceptance (the CI-first gate
 * sent its missing-acceptance re-request here) is owned by review instead:
 * delivery would refuse it with a state_error on every run, so it returns to
 * `review`, whose missing-acceptance recovery requests the task-bound review
 * through the CI-first gate (R79 requests the same review from there).
 */
export async function confirmCiCorrection(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<
  | {
    kind: "confirmed";
    finding: ModelCorrectionFindingV1;
  }
  | StepResultV1
> {
  const gate = deps.github.privateGate;
  const standing = gate === undefined
    ? undefined
    : await currentMergeReviewReceipt(context.snapshot, record);
  let gateObservation: {
    subject: PrivateGateSubjectV1;
    decision: PrivateGateDecisionV1;
  } | undefined;
  if (
    gate !== undefined &&
    !headTaskAcceptanceMissing(context.snapshot, record, standing)
  ) {
    const live = await readPrivateGateSubject(deps, record);
    if (live.kind === "base_moved") {
      return persistWork(
        deps,
        context,
        advanceToDelivery(record, deps.clock.now()),
      );
    }
    if (
      live.kind !== "current" ||
      !reviewAuthorizesMerge(
        standing,
        record,
        deps.github.reviewerIdentity,
        live.task,
      )
    ) {
      return {
        kind: "deferred",
        detail: "private gate correction identity changed",
      };
    }
    const verified = await evaluatePrivateGate(
      gate,
      live.subject,
      "settle",
      record.repository,
    );
    if (verified.kind === "changed_ci") {
      return persistWork(
        deps,
        context,
        advanceToDelivery(record, deps.clock.now()),
      );
    }
    gateObservation = { subject: live.subject, decision: verified };
  }
  const observed = await observeHeadFailure(deps, record);
  if (observed === null) return UNAVAILABLE;
  if (observed.kind === "candidate") {
    return {
      kind: "confirmed",
      finding: ciCorrectionFinding(
        record.target.base,
        observed.checks,
        observed.redBase === true && baseRepairFindingOpen(deps),
      ),
    };
  }
  if (observed.kind === "clean" && gateObservation !== undefined) {
    const { subject, decision } = gateObservation;
    if (decision.kind === "parked") {
      return parkUnprovenPrivateGate(deps, context, record, decision.reason);
    }
    if (decision.kind === "failed") {
      const hold = await holdForPrivateGateBase(
        deps,
        context,
        record,
        subject,
        "verify",
      );
      if (hold !== null) return hold;
      return {
        kind: "confirmed",
        finding: privateGateCorrectionFinding(decision.receipt),
      };
    }
  }
  const now = deps.clock.now();
  if (headTaskAcceptanceMissing(context.snapshot, record, standing)) {
    return persistWork(
      deps,
      context,
      advanceToReview(
        record,
        { pr: record.target.pr!, head: record.target.head! },
        { reason: "review_quota", since: now, until: now },
        now,
      ),
    );
  }
  return persistWork(deps, context, advanceToDelivery(record, now));
}
