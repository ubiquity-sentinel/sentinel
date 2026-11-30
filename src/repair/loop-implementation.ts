import { AUTHOR_NOT_ADMITTED_PARK } from "./issue-admission.ts";
import { causedWait } from "./loop-wait-cause.ts";
import {
  isNoTestEvidenceTargetV1,
  NO_CI_AND_NO_LOCAL_VERIFY_DETAIL,
} from "../host/target-policy-generic.ts";
import { checkExistingPrCustody, routeExistingPr } from "./loop-existing-pr.ts";
import { hasTakeoverCustody } from "../github/existing-pr-takeover-provenance.ts";
import { deriveReservationId } from "../budget/mod.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
/** Repair loop internals: implementation. */
import type { GitSha } from "../contracts/brands.ts";
import type { ModelRunRequestV1 } from "../contracts/ports.ts";
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  MAX_PRIOR_ATTEMPT_FACTS,
  priorAttemptFactsForRecordV1,
  repositoryPriorFactsForRecordV1,
  repositoryRegressionFactsV1,
} from "./attempt-policy.ts";
import {
  identicalAttemptRefusalFactV1,
  identicalAttemptRefusalMessage,
  identicalAttemptRefusalMutationV1,
  identicalAttemptRefusalV1,
} from "./identical-attempt.ts";
import { candidateBranch, implementationIntentKey } from "./keys.ts";
import {
  candidateCorrectionAnchor,
  clearCandidateCorrection,
  isIssueCandidateHeld,
} from "./issue-candidate-markers.ts";
import {
  CHECK_POLL_MS,
  checkGithubCooldown,
  cooldownProofRef,
  implementationModelId,
  ISSUE_PREREQUISITE_RETRY_MS,
  OPERATION_MARGIN_MS,
  REASONING,
  runBoundsProofRef,
} from "./loop-bounds.ts";
import {
  baseRepairFindingOpen,
  ciCorrectionFinding,
  ciCorrectionRouteOpen,
} from "./ci-rejection.ts";
import { isCiFixMarker, preReviewCiFixRouteOpen } from "./ci-first-policy.ts";
import {
  conflictMarker,
  conflictResolutionAdmissible,
  conflictResolutionRouteOpen,
} from "./conflict-resolution.ts";
import {
  confirmCiCorrection,
  observeHeadFailure,
} from "./loop-ci-correction.ts";
import { confirmPreReviewCiFix } from "./loop-ci-first.ts";
import {
  BASE_REPAIR_CI_FIX_CAP_DETAIL,
  baseRepairCiFixCapped,
} from "./base-repair.ts";
import { baseRepairStartFinding } from "./base-repair-start.ts";
import { confirmConflictResolution } from "./loop-conflict-resolution.ts";
import {
  gateExistingHeadContinuation,
  verifyExistingPublishedHead,
} from "./loop-existing-head-continuation.ts";
import {
  correctionFindings,
  headAwaitsCiCorrection,
  headAwaitsPreReviewCiFix,
  headNeedsCorrection,
} from "./loop-review-records.ts";
import {
  loadSnapshot,
  persistTransition,
  persistWork,
  replaceWorkMutation,
} from "./loop-state.ts";
import {
  existingHeadContinuationShape,
  isRetirableStaleImplementationIntent,
  unpublishedLocalCandidateShape,
} from "./loop-eligibility.ts";
import { verifyNoLiveLocalCandidateBranch } from "./loop-local-candidate.ts";
import { legacyCutoff } from "./loop-review-round-cap.ts";
import { RETIRED_TARGET_MESSAGE } from "./selection.ts";
import { observeIssueForModel, readBase } from "./loop-task-context.ts";
import {
  preReservationChecks,
  preReservationRefusalMessage,
} from "./pre-reservation-checks.ts";
import type {
  LoopContextV1,
  PreparedImplementationV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import {
  clearIntent,
  clearWait,
  countRetry,
  decompositionPartOf,
  decompositionScopeNote,
  markBlocked,
  setIntent,
  setWait,
  startAttempt,
} from "./transitions.ts";
import { readUnpublishedCorrection } from "./unpublished-correction.ts";

// ---------------------------------------------------------------------------
// Implementation: durable admission, durable intent, then one run.
// ---------------------------------------------------------------------------

/**
 * Optional start kinds the caller may authorize beyond the ordinary lifecycle.
 * The matrix planner passes `existingHeadContinuation`, the admission a
 * custody_ready record with no preserved candidate otherwise never gets.
 */
export interface ImplementationStartOptionsV1 {
  /**
   * Admit the existing-published-head continuation (`existingHeadContinuationShape`)
   * as a correction of the record's exact published head.
   */
  existingHeadContinuation?: boolean;
}

export async function prepareImplementationStart(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
  beforeAdmission?: (request: ModelRunRequestV1) => Promise<boolean>,
  options?: ImplementationStartOptionsV1,
): Promise<StepResultV1 | PreparedImplementationV1> {
  const correctingUnpublished = candidateCorrectionAnchor(record) !== null;
  // The continuation is only ever the shape the caller authorized: a record
  // whose exact published PR head is its target head with no preserved
  // candidate. Anything else keeps the ordinary admission rules unchanged.
  const continuation = options?.existingHeadContinuation === true &&
    existingHeadContinuationShape(record);
  const queueGuard = await guardQueueOperation(deps, context, record, "resume");
  if (queueGuard !== null) return queueGuard;
  const existingPr = await routeExistingPr(deps, context, record);
  if (existingPr.status === "step") return existingPr.step;
  if (existingPr.status === "custody_ready") {
    const custody = await checkExistingPrCustody(
      deps,
      context,
      record,
      "correct",
    );
    if (custody !== null) return custody;
  }
  // No NEW model work after the 90-minute cutoff (or at/after the total run
  // deadline): the start is rejected before any reservation is made (nothing
  // is charged), and the record stays exactly as it was so a later run inside
  // the cutoff starts it. The step is deferred, not terminal, so lower-ranked
  // deterministic work still runs.
  const bounds = context.bounds;
  if (deps.clock.now() >= bounds.modelCutoff) {
    return {
      kind: "deferred",
      detail: "implementation start is past the model cutoff",
    };
  }
  const now = deps.clock.now();
  // A stale implementation intent (its run died after reserving and never
  // settled) is retired before any new admission, exactly as a matrix host
  // timeout retires it (`recordMatrixTimeout`). Admission requires a null
  // intent, so admitting over it was refused `invalid` and parked for good.
  // The dead reservation is kept as it is (charged, never refunded); this
  // write is uncharged and the next pass admits through every normal gate.
  if (isRetirableStaleImplementationIntent(record.intent, now)) {
    return persistWork(deps, context, clearIntent(record, now));
  }
  const bound = config.sessionBound;
  if (bound === null) {
    return persistWork(
      deps,
      context,
      setWait(
        record,
        { reason: "manual", since: now, until: null },
        now,
      ),
    );
  }
  // A target with no pull-request CI and no runnable local verify can never
  // produce reviewable evidence. Park it here, before any issue read or model
  // reservation (uncharged), instead of starting a session that would only be
  // blocked at the post-candidate review gate.
  if (isNoTestEvidenceTargetV1(config)) {
    if (correctingUnpublished) {
      return { kind: "deferred", detail: NO_CI_AND_NO_LOCAL_VERIFY_DETAIL };
    }
    return persistWork(
      deps,
      context,
      markBlocked(
        record,
        "missing_evidence",
        NO_CI_AND_NO_LOCAL_VERIFY_DETAIL,
        now,
      ),
    );
  }

  // A cooling installation never reserves a model start: the shared gate is
  // checked before the issue read (the first GitHub prerequisite) and again
  // immediately before the admission below.
  const cooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (cooling.kind === "state_error") {
    return { kind: "state_error", detail: cooling.detail };
  }
  if (cooling.kind === "deferred") {
    return { kind: "deferred", detail: cooling.detail };
  }

  // A pending refresh-conflict resolution is re-confirmed against the live
  // base and published branch before anything is charged; it continues the
  // published candidate with the conflicting base to merge and carries no
  // review findings (no review rejected that head).
  let conflict: { head: GitSha; mergeBase: GitSha } | null = null;
  if (
    conflictResolutionAdmissible(
      conflictResolutionRouteOpen(deps),
      context.snapshot,
      record,
      legacyCutoff(context),
    ) !== null
  ) {
    const confirmed = await confirmConflictResolution(deps, context, record);
    if (confirmed.kind !== "confirmed") return confirmed;
    conflict = { head: confirmed.head, mergeBase: confirmed.mergeBase };
  }

  // The authorized existing-published-head continuation: the exact published
  // head is re-proved against the LIVE pull request BEFORE anything is written
  // or charged (a head that moved since custody is refused here with no state
  // write, so no CI-first marker is ever written for an unverified head). A
  // completed review does not refuse: a custody_ready head whose red CI still
  // needs its correction is exactly this start.
  if (continuation) {
    const refused = await verifyExistingPublishedHead(deps, record);
    if (refused !== null) return refused;
  }

  // A dead worker-local candidate is released to a fresh base start only when
  // its deterministic branch is also absent: a live branch it never recorded
  // would be orphaned by a different fresh head and the record terminally
  // blocked at publication. The live ref read refuses the start uncharged;
  // every other record is unaffected.
  const localCandidateRefused = await verifyNoLiveLocalCandidateBranch(
    deps,
    record,
  );
  if (localCandidateRefused !== null) return localCandidateRefused;

  // A reviewed head awaiting a CI correction carries no persisted CI evidence
  // (generation 76 could not parse it): the attribution is re-derived from the
  // live check runs here, before anything is charged. Anything but a live
  // candidate-caused failure returns the head to its delivery gate.
  let ciFinding:
    | { severity: string; path: string | null; message: string }
    | null = null;
  const ciRouteOpen = ciCorrectionRouteOpen(deps);
  if (
    conflict === null &&
    headAwaitsCiCorrection(
      context.snapshot,
      record,
      ciRouteOpen,
      legacyCutoff(context),
    )
  ) {
    const confirmed = await confirmCiCorrection(deps, context, record);
    if (confirmed.kind !== "confirmed") return confirmed;
    ciFinding = confirmed.finding;
  }
  // A red, never-reviewed head marked by the CI-first review gate is fixed
  // only after the same live re-derivation (`confirmPreReviewCiFix`).
  const preReviewOpen = preReviewCiFixRouteOpen(deps);
  if (
    conflict === null && ciFinding === null &&
    headAwaitsPreReviewCiFix(
      context.snapshot,
      record,
      preReviewOpen,
      legacyCutoff(context),
    )
  ) {
    const confirmed = await confirmPreReviewCiFix(deps, context, record);
    if (confirmed.kind !== "confirmed") return confirmed;
    ciFinding = confirmed.finding;
  }
  // A head its own review rejected is never "green awaiting review": it takes
  // the ordinary correction path below (checkoutBase on that exact head), so
  // the green-continuation gate must not intercept it.
  const rejectedHead = correctingUnpublished ||
    headNeedsCorrection(
      context.snapshot,
      record,
      ciRouteOpen,
      preReviewOpen,
      legacyCutoff(context),
    );
  // A continuation head whose fix marker is already durable: re-derive the
  // live failure over that exact published head BEFORE anything is charged.
  // A candidate-caused failure becomes the correction finding admission
  // carries; a head that cleared its failure loses the marker uncharged (its
  // next step requests the review), and a moved base or unproven attribution
  // is handed back to the CI-first gate's bounded waits.
  if (
    continuation && isCiFixMarker(record.wait) && !rejectedHead &&
    conflict === null && ciFinding === null
  ) {
    const observed = await observeHeadFailure(deps, record);
    if (observed === null) {
      return { kind: "deferred", detail: "CI check observation unavailable" };
    }
    if (observed.kind === "candidate") {
      ciFinding = ciCorrectionFinding(
        record.target.base,
        observed.checks,
        observed.redBase === true && baseRepairFindingOpen(deps),
      );
    } else if (observed.kind === "clean") {
      return persistWork(deps, context, clearWait(record, deps.clock.now()));
    } else {
      return await gateExistingHeadContinuation(deps, context, record);
    }
  }
  // A verified continuation head with no marker yet: the CI-first gate writes
  // it (or waits, backs off, parks or defers a green head) and nothing is
  // charged: a red candidate head takes its unchanged fix marker (uncharged
  // progress; the next wave's marker admission starts the authenticated
  // correction) and anything else waits, backs off, parks or stays deferred.
  if (
    continuation && !rejectedHead && conflict === null && ciFinding === null
  ) {
    return await gateExistingHeadContinuation(deps, context, record);
  }

  // The issue value is read BEFORE the reservation (and after the initial
  // gate): an unavailable issue returns a wait with ZERO reservation/model and
  // never an ambiguous unsent model intent. The value is kept for the model
  // invocation below.
  const observation = await observeIssueForModel(deps, record);
  if (
    correctingUnpublished &&
    (observation.kind === "not_admitted" || observation.kind === "unavailable")
  ) return { kind: "deferred", detail: "correction source issue unavailable" };
  if (observation.kind === "not_admitted") {
    // Owner directive 2026-11-17: an issue whose author Sentinel does not
    // work for starts nothing: parked before any reservation, uncharged.
    return persistWork(
      deps,
      context,
      clearIntent(
        markBlocked(record, "other", AUTHOR_NOT_ADMITTED_PARK, now),
        now,
      ),
    );
  }
  if (observation.kind === "unavailable") {
    // A source observed closed or absent is terminal: retire it with the
    // existing source-closed blocker BEFORE the conflict-resolution start
    // (this read happens before the charged admission below), instead of
    // re-parking it on an hour-long unavailable prerequisite wait that keeps
    // a dead base-refresh record holding the same-repository refresh line.
    // The terminal fact comes from this single read; a gated/unreadable
    // source is not re-read and keeps the prerequisite wait.
    if (observation.sourceClosed) {
      return persistWork(
        deps,
        context,
        clearIntent(
          markBlocked(record, "other", RETIRED_TARGET_MESSAGE, now),
          now,
        ),
      );
    }
    // Prerequisite gating (unknown relations, parent or open native blocker)
    // defers to the next hour with ZERO reservation and zero model start: a
    // dependency that closes by then, or a source that recovers, is re-read
    // on that poll. Not an indefinite wait.
    return persistWork(
      deps,
      context,
      setWait(
        record,
        causedWait(deps, {
          reason: "unavailable",
          since: now,
          until: now + ISSUE_PREREQUISITE_RETRY_MS,
        }, observation.cause),
        now,
      ),
    );
  }
  const issue = observation.kind === "issue" ? observation.issue : null;
  const unpublishedCorrection = await readUnpublishedCorrection(
    deps,
    record,
    issue,
  );
  if (unpublishedCorrection.kind === "stale") {
    return persistWork(
      deps,
      context,
      clearCandidateCorrection(record, deps.clock.now()),
    );
  }
  if (
    unpublishedCorrection.kind === "unavailable" ||
    (unpublishedCorrection.kind === "none" && isIssueCandidateHeld(record))
  ) {
    return {
      kind: "deferred",
      detail: "unpublished candidate correction evidence unavailable",
    };
  }

  // A base-repair task's charged CI fixes are capped (owner number pending,
  // `BASE_REPAIR_CI_FIX_CAP`), counted over its issue's every record (each
  // part of a split task): the fix past the cap parks it, uncharged. Every
  // other task's CI fixes stay uncapped (owner directive 2026-10-30).
  if (ciFinding !== null) {
    const capped = await baseRepairCiFixCapped(
      deps,
      record,
      context.snapshot.work,
    );
    if (capped === null) {
      return { kind: "deferred", detail: "CI check observation unavailable" };
    }
    if (capped) {
      return persistWork(
        deps,
        context,
        markBlocked(record, "other", BASE_REPAIR_CI_FIX_CAP_DETAIL, now),
      );
    }
  }

  // Recheck the latest shared gate and the run bounds after this awaited
  // prerequisite: a newly discovered rate limit must never consume an
  // admission, and a start that crossed the cutoff stays deferred with zero
  // reservation.
  const admissionCooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (admissionCooling.kind === "state_error") {
    return { kind: "state_error", detail: admissionCooling.detail };
  }
  if (admissionCooling.kind === "deferred") {
    return { kind: "deferred", detail: admissionCooling.detail };
  }
  let observedBase: GitSha | undefined;
  // Queued issue work, including a released dead worker-local candidate,
  // has no recoverable artifact, PR or open intent. Its target base is only the
  // development tip captured at intake, so it may have gone stale while the
  // work waited. Refresh it through the same configured-ref read before any
  // model reservation, so admission and the model request use the CURRENT
  // development base instead of an obsolete one.
  // A base read fault keeps the record, counters and history untouched and
  // defers with the existing bounded unavailable wait (zero reservation).
  if (
    record.source.kind === "issue" &&
    ((record.target.head === null && record.target.checkpoint === null) ||
      unpublishedLocalCandidateShape(record)) &&
    record.target.pr === null &&
    record.intent === null
  ) {
    const latestBase = await readBase(deps, record.repository);
    observedBase = latestBase ?? undefined;
    if (latestBase === null) {
      return persistWork(
        deps,
        context,
        setWait(
          record,
          causedWait(deps, {
            reason: "unavailable",
            since: now,
            until: now + ISSUE_PREREQUISITE_RETRY_MS,
          }, { port: "github", status: "unknown", code: "base_unavailable" }),
          now,
        ),
      );
    }
    if (latestBase !== record.target.base) {
      // Persist ONLY target.base and updatedAt: the immutable source revision,
      // counters, evidence/history, creation time and every other identity are
      // preserved. The returned progress reloads the authoritative state, so
      // the admission below and the existing cooldown/bounds checks run again
      // against the refreshed record (new base, same identity).
      const refreshed: WorkRecordV1 = {
        ...record,
        target: { ...record.target, base: latestBase },
        updatedAt: deps.clock.now(),
      };
      return persistWork(deps, context, refreshed);
    }
  }

  const startsAt = deps.clock.now();
  if (
    startsAt >= bounds.modelCutoff ||
    startsAt + bound.maxDurationMs + OPERATION_MARGIN_MS > bounds.runDeadline
  ) {
    return {
      kind: "deferred",
      detail:
        "implementation start is past the model cutoff or no longer fits the run bounds",
    };
  }

  if (
    hasTakeoverCustody(record) && conflict === null && !rejectedHead &&
    !continuation
  ) {
    return {
      kind: "deferred",
      detail: "existing PR has no authorized correction",
    };
  }
  const findings = conflict !== null
    ? null
    : unpublishedCorrection.kind === "ready"
    ? unpublishedCorrection.findings
    : correctionFindings(context.snapshot, record, ciFinding);
  const part = decompositionPartOf(record.id);
  // #334: an attempt whose base tip, candidate patch, review findings and
  // runtime equal an attempt that already produced an outcome is refused
  // here, before any reservation, naming the exact prior attempt.
  const identical = identicalAttemptRefusalV1(
    context.snapshot,
    record,
    deps.controllerSha,
  );
  if (identical !== null) {
    if (correctingUnpublished) {
      return {
        kind: "deferred",
        detail: identicalAttemptRefusalMessage(identical),
      };
    }
    const refused = markBlocked(
      record,
      "other",
      identicalAttemptRefusalMessage(identical),
      now,
    );
    const counted = identicalAttemptRefusalMutationV1(identical, now);
    return persistTransition(deps, context, (draft) => {
      replaceWorkMutation(refused)(draft);
      counted(draft);
    });
  }
  // A base-repair task's fresh start carries its red base's failing checks
  // as its CI finding, for which a matrix cell reads the existing fenced CI
  // evidence; an unread issue or base defers it, uncharged. Any other start
  // reads nothing more (`baseRepairStartFinding`).
  const baseRepair = conflict === null && findings === null &&
      !rejectedHead && !continuation && record.target.head === null &&
      baseRepairFindingOpen(deps)
    ? await baseRepairStartFinding(deps, record, issue)
    : { kind: "none" as const };
  if (baseRepair.kind === "unavailable") {
    return { kind: "deferred", detail: baseRepair.detail };
  }
  const refusalFact = identicalAttemptRefusalFactV1(
    context.snapshot,
    record,
    deps.controllerSha,
  );
  const priorAttempts = [
    ...(refusalFact === null ? [] : [refusalFact]),
    ...priorAttemptFactsForRecordV1(
      context.snapshot,
      record,
      deps.controllerSha,
    ),
  ].slice(0, MAX_PRIOR_ATTEMPT_FACTS);
  const repositoryLessons = repositoryPriorFactsForRecordV1(
    context.snapshot,
    record,
    deps.controllerSha,
  );
  const regressions = repositoryRegressionFactsV1(
    context.snapshot,
    record.repository,
    deps.controllerSha,
  );
  const request: ModelRunRequestV1 = {
    taskId: record.id,
    repository: record.repository,
    base: record.target.base,
    ...(conflict !== null
      ? { checkoutBase: conflict.head, mergeBase: conflict.mergeBase }
      : (rejectedHead || continuation) && record.target.head !== null
      ? { checkoutBase: record.target.head }
      : {}),
    issue,
    evidence: record.evidence,
    ...(findings !== null
      ? { reviewFindings: findings }
      : baseRepair.kind === "finding"
      ? { reviewFindings: [baseRepair.finding] }
      : {}),
    ...(part === null
      ? {}
      : { scopeNote: decompositionScopeNote(part.index, part.total) }),
    ...(priorAttempts.length === 0 ? {} : { priorAttempts }),
    ...(repositoryLessons.length === 0 ? {} : { repositoryLessons }),
    ...(regressions.length === 0 ? {} : { regressions }),
    model: implementationModelId(deps),
    reasoning: REASONING,
    maxDurationMs: bound.maxDurationMs,
    maxOutputChars: bound.maxOutputChars,
  };
  if (beforeAdmission !== undefined && !await beforeAdmission(request)) {
    return {
      kind: "deferred",
      detail: "implementation cannot fit its immutable dispatch artifact",
    };
  }

  const queueBeforeAdmission = await guardQueueOperation(
    deps,
    context,
    record,
    "resume",
  );
  if (queueBeforeAdmission !== null) return queueBeforeAdmission;
  const custodyBeforeAdmission = await checkExistingPrCustody(
    deps,
    context,
    record,
    "correct",
  );
  if (custodyBeforeAdmission !== null) return custodyBeforeAdmission;
  if (context.head === null) {
    return {
      kind: "state_error",
      detail: "implementation admission state is unavailable",
    };
  }
  const admission = {
    repository: record.repository,
    taskId: record.id,
    head: record.target.base,
    attempt: record.counters.attempts + 1,
    purpose: record.counters.attempts === 0
      ? "implementation" as const
      : "retry" as const,
  };
  const reservationId = await deriveReservationId(admission);
  const admissionAt = deps.clock.now();
  const attempted = ciFinding === null
    ? startAttempt(record, admissionAt)
    : countRetry(clearWait(record, admissionAt), admissionAt);
  const started = implementationIntent(reservationId, attempted, admissionAt);
  const intent = conflict === null ? started : {
    ...started,
    failure: conflictMarker(conflict.mergeBase, admissionAt),
  };
  const nextWork = setIntent(attempted, intent, admissionAt);
  // Every deterministic refusal is decided BEFORE the reservation (#333): a
  // refused start is never reserved or charged, and its precise check and
  // reason code are persisted on the record through the trusted work write.
  const precheck = preReservationChecks(record, config, {
    issue,
    ...(observedBase === undefined ? {} : { latestBase: observedBase }),
    candidateRef: intent.branch,
    admission: {
      reservationId,
      attempt: admission.attempt,
      purpose: admission.purpose,
      nextWork,
      now: admissionAt,
      snapshot: context.snapshot,
    },
  });
  if (!precheck.ok) {
    if (correctingUnpublished) {
      return {
        kind: "deferred",
        detail: preReservationRefusalMessage(precheck),
      };
    }
    return persistWork(
      deps,
      context,
      markBlocked(
        record,
        "unavailable",
        preReservationRefusalMessage(precheck),
        now,
      ),
    );
  }
  const reservation = await deps.budget.reserveModelStart({
    ...admission,
    implementationTransition: {
      expectedStateHead: context.head,
      expectedWork: record,
      nextWork,
    },
  });
  // A finite wait would expose the rejected head to a prior controller.
  if (correctingUnpublished && reservation.status !== "admitted") {
    return {
      kind: "deferred",
      detail: `unpublished correction admission: ${reservation.status}`,
    };
  }
  if (reservation.status === "deferred") {
    return persistWork(
      deps,
      context,
      setWait(
        record,
        { reason: "budget_cap", since: now, until: reservation.retryAt },
        now,
      ),
    );
  }
  if (reservation.status === "rejected") {
    // A capacity refusal is TEMPORARY: the trusted writer compacts terminal
    // rows once their retention window advances, so the identical admission
    // succeeds on a later cycle. Keep the record live and its publication
    // binding intact with a bounded, precisely-named wait; never park it
    // terminally (`blocked` is skipped forever by ranking).
    return persistWork(
      deps,
      context,
      setWait(
        record,
        {
          reason: "ledger_capacity",
          since: now,
          until: now + CHECK_POLL_MS,
        },
        now,
      ),
    );
  }
  if (
    reservation.status === "duplicate" ||
    reservation.status === "disabled" ||
    reservation.status === "invalid"
  ) {
    return persistWork(
      deps,
      context,
      markBlocked(
        record,
        "unavailable",
        `model admission refused: ${reservation.status}`,
        now,
      ),
    );
  }
  if (
    reservation.status === "conflict" ||
    reservation.status === "ambiguous" ||
    reservation.status === "unavailable"
  ) {
    // Re-attempted after one poll: an admission that was in fact recorded is
    // then refused as a duplicate (never a second start), never parked.
    return persistWork(
      deps,
      context,
      setWait(
        record,
        causedWait(
          deps,
          { reason: "unavailable", since: now, until: now + CHECK_POLL_MS },
          { port: "budget", status: "none", code: reservation.status },
        ),
        now,
      ),
    );
  }
  const durable = reservation;

  // The atomic admission moved the state head; verify its counted intent
  // before dispatch and the post-admission authority checks.
  const fresh = await loadSnapshot(deps, context.bounds);
  if (fresh === null) {
    return { kind: "state_error", detail: "repair state unavailable" };
  }
  const current = fresh.snapshot.work.find((work) => work.id === record.id);
  if (current === undefined) {
    return {
      kind: "state_error",
      detail: "work record vanished after admission",
    };
  }
  const admittedAt = durable.reservation.createdAt;
  const admittedWork = {
    ...nextWork,
    updatedAt: admittedAt,
    intent: {
      ...intent,
      startedAt: admittedAt,
      ...(conflict === null
        ? {}
        : { failure: conflictMarker(conflict.mergeBase, admittedAt) }),
    },
  };
  if (canonicalStringify(current) !== canonicalStringify(admittedWork)) {
    return {
      kind: "state_error",
      detail: "implementation admission intent is unavailable",
    };
  }

  const admittedGuard = await guardQueueOperation(
    deps,
    fresh,
    current,
    "resume",
  );
  if (admittedGuard !== null) return admittedGuard;
  const admittedCustody = await checkExistingPrCustody(
    deps,
    fresh,
    current,
    "correct",
  );
  if (admittedCustody !== null) return admittedCustody;

  // The reservation CAS already counted and bound this exact implementation.
  const withIntent = current;
  // A refunded (provably never submitted) start returns a conflict
  // resolution to its pending intent; any other start clears its intent.
  const unsent = (at: number): WorkRecordV1 =>
    conflict === null || record.intent === null
      ? clearIntent(withIntent, at)
      : setIntent(withIntent, record.intent, at);
  const intendedGuard = await guardQueueOperation(
    deps,
    fresh,
    withIntent,
    "resume",
  );
  if (intendedGuard !== null) return intendedGuard;

  // Recheck the shared gate immediately before the model run: the durable
  // admission and intent writes were awaited wall-clock work. A cooldown
  // discovered now is a KNOWN-NOT-SUBMITTED denial: the start is refunded
  // with the existing confirmed_not_submitted settlement (sanitized cooldown
  // proof ref), the unsent intent is cleared, and the step defers so the
  // already-counted attempt gives the next run a fresh reservation identity.
  const runCooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (runCooling.kind === "state_error") {
    return { kind: "state_error", detail: runCooling.detail };
  }
  if (runCooling.kind === "deferred") {
    // The gate wait itself may have crossed the total run deadline, in which
    // case the denial is a run-bounds fact, not the cooldown: match the
    // refund proof ref and the returned static detail to the actual reason.
    const deadlineCrossed = deps.clock.now() >= context.bounds.runDeadline;
    const refunded = await deps.budget.settleModelStart({
      id: durable.reservation.id,
      outcome: "confirmed_not_submitted",
      proofRef: deadlineCrossed
        ? runBoundsProofRef(durable.reservation.id)
        : cooldownProofRef(durable.reservation.id),
    });
    if (refunded.status !== "settled" && refunded.status !== "idempotent") {
      return {
        kind: "state_error",
        detail: "cooldown admission settlement failed",
      };
    }
    const afterRefund = await loadSnapshot(deps, context.bounds);
    if (afterRefund === null) {
      return { kind: "state_error", detail: "repair state unavailable" };
    }
    const cleared = unsent(deps.clock.now());
    const persisted = await persistTransition(
      deps,
      afterRefund,
      replaceWorkMutation(cleared),
    );
    if (persisted.kind !== "progress") return persisted;
    return {
      kind: "deferred",
      detail: deadlineCrossed
        ? "implementation start crossed the run bounds after admission"
        : "github cooldown discovered before model run",
    };
  }

  // Late-admission recheck: the durable admission and intent preparation are
  // awaited wall-clock work, so the cutoff (or the declared-maximum-plus-
  // margin fit) may have been crossed AFTER the entry gate. A start that is
  // provably never submitted is refunded with confirmed_not_submitted (never
  // charged as ambiguous or submitted), its unsent intent is cleared, and the
  // already-counted attempt gives the next run a fresh reservation identity so
  // it resumes without a duplicate start.
  const readyAt = deps.clock.now();
  if (
    readyAt >= bounds.modelCutoff ||
    readyAt + bound.maxDurationMs + OPERATION_MARGIN_MS > bounds.runDeadline
  ) {
    const refunded = await deps.budget.settleModelStart({
      id: durable.reservation.id,
      outcome: "confirmed_not_submitted",
      proofRef: runBoundsProofRef(durable.reservation.id),
    });
    if (refunded.status !== "settled" && refunded.status !== "idempotent") {
      return {
        kind: "state_error",
        detail: "late admission settlement failed",
      };
    }
    const afterRefund = await loadSnapshot(deps, context.bounds);
    if (afterRefund === null) {
      return { kind: "state_error", detail: "repair state unavailable" };
    }
    const cleared = unsent(deps.clock.now());
    const persisted = await persistTransition(
      deps,
      afterRefund,
      replaceWorkMutation(cleared),
    );
    if (persisted.kind !== "progress") return persisted;
    return {
      kind: "deferred",
      detail: "implementation start crossed the run bounds after admission",
    };
  }

  const submitGuard = await guardQueueOperation(
    deps,
    fresh,
    withIntent,
    "resume",
  );
  if (submitGuard !== null) return submitGuard;
  // Admission and intent are already durable. A revoked/moved custody proof
  // holds that charge and intent; it never emits a replacement cell/model grant.
  const submitCustody = await checkExistingPrCustody(
    deps,
    fresh,
    withIntent,
    "correct",
  );
  if (submitCustody !== null) return submitCustody;

  return {
    kind: "prepared",
    record: withIntent,
    context: fresh,
    reservationId: durable.reservation.id,
    request,
  };
}

export function implementationIntent(
  reservationId: string,
  record: WorkRecordV1,
  now: number,
) {
  return {
    kind: "implementation" as const,
    key: implementationIntentKey(reservationId),
    startedAt: now,
    branch: hasTakeoverCustody(record)
      ? record.target.branch
      : candidateBranch(record.id),
    expectedHead: null,
    observedBase: record.target.base,
    pr: null,
    requestId: reservationId,
    resultId: null,
  };
}
