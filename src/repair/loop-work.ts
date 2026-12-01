import { rowStateError } from "./loop-types.ts";
import {
  issueCandidateHoldRefusal,
  reconcileIssueCandidateHold,
} from "./loop-candidate-hold.ts";
import { observeCandidatePull } from "./loop-candidate-review-publication.ts";
import { advanceCandidateReview } from "./loop-candidate-review.ts";
import {
  candidateCorrectionAnchor,
  holdIssueCandidate,
  isIssueCandidateHeld,
  isIssueCandidateMode,
  issueCandidateStartEvidenceOverCapacity,
  issueReviewFirstEnabled,
} from "./issue-candidate-markers.ts";
import { routeExistingPr } from "./loop-existing-pr.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
import { reconcileRefundedReviewIntent } from "./loop-accounting.ts";
/** Repair loop internals: work. */
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  ATTEMPT_DETAIL_NO_TRUSTED_RECEIPT,
  implementationPortFailureDetail,
} from "./attempt-policy.ts";
import { candidateBranch } from "./keys.ts";
import {
  ensureBaseRefreshIntent,
  executeBaseRefreshIntent,
} from "./loop-base-refresh.ts";
import {
  MATRIX_ARTIFACT_DEFERRED,
  MATRIX_IMPLEMENTATION_DEFERRED,
} from "./loop-bounds.ts";
import { ciCorrectionRouteOpen } from "./ci-rejection.ts";
import { isCiFixMarker, preReviewCiFixRouteOpen } from "./ci-first-policy.ts";
import {
  conflictResolutionAdmissible,
  conflictResolutionRouteOpen,
} from "./conflict-resolution.ts";
import {
  lostConflictCellBinding,
  lostConflictCellExpired,
  settleLostConflictCell,
} from "./conflict-lost-cell.ts";
import { correctFailedHeadBeforeRefresh } from "./loop-ci-correction.ts";
import { executeConflictResolutionStep } from "./loop-conflict-resolution.ts";
import { retryAlreadySatisfiedClosure, retryClosure } from "./loop-closure.ts";
import { ensureEvidence } from "./loop-evidence.ts";
import {
  handleImplementationUncertainty,
  handleModelReceipt,
  settleFailedImplementation,
} from "./loop-implementation-result.ts";
import { prepareImplementationStart } from "./loop-implementation.ts";
import {
  existingHeadContinuationShape,
  unpublishedLocalCandidateShape,
} from "./loop-eligibility.ts";
import { recoverClosedExistingHead } from "./loop-existing-head-continuation.ts";
import { executeMerge, reconcileMergeIntent } from "./loop-merge.ts";
import { ownerLandingDelivery } from "./loop-owner-landing.ts";
import { executeCandidatePreservation } from "./loop-preservation.ts";
import { executePublishStep } from "./loop-publication.ts";
import { configFor, releaseRequestMatchesDelivery } from "./loop-records.ts";
import { observeReleaseAcceptance } from "./loop-release.ts";
import { ensureBeforeReplay } from "./loop-replay-before.ts";
import { candidateValidated } from "./loop-replay-validation.ts";
import { observeReview } from "./loop-review-observation.ts";
import { requestReviewFor } from "./loop-review-request.ts";
import {
  headAwaitsCiCorrection,
  headNeedsCorrection,
} from "./loop-review-records.ts";
import { recoverClosedReviewWait } from "./loop-review-recovery.ts";
import { legacyCutoff, reviewRoundsSpentOut } from "./loop-review-round-cap.ts";
import { deliveryRefreshQueueDeferral } from "./private-gate-delivery.ts";
import {
  executeCarriedDelivery,
  spentOnMovedBase,
} from "./loop-carried-delivery.ts";
import { legacyFinalRoundOpen } from "./review-round-cap.ts";
import { persistTransition, persistWork } from "./loop-state.ts";
import { candidateEvidenceCapacityDeferral } from "./loop-types.ts";
import type {
  CarryV1,
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { assignTarget, markBlocked } from "./transitions.ts";

// ---------------------------------------------------------------------------
// Step dispatch.
// ---------------------------------------------------------------------------

export async function executeStep(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1> {
  const refunded = await reconcileRefundedReviewIntent(deps, context, record);
  if (refunded !== null) return refunded;
  switch (record.nextStep) {
    case "work":
      return executeWorkStep(deps, context, record);
    case "review":
      return observeReview(deps, context, record);
    case "delivery":
      return executeDeliveryStep(deps, context, record);
    case "blocked":
    case "done":
      return Promise.resolve({ kind: "idle" });
  }
}

export async function executeWorkStep(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1> {
  const queueGuard = await guardQueueOperation(deps, context, record, "resume");
  if (queueGuard !== null) return queueGuard;
  const existingPr = await routeExistingPr(deps, context, record);
  if (existingPr.status === "step") return existingPr.step;
  const config = configFor(deps, record.repository);
  if (config === null) {
    return persistWork(
      deps,
      context,
      markBlocked(
        record,
        "unavailable",
        "repository not configured",
        deps.clock.now(),
      ),
    );
  }

  // A review wait parked on a closed-unmerged PR is recovered BEFORE any
  // intent dispatch: the dead wait pins the record ahead of the publish
  // reconciliation that could otherwise clear it.
  const recovered = await recoverClosedReviewWait(deps, context, record);
  if (recovered !== null) return recovered;

  // A pending candidate-preservation intent is reconciled BEFORE any other
  // work: the exact produced candidate is made durable through the real
  // preservation capability, and no implementation/review start may repair it.
  if (
    record.intent !== null && record.intent.kind === "candidate_preservation"
  ) {
    return executeCandidatePreservation(deps, context, record);
  }

  // A saved implementation intent is never resubmitted; fail closed.
  if (record.intent !== null && record.intent.kind === "implementation") {
    if (deps.externalImplementations === true) {
      // A conflict-resolution admission past its cell's evidence expiry can
      // never be consumed: settle the lost cell instead of deferring forever.
      if (
        lostConflictCellExpired(record, deps.clock.now()) &&
        lostConflictCellBinding(context.snapshot, record) !== null
      ) return settleLostConflictCell(deps, context, record, "expired");
      return MATRIX_ARTIFACT_DEFERRED;
    }
    return handleImplementationUncertainty(deps, context, record);
  }

  // A reviewed issue owns the original worker SHA until its COMMENT is bound.
  // Old records which already have a preserved, unpublished head enter the
  // same hold before a push, including a candidate produced across an upgrade.
  if (isIssueCandidateMode(record)) {
    if (!isIssueCandidateHeld(record)) {
      return reconcileIssueCandidateHold(deps, context, record);
    }
    const refusal = await issueCandidateHoldRefusal(record);
    if (refusal !== null) return { kind: "deferred", detail: refusal };
    if (record.intent === null && candidateCorrectionAnchor(record) !== null) {
      if (record.target.pr !== null) {
        const pull = await observeCandidatePull(deps, context, record, config);
        if ("kind" in pull) return pull;
      }
      return executeImplementationStep(deps, context, record, config);
    }
    return advanceCandidateReview(deps, context, record, config);
  }
  if (
    issueReviewFirstEnabled(deps) &&
    record.source.kind === "issue" && record.intent === null &&
    record.target.candidateState?.preserved && record.target.head !== null &&
    (record.target.pr === null ||
      record.target.candidateState.publishedHead !== record.target.head)
  ) {
    return persistWork(
      deps,
      context,
      holdIssueCandidate(record, deps.clock.now()),
      context.head ?? undefined,
    );
  }

  // A closed own PR cannot continue or produce a verdict. Reuse its exact
  // live published branch (or restart if deleted) before the preserved-null
  // refusal; this also reconciles a replacement PR's durable create intent.
  const replacement = await recoverClosedExistingHead(deps, context, record);
  if (replacement !== null) return replacement;

  // A new-format record without a preserved descriptor (and without the
  // pending preservation intent handled above) must stop safely: it is never
  // regenerated, never published and never reviewed from an unverified head.
  const candidateState = record.target.candidateState;
  // A dead worker-local candidate (preserved-null with no PR, no published head
  // and no pending intent) owns no publishable artifact: there is nothing to
  // preserve, publish or review, so it is released to the fresh base start
  // below instead of being refused forever on its placeholder descriptor.
  const localOnlyCandidate = unpublishedLocalCandidateShape(record);
  if (
    candidateState !== undefined && candidateState.preserved === null &&
    !localOnlyCandidate
  ) {
    // A custody_ready takeover needs its live custody proof; the
    // existing-published-head continuation (exact published head, no
    // descriptor) instead re-proves that exact PR head in the review
    // freshness gate below before any reservation.
    if (
      existingPr.status !== "custody_ready" &&
      !existingHeadContinuationShape(record)
    ) {
      return {
        kind: "deferred",
        detail: "candidate preservation descriptor unavailable",
      };
    }
    // The continuation's durable fix marker is its admission to the
    // correction start, not a review request: the exact published head is
    // re-verified and its live failure re-derived at implementation admission.
    if (
      record.intent === null && !headNeedsCorrection(
        context.snapshot,
        record,
        ciCorrectionRouteOpen(deps),
        preReviewCiFixRouteOpen(deps),
        legacyCutoff(context),
      ) &&
      !(existingHeadContinuationShape(record) && isCiFixMarker(record.wait))
    ) return await requestReviewFor(deps, context, record, record.target.pr!);
  }

  // A saved base-refresh intent is reconciled wherever it is observed (the
  // work step as well as delivery): the old candidate is preserved until the
  // exact deterministic prepared commit was actually published. A pending
  // conflict resolution on an open route is the one refresh intent that
  // starts model work: its charged attempt runs as an implementation step.
  if (record.intent !== null && record.intent.kind === "base_refresh") {
    if (
      conflictResolutionAdmissible(
        conflictResolutionRouteOpen(deps),
        context.snapshot,
        record,
        legacyCutoff(context),
      ) !== null
    ) {
      return executeConflictResolutionStep(
        deps,
        context,
        record,
        () => executeImplementationStep(deps, context, record, config),
      );
    }
    return executeBaseRefreshIntent(deps, context, record);
  }

  // A spent, cleanly reviewed head (`spentReviewedHead`, via
  // `reviewRoundsSpentOut`) needs no new review: it is carried, once green, to
  // the launcher's merge under that review (`loop-carried-delivery.ts`). Owner
  // directive 2026-10-30: a spent review-round count never parks a record, so a
  // carry that cannot complete here falls through to the ordinary path below
  // (its CI correction, refresh or next review) instead of a permanent ceiling
  // park. An operation already in flight finishes first (above). A legacy
  // record whose one final round is still open takes the CI fix of its reviewed
  // red head instead (below; the fix arms that round).
  if (
    record.intent === null && reviewRoundsSpentOut(context, record) &&
    !legacyCiFixPending(deps, context, record)
  ) {
    const carried = await executeCarriedDelivery(deps, context, record);
    if (carried !== null) return carried;
  }

  // Deterministic branch identity before any model work.
  if (record.target.branch === null) {
    return persistWork(
      deps,
      context,
      assignTarget(
        record,
        { base: record.target.base, branch: candidateBranch(record.id) },
        deps.clock.now(),
      ),
    );
  }

  const evidenceOk = await ensureEvidence(deps, context.snapshot, record);
  if (evidenceOk.record !== null) {
    const evidenceRecord = evidenceOk.evidence;
    return persistTransition(deps, context, (draft) => {
      const index = draft.work.findIndex((work) => work.id === record.id);
      draft.work[index] = evidenceOk.record!;
      if (evidenceRecord !== null) {
        if (!draft.evidence.some((item) => item.id === evidenceRecord.id)) {
          draft.evidence.push(evidenceRecord);
        }
      }
    });
  }

  const carry: CarryV1 = {
    beforeRun: null,
    fixtureRef: null,
    fixtureDigest: null,
    testIds: null,
    replayCommandId: null,
    beforeReason: "",
  };

  const reproduced = await ensureBeforeReplay(
    deps,
    context.snapshot,
    record,
    carry,
  );
  if (reproduced !== null) {
    return persistWork(deps, context, reproduced);
  }

  if (
    record.target.head === null ||
    localOnlyCandidate ||
    (existingHeadContinuationShape(record) && isCiFixMarker(record.wait)) ||
    headNeedsCorrection(
      context.snapshot,
      record,
      ciCorrectionRouteOpen(deps),
      preReviewCiFixRouteOpen(deps),
      legacyCutoff(context),
    )
  ) {
    return executeImplementationStep(deps, context, record, config);
  }

  // An unpublished candidate head must be PUBLISHED before any refresh that
  // requires it to already be the PR head: the pre-publication refresh gate is
  // deliberately absent here. The refresh dependency is enforced by the ONE
  // central freshness gate in requestReviewFor after successful publication.

  // A head exists: it is publishable only after a validated replay result, or
  // immediately for a non-incident task (no fabricated fixture here).
  const validated = await candidateValidated(deps, context, record, carry);
  if (validated.kind === "blocked") {
    return persistWork(deps, context, validated.record);
  }
  if (validated.kind === "state_error" || validated.kind === "deferred") {
    return validated;
  }
  if (validated.kind === "retry") {
    return executeImplementationStep(deps, context, record, config);
  }
  return executePublishStep(deps, context, record, config);
}

/**
 * The in-process serial consumer of one prepared implementation start: run the
 * exact prepared request through the injected model port and hand the receipt
 * (or the trusted failure) to the same receipt consumer the matrix ingester
 * uses. The matrix path prepares in the trusted planner and consumes in the
 * trusted ingester instead.
 */
export async function executeImplementationStep(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<StepResultV1> {
  if (deps.externalImplementations === true) {
    return MATRIX_IMPLEMENTATION_DEFERRED;
  }
  // A serial receipt has no matrix artifact to replay. Project preservation's
  // marker replacement and eventual review hold before reserving a start.
  if (
    record.source.kind === "issue" &&
    (issueReviewFirstEnabled(deps) || isIssueCandidateHeld(record)) &&
    issueCandidateStartEvidenceOverCapacity(record, deps.clock.now())
  ) {
    return candidateEvidenceCapacityDeferral(record);
  }
  const prepared = await prepareImplementationStart(
    deps,
    context,
    record,
    config,
    undefined,
    // The serial lane authorizes the same existing-published-head
    // continuation the matrix planner does, so its exact live head and CI
    // are re-proved before a marker write or correction start.
    { existingHeadContinuation: existingHeadContinuationShape(record) },
  );
  if (prepared.kind !== "prepared") return prepared;
  const submitGuard = await guardQueueOperation(
    deps,
    prepared.context,
    prepared.record,
    "resume",
  );
  if (submitGuard !== null) return submitGuard;
  const receipt = await deps.model.runModel(
    prepared.request,
    candidateCorrectionAnchor(record) === null
      ? undefined
      : { exactCheckoutBase: true },
  );
  if (!receipt.ok) {
    return settleFailedImplementation(
      deps,
      context,
      prepared.record,
      prepared.reservationId,
      implementationPortFailureDetail(
        receipt.error,
        ATTEMPT_DETAIL_NO_TRUSTED_RECEIPT,
      ),
    );
  }
  return handleModelReceipt(
    deps,
    prepared.context,
    prepared.record,
    prepared.reservationId,
    receipt.value,
    config,
  );
}

// ---------------------------------------------------------------------------
// Delivery phase: merge → release request → acceptance → closure.
// ---------------------------------------------------------------------------

export async function executeDeliveryStep(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1> {
  const queueGuard = await guardQueueOperation(deps, context, record, "resume");
  if (queueGuard !== null) return queueGuard;
  if (record.target.pr === null || record.target.head === null) {
    return rowStateError(
      "delivery without PR/head identity",
      "review_first_missing_pull_identity",
      record.id,
    );
  }

  if (record.intent !== null) {
    if (record.intent.kind === "already_satisfied_closure") {
      return retryAlreadySatisfiedClosure(deps, context, record);
    }
    if (record.intent.kind === "base_refresh") {
      // A saved candidate-base refresh is reconciled before any other
      // delivery effect: the old candidate is preserved until the exact
      // deterministic prepared commit was actually published.
      return executeBaseRefreshIntent(deps, context, record);
    }
    if (record.intent.kind === "issue_closure") {
      return retryClosure(deps, context, record);
    }
    if (record.intent.kind === "merge") {
      return reconcileMergeIntent(deps, context, record);
    }
  }

  // Look up the durable release request by its SOURCE identity (exact PR and
  // reviewed head); the request's `revision` is the merged revision, which is
  // never the candidate head, so it cannot be the lookup key. The lookup also
  // binds the full target scope (owner/name/installation), the production
  // environment and the reviewed base: a request for another repository scope
  // or another base can never be observed — and therefore never closed — for
  // this delivery record. Retaining the merged revision inside the matched
  // request keeps one exact request per PR/head/base and never replays a merge
  // or fabricates a duplicate request.
  const existingRequest = context.snapshot.releaseRequests.find(
    (request) => releaseRequestMatchesDelivery(request, record),
  );
  if (existingRequest !== undefined) {
    // An existing release request is delivery bookkeeping: a base movement
    // never replaces or duplicates it.
    return observeReleaseAcceptance(deps, context, record, existingRequest);
  }
  // An owner-landing record is never merged or refreshed by Sentinel: its
  // owner merges it (or updates its branch), and that merge completes it.
  if (record.ownerLanding !== undefined) {
    return ownerLandingDelivery(deps, context, record);
  }
  const refresh = await refreshMovedBaseBeforeMerge(deps, context, record);
  if (refresh !== null) return refresh;
  return executeMerge(deps, context, record);
}

/**
 * The moved-base guard every fresh merge of an intent-free delivery passes
 * first (the ordinary delivery step and the post-drain continuation alike):
 * null when the configured base still is the reviewed base, or the step that
 * replaced the merge (a persisted refresh intent, a correction, a park or a
 * delivery-line deferral).
 *
 * Only an issue task with an existing candidate/PR, no other intent and an
 * available prepareBaseRefresh capability may persist a base-refresh intent:
 * an unsupported/fake port must never receive an intent it cannot execute.
 * The check happens BEFORE the merge path and never touches immutable
 * identities, counters, reviews or evidence.
 */
export async function refreshMovedBaseBeforeMerge(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1 | null> {
  if (
    record.intent !== null || record.source.kind !== "issue" ||
    deps.github.prepareBaseRefresh === undefined
  ) return null;
  // A reviewed head whose own change already broke its checks is corrected
  // before it could be refreshed onto the moved base (a legacy record whose
  // final round is open included: that CI fix is its exception). A spent,
  // cleanly reviewed head reads its own CI first: only a green head whose
  // latest review authorizes it refreshes, mechanically, to carry that review
  // (`spentOnMovedBase`; anything else parks precisely). Every other reviewed
  // head refreshes and is reviewed again on its new head, after its turn in the
  // repository's delivery line.
  return await ensureBaseRefreshIntent(
    deps,
    context,
    record,
    async (observedBase) => {
      const spent = reviewRoundsSpentOut(context, record);
      // Enrolled correction authorizes only a live binding. Refresh moved
      // bases here before sending a head back to correction.
      if (
        deps.github.privateGate === undefined &&
        (!spent ||
          legacyFinalRoundOpen(context.snapshot, record, legacyCutoff(context)))
      ) {
        const corrected = await correctFailedHeadBeforeRefresh(
          deps,
          context,
          record,
        );
        if (corrected !== null) return corrected;
      }
      if (spent) {
        return await spentOnMovedBase(deps, context, record, observedBase);
      }
      return deliveryRefreshQueueDeferral(deps, context, record, observedBase);
    },
  );
}

/**
 * A legacy record whose one final round is still open, on a reviewed red head
 * awaiting its CI correction: its CI fix is admitted although every ordinary
 * round is spent (owner decision 2026-10-16: CI fixes, then exactly one final
 * review on the green head).
 */
function legacyCiFixPending(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): boolean {
  const cutoff = legacyCutoff(context);
  return legacyFinalRoundOpen(context.snapshot, record, cutoff) &&
    headAwaitsCiCorrection(
      context.snapshot,
      record,
      ciCorrectionRouteOpen(deps),
      cutoff,
    );
}
