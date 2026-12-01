import {
  deferCandidateRowFault,
  reviewFirstTransitionFault,
} from "./loop-candidate-hold.ts";
import {
  candidateChargeNeedsReconciliation,
  reconcilePendingCandidateCharge,
} from "./candidate-review-attempt-recovery.ts";
import {
  migrateReviewFirstRecord,
  needsReviewFirstMigration,
} from "./loop-review-first-migration.ts";
import {
  isIssueCandidateMode,
  issueReviewFirstEnabled,
} from "./issue-candidate-markers.ts";
import { reconcileExistingPrs } from "./loop-existing-pr.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
/** Repair loop internals: cycle. */
import type { RepairStateSnapshotV1 } from "../contracts/state-snapshots.ts";
import { settlePrivateGateBeforeIntake } from "./private-gate-delivery.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { createRunBounds, DEFAULT_STEP_LIMIT } from "./loop-bounds.ts";
import { resumeBaseSatisfaction } from "./loop-base-satisfaction.ts";
import {
  declaredOperationFits,
  matrixAdmissionOnlyIds,
  matrixOwnsFreshImplementation,
} from "./loop-eligibility.ts";
import { pollIntake } from "./loop-intake.ts";
import { bridgeLegacyLoss } from "./loop-legacy-loss.ts";
import { createPostDrainContinuation } from "./loop-post-drain.ts";
import { reconcileOrphanPublication } from "./loop-publication.ts";
import {
  type ReleaseResumeRunV1,
  resumeDeferredRelease,
} from "./loop-release.ts";
import {
  recoverBlockedAlreadySatisfied,
  recoverBlockedMissingTaskReview,
} from "./loop-review-recovery.ts";
import {
  loadSnapshot,
  persistWork,
  seedSnapshot,
  synchronizeSnapshot,
} from "./loop-state.ts";
import type {
  LoopContextV1,
  PostDrainReviewContinuationV1,
  RepairCycleDepsV1,
  RepairCycleOptionsV1,
  RepairCycleOutcomeV1,
  RepairCycleTrackingV1,
  StepResultV1,
} from "./loop-types.ts";
import { executeStep } from "./loop-work.ts";
import { rankEligibleWork, rankReviewDrain } from "./selection.ts";
import { createStepLog, matrixSkipLine } from "./step-line.ts";
import { StepInputGate } from "./loop-input-gate.ts";
import { setWait } from "./transitions.ts";

/** Scheduling boundary, never a persisted work status. */
export type RepairCycleAdvanceV1 =
  | { kind: "progress" }
  | { kind: "waiting"; outcome: RepairCycleOutcomeV1 };

/** Direct callers consume one observation without hosted suspension. */
export async function runRepairCycle(
  deps: RepairCycleDepsV1,
  options: RepairCycleOptionsV1,
  registerPostDrain?: (continuation: PostDrainReviewContinuationV1) => void,
): Promise<RepairCycleOutcomeV1> {
  const cycle = advanceRepairCycle(deps, options, registerPostDrain);
  for (;;) {
    const next = await cycle.next();
    if (next.done) return next.value;
    if (next.value.kind === "waiting") {
      await cycle.return(next.value.outcome);
      return next.value.outcome;
    }
  }
}

type RepairCycleGeneratorV1 = AsyncGenerator<
  RepairCycleAdvanceV1,
  RepairCycleOutcomeV1,
  readonly string[] | undefined
>;

/**
 * Original bounds and invocation-local sets survive each scheduling yield.
 * The pass prints one advisory `sentinel_repair_pass` summary when it ends
 * (issue #326), on every return path including the caller's `return()`.
 */
export async function* advanceRepairCycle(
  deps: RepairCycleDepsV1,
  options: RepairCycleOptionsV1,
  registerPostDrain?: (continuation: PostDrainReviewContinuationV1) => void,
): RepairCycleGeneratorV1 {
  const bounds = createRunBounds(deps, options);
  const gate = new StepInputGate(deps, bounds, {
    modelStartsEnabled: options.modelStartsEnabled ?? null,
  });
  try {
    return yield* advanceSerialPass(
      deps,
      options,
      bounds,
      gate,
      registerPostDrain,
    );
  } finally {
    if (options.bootstrap !== true) gate.log();
  }
}

async function* advanceSerialPass(
  deps: RepairCycleDepsV1,
  options: RepairCycleOptionsV1,
  bounds: ReturnType<typeof createRunBounds>,
  gate: StepInputGate,
  registerPostDrain?: (continuation: PostDrainReviewContinuationV1) => void,
): RepairCycleGeneratorV1 {
  const { runDeadline } = bounds;
  const stepLimit = options.stepLimit ?? DEFAULT_STEP_LIMIT;
  // A model-disabled bootstrap still runs intake, maintenance, compatibility,
  // health and pending candidate-preservation reconciliation, but it must not
  // walk the model-disabled work queue (issue #297).
  const bootstrap = options.bootstrap === true;
  const bootstrapDetail =
    "bootstrap pass: maintenance, compatibility and health only";
  const tracking: RepairCycleTrackingV1 = {
    steps: 0,
    lastSnapshot: null,
    postDrainAllowed: false,
    continued: false,
  };
  let sourceError: string | null = null;
  let didWork = false;
  // Records whose declared next operation cannot start under the current run
  // bounds are deferred so that lower-ranked deterministic work still runs;
  // the run ends in the existing typed "margin" outcome when nothing remains.
  const deferred = new Set<string>();
  const reviewFirstDeferred = new Set<string>();
  const awakened = new Set<string>();
  const receiveWake = (ids: readonly string[] | undefined) => {
    for (const id of ids ?? []) {
      if (reviewFirstDeferred.has(id)) continue;
      deferred.delete(id);
      awakened.add(id);
    }
  };
  const baseReviewAttempted = new Set<string>();
  const migrationAttempted = new Set<string>();
  const reconciledCharges = new Set<string>();

  // One run-local attempt per task and legacy-loss phase: a phase is never
  // proved twice in the same run, even after a state reload.
  const legacyLossAttempted = new Set<string>();
  // One run-local release per transient review-quota record: each iteration
  // releases the next-highest-priority drain candidate and the ordinary
  // lifecycle retries it, so the pass is bounded and never re-attempts the same
  // record within one run.
  const reviewDrainAttempted = new Set<string>();
  // One run-local discovery per orphan publication record: an existing live PR
  // is attached to its record BEFORE cap enforcement, so a real PR is never
  // skipped as over-cap.
  const orphanAttempted = new Set<string>();
  const takeoverAttempted = new Set<string>();
  const takeoverRefused = new Set<string>();
  const missingTaskReviewAttempted = new Set<string>();
  // One run-local re-observation per historical already-satisfied block.
  const alreadySatisfiedAttempted = new Set<string>();
  // One release read per run, and one look per deferred release record.
  const releaseResume: ReleaseResumeRunV1 = { attempted: new Set() };
  // Intake is polled exactly once per run. A deferred (cooldown or bound)
  // iteration must never re-poll the sources: subsequent loop iterations reuse
  // the run-local deferral tracking instead of repeating intake reads.
  let intakePolled = false;
  // One bounded advisory `sentinel_step` line per selected step (C5.2).
  const logStep = createStepLog();
  const isolateReviewFirstFault = (
    context: LoopContextV1,
    result: StepResultV1 | { kind: "none" } | null,
    selected?: WorkRecordV1,
    elapsedMs = 0,
  ): boolean => {
    if (result?.kind !== "state_error" && result?.kind !== "deferred") {
      return false;
    }
    const id = result.recordId ?? selected?.id;
    if (id === undefined) return false;
    const record = selected?.id === id
      ? selected
      : context.snapshot.work.find((row) => row.id === id);
    if (record === undefined) return false;
    const isolated = deferCandidateRowFault(record, result);
    if (isolated.kind !== "deferred" || isolated.reason === undefined) {
      return false;
    }
    deferred.add(id);
    if (selected !== undefined && selected.id !== id) deferred.add(selected.id);
    reviewFirstDeferred.add(id);
    gate.pending.delete(id);
    logStep(record, "deferred", elapsedMs, isolated.detail, isolated.reason);
    return true;
  };
  // One advisory summary per run for the records the serial pass declines to
  // step because their only action is the planner's admission (issue #297).
  let matrixSkipLogged = false;

  registerPostDrain?.(
    createPostDrainContinuation(
      deps,
      bounds,
      stepLimit,
      tracking,
      reviewFirstDeferred,
      isolateReviewFirstFault,
    ),
  );

  for (;;) {
    if (deps.clock.now() >= runDeadline) {
      return { status: "margin", detail: "repair run deadline reached" };
    }
    let loaded = await loadSnapshot(deps, bounds);
    if (loaded === null) {
      // The state read is awaited wall-clock time: if it crossed the total
      // deadline, even the one-time seed write must not start then (a later
      // run inside its own window seeds).
      if (deps.clock.now() >= runDeadline) {
        return {
          status: "margin",
          detail: "repair run deadline reached during state read",
        };
      }
      // Branch creation: exactly one seeded snapshot (sequence 1), written
      // with expectedHead null; never a force overwrite of existing state.
      loaded = await seedSnapshot(deps, bounds);
      if (loaded === null) {
        return { status: "state_error", detail: "repair state unavailable" };
      }
    }
    const context: LoopContextV1 = {
      ...loaded,
      bounds,
      pendingStepInputs: gate.pending,
      reviewFirstDeferredRecords: reviewFirstDeferred,
    };
    tracking.lastSnapshot = context.snapshot;

    // The initial state read is awaited wall-clock time and may have crossed
    // the total deadline (fakes advance the clock inside port calls): no
    // intake read may start at/after it.
    if (deps.clock.now() >= runDeadline) {
      return {
        status: "margin",
        detail: "repair run deadline reached during state read",
      };
    }

    if (!intakePolled) {
      intakePolled = true;
      if (!bootstrap && deps.github.privateGate?.settleTarget !== undefined) {
        const held = await settlePrivateGateBeforeIntake(
          deps,
          context,
          options.excludeRecords,
        );
        if (held !== null) return held;
      }
      const intake = await pollIntake(deps, context);
      sourceError = intake.error;
      // A cooldown gate fault is a state trust failure, never a source error:
      // it stops the run before any external effect.
      if (intake.result.kind === "state_error") {
        return { status: "state_error", detail: intake.result.detail };
      }
      if (intake.changed) {
        if (intake.result.kind !== "progress") {
          return {
            status: "state_error",
            detail: "intake checkpoint conflict",
          };
        }
        didWork = true;
        tracking.steps++;
        receiveWake(yield { kind: "progress" });
        continue;
      }

      // Intake (and the shared cooldown gate behind it) is awaited wall-clock
      // work: the authoritative head may have moved even when no source row
      // changed. Synchronize once before any ranking/decision so unrelated
      // state movement can never admit a model against a stale context; an
      // unavailable or conflicting reread is a state trust failure.
      const synchronized = await synchronizeSnapshot(deps, context);
      if (synchronized.status === "unavailable") {
        return { status: "state_error", detail: "repair state unavailable" };
      }
      if (synchronized.status === "conflict") {
        return {
          status: "state_error",
          detail: "repair state moved with conflicting contents",
        };
      }
    }

    if (tracking.steps >= stepLimit) {
      await gate.flush(context);
      return { status: "step_limit", steps: tracking.steps };
    }

    // A terminal or reopened work row no longer visits its original native
    // review step. Settle only its exact outstanding review charge here.
    if (!bootstrap && deps.state.issueCandidateReviews) {
      const pending = context.snapshot.work.find((row) =>
        !reconciledCharges.has(row.id) &&
        !reviewFirstDeferred.has(row.id) &&
        !options.excludeRecords?.has(row.id) &&
        deps.configs.some((c) =>
          c.repository.owner === row.repository.owner &&
          c.repository.name === row.repository.name &&
          c.repository.installationId === row.repository.installationId
        ) &&
        candidateChargeNeedsReconciliation(context.snapshot, row)
      );
      if (pending) {
        reconciledCharges.add(pending.id);
        const result = await reconcilePendingCandidateCharge(
          deps,
          context,
          pending,
        ).catch(reviewFirstTransitionFault);
        if (isolateReviewFirstFault(context, result, pending)) continue;
        if (result?.kind === "state_error") {
          return { status: "state_error", detail: result.detail };
        }
        if (result?.kind === "progress") {
          didWork = true;
          tracking.steps++;
          receiveWake(yield { kind: "progress" });
        }
        continue;
      }
    }
    const takeover = await reconcileExistingPrs(
      deps,
      context,
      takeoverAttempted,
      takeoverRefused,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, takeover)) continue;
    if (takeover?.kind === "state_error") {
      return { status: "state_error", detail: takeover.detail };
    }
    if (takeover?.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }
    if (takeover?.kind === "deferred") continue;

    if (
      !bootstrap &&
      issueReviewFirstEnabled(deps)
    ) {
      const row = context.snapshot.work.find((r) =>
        needsReviewFirstMigration(r) &&
        !reviewFirstDeferred.has(r.id) &&
        !migrationAttempted.has(r.id) && !options.excludeRecords?.has(r.id) &&
        deps.configs.some((c) =>
          c.repository.owner === r.repository.owner &&
          c.repository.name === r.repository.name &&
          c.repository.installationId === r.repository.installationId
        )
      );
      if (row) {
        migrationAttempted.add(row.id);
        const migrated = await migrateReviewFirstRecord(deps, context, row)
          .catch(reviewFirstTransitionFault);
        if (isolateReviewFirstFault(context, migrated, row)) continue;
        if (migrated?.kind === "state_error" || migrated?.kind === "margin") {
          return { status: migrated.kind, detail: migrated.detail };
        }
        if (migrated?.kind === "progress") {
          didWork = true;
          tracking.steps++;
          receiveWake(yield { kind: "progress" });
        } else if (migrated?.kind === "deferred") {
          deferred.add(row.id);
          orphanAttempted.add(row.id);
        }
        continue;
      }
    }

    const baseReview = await resumeBaseSatisfaction(
      deps,
      context,
      baseReviewAttempted,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, baseReview)) continue;
    if (baseReview?.kind === "state_error") {
      return { status: "state_error", detail: baseReview.detail };
    }
    if (baseReview?.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }
    if (baseReview?.kind === "deferred") continue;

    // Bounded pre-ranking legacy-loss bridge (optional capability): a proven
    // lost legacy candidate is committed as truthful missing_evidence BEFORE
    // the generic ranking sees it; a successful CAS counts as the ordinary
    // step and the outer loop reloads the authoritative state. Generic
    // selection and blocked behavior stay unchanged.
    const bridged = await bridgeLegacyLoss(
      deps,
      context,
      legacyLossAttempted,
      deferred,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, bridged)) continue;
    if (bridged.kind === "state_error") {
      return { status: "state_error", detail: bridged.detail };
    }
    if (bridged.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }

    // Orphan-publication reconciliation (issue-141 / PR 433): a durable
    // publication intent that names the deterministic branch but has not yet
    // persisted its PR number must have the existing live PR discovered and
    // attached BEFORE ranking so cap enforcement sees the real identity.
    const orphan = await reconcileOrphanPublication(
      deps,
      context,
      orphanAttempted,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, orphan)) continue;
    if (orphan !== null) {
      if (orphan.kind === "state_error") {
        return { status: "state_error", detail: orphan.detail };
      }
      if (orphan.kind === "margin") {
        return { status: "margin", detail: orphan.detail };
      }
      if (orphan.kind === "progress") {
        didWork = true;
        tracking.steps++;
        receiveWake(yield { kind: "progress" });
        continue;
      }
    }

    // Review-drain pass (owner rule, 2026-09-29): a transient `review_quota`
    // record keeps producing/updating its publication and must be retroactively
    // reviewed when quota returns, oldest/highest-priority first. Releasing its
    // wait makes the ordinary lifecycle attempt it on this iteration; if quota
    // is still exhausted the step re-arms the same transient wait, so the pass
    // is self-scheduling and never terminally blocks.
    const drained = await releaseReviewQuotaWait(
      deps,
      context,
      reviewDrainAttempted,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, drained)) continue;
    if (drained !== null) {
      if (drained.kind === "state_error") {
        return { status: "state_error", detail: drained.detail };
      }
      if (drained.kind === "margin") {
        return { status: "margin", detail: drained.detail };
      }
      if (drained.kind === "progress") {
        didWork = true;
        tracking.steps++;
        receiveWake(yield { kind: "progress" });
        continue;
      }
    }

    const missingTaskReview = await recoverBlockedMissingTaskReview(
      deps,
      context,
      missingTaskReviewAttempted,
      deferred,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, missingTaskReview)) continue;
    if (missingTaskReview?.kind === "state_error") {
      return { status: "state_error", detail: missingTaskReview.detail };
    }
    if (missingTaskReview?.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }

    const alreadySatisfied = await recoverBlockedAlreadySatisfied(
      deps,
      context,
      alreadySatisfiedAttempted,
      deferred,
    ).catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, alreadySatisfied)) continue;
    if (alreadySatisfied?.kind === "state_error") {
      return { status: "state_error", detail: alreadySatisfied.detail };
    }
    if (alreadySatisfied?.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }

    // A release deferred while the release path is disabled resumes once the
    // release ref records its request; otherwise it costs nothing (JAM B12).
    const resumed = await resumeDeferredRelease(deps, context, releaseResume)
      .catch(reviewFirstTransitionFault);
    if (isolateReviewFirstFault(context, resumed)) continue;
    if (resumed?.kind === "state_error") {
      return { status: "state_error", detail: resumed.detail };
    }
    if (resumed?.kind === "progress") {
      didWork = true;
      tracking.steps++;
      receiveWake(yield { kind: "progress" });
      continue;
    }

    const rank = rankEligibleWork(
      awakened.size === 0 ? context.snapshot : {
        ...context.snapshot,
        work: context.snapshot.work.map((record) =>
          awakened.has(record.id) &&
            record.nextStep === "review" &&
            record.wait?.reason === "review_pending"
            ? { ...record, wait: null }
            : record
        ),
      },
      deps.configs,
      deps.clock.now(),
    );
    // Records whose only possible action is the matrix admission the planner
    // owns are never stepped here: the work step could only return the same
    // deterministic deferral after its live pre-admission reads. They are
    // counted in ONE advisory summary per run instead of one step line each.
    const matrixOnly = matrixAdmissionOnlyIds(deps, context);
    const matrixDeclined = matrixOnly.size === 0
      ? 0
      : rank.ordered.filter((id) => matrixOnly.has(id)).length;
    if (!matrixSkipLogged && matrixDeclined > 0) {
      matrixSkipLogged = true;
      try {
        const line = matrixSkipLine(matrixDeclined);
        if (line !== null) console.log(line);
      } catch { /* advisory only */ }
    }
    // One batched live-input read per repository holding records this pass
    // may step (issue #326); waiting records need no read.
    if (!bootstrap) {
      gate.noteWaiting(rank.skipped);
      await gate.prime(
        context.snapshot.work.filter((record) =>
          rank.ordered.includes(record.id) && !matrixOnly.has(record.id) &&
          !reviewFirstDeferred.has(record.id) &&
          options.excludeRecords?.has(record.id) !== true
        ),
      );
    }
    if (rank.ordered.length === 0) {
      await gate.flush(context);
      if (!didWork && sourceError !== null) {
        return { status: "source_error", detail: sourceError };
      }
      // The model-disabled bootstrap owns no work step: only its intake,
      // maintenance and health ran (issue #297).
      if (bootstrap) {
        tracking.postDrainAllowed = true;
        return { status: "idle", detail: bootstrapDetail };
      }
      tracking.postDrainAllowed = true;
      const wake = yield {
        kind: "waiting",
        outcome: {
          status: "idle",
          detail: idleDetail(context.snapshot, rank.skipped),
        },
      };
      receiveWake(wake);
      tracking.postDrainAllowed = false;
      continue;
    }

    let selected: WorkRecordV1 | null = null;
    let cannotFit: string | null = null;
    for (const id of rank.ordered) {
      if (
        deferred.has(id) || takeoverRefused.has(id) ||
        options.excludeRecords?.has(id) === true
      ) continue;
      // Matrix-only work is the planner's; this pass yields to it instead of
      // stepping (and re-reading) the record.
      if (matrixOnly.has(id)) continue;
      const record = context.snapshot.work.find(
        (work) => work.id === id,
      );
      if (record === undefined) {
        return { status: "state_error", detail: "selected record missing" };
      }
      // A bootstrap execution still reconciles pending candidate-preservation
      // intents (deterministic, no model), but every other work record is the
      // ordinary run's: it is never walked here (issue #297).
      if (
        bootstrap &&
        record.intent?.kind !== "candidate_preservation"
      ) continue;
      // Unchanged inputs since the record's last settled step: its step could
      // only repeat that deferral, so it is skipped with no write or charge.
      // A record a review completion woke is always stepped.
      if (
        !bootstrap && !isIssueCandidateMode(record) && !awakened.has(id) &&
        await gate.skips(context, record)
      ) continue;
      if (
        deps.externalImplementations === true &&
        matrixOwnsFreshImplementation(record) &&
        (record.target.branch !== null ||
          options.matrixIntakeOwnsBranches === true)
      ) continue;
      if (
        declaredOperationFits(deps, context, record)
      ) {
        selected = record;
        break;
      }
      // This record cannot start under the current bounds; keep looking for
      // eligible deterministic work before giving up (never block it).
      deferred.add(id);
      cannotFit = `next operation for ${id} cannot fit`;
    }
    if (selected === null) {
      // Bootstrap has no work-record walk beyond preservation maintenance.
      // Its failed source read is still an unhealthy source, never an idle
      // health pass.
      if (bootstrap) {
        if (!didWork && sourceError !== null) {
          return { status: "source_error", detail: sourceError };
        }
        tracking.postDrainAllowed = true;
        return { status: "idle", detail: bootstrapDetail };
      }
      // Every remaining record was deferred: matrix ownership, a model start
      // past the horizon, a cooldown or a transient read. None of these stops
      // deterministic work, which this loop keeps running for lower-ranked
      // records up to the run deadline. The post-drain continuation is only
      // that deterministic work for the reviews drained in this run (no model
      // start or charge, the original deadline and step budget, a cooldown
      // re-check and exact identity), so it stays open here; every other
      // margin exit keeps it closed.
      tracking.postDrainAllowed = true;
      await gate.flush(context);
      const wake = yield {
        kind: "waiting",
        outcome: {
          status: "margin",
          detail: deferred.size > 0
            ? "all eligible work is deferred (cooldown or run bounds)"
            : cannotFit ??
              (matrixDeclined > 0
                ? "remaining work is matrix-owned (planner admission)"
                : gate.summary().skipReasons.unchanged_inputs > 0
                ? "remaining eligible work has unchanged inputs"
                : "no operation fits the remaining run margin"),
        },
      };
      receiveWake(wake);
      tracking.postDrainAllowed = false;
      continue;
    }

    awakened.delete(selected.id);
    gate.beginStep(selected.id);
    options.onStep?.(selected.id);
    context.executionBaseline = selected;
    // Monotonic wall time: the injected run clock is never read for the log.
    const stepStartedAt = performance.now();
    const row = selected;
    const result = await executeStep(deps, context, row).catch(
      reviewFirstTransitionFault,
    );
    context.executionBaseline = null;
    const elapsedMs = Math.round(performance.now() - stepStartedAt);
    if (isolateReviewFirstFault(context, result, row, elapsedMs)) {
      receiveWake(yield { kind: "progress" });
      continue;
    }
    logStep(
      selected,
      result.kind,
      elapsedMs,
      result.kind === "deferred" ? result.detail : undefined,
    );
    await gate.settle(context, selected.id, result, selected);
    if (result.kind === "deferred") {
      deferred.add(selected.id);
      receiveWake(yield { kind: "progress" });
      continue;
    }
    if (result.kind === "state_error") {
      return { status: "state_error", detail: result.detail };
    }
    if (result.kind === "margin") {
      return { status: "margin", detail: result.detail };
    }
    if (result.kind === "idle") {
      await gate.flush(context);
      if (!didWork && sourceError !== null) {
        return { status: "source_error", detail: sourceError };
      }
      tracking.postDrainAllowed = true;
      return {
        status: "idle",
        detail: `no eligible work after ${tracking.steps} steps`,
      };
    }
    didWork = true;
    tracking.steps++;
    if (result.yield === true) deferred.add(selected.id);
    receiveWake(yield { kind: "progress" });
  }
}

/**
 * Release the next transient review-quota record's wait so the ordinary
 * ranking selects it on a following iteration. The drain order is highest
 * priority first, then oldest first (pure `rankReviewDrain`), and each record is
 * released at most once per run. There is no fixed per-run truncation: the
 * pass walks the ACTUAL pending collection and every candidate must still fit
 * the remaining run bounds (`declaredOperationFits`), while the outer loop's
 * step budget and deadline bound the run. Returns null when there is nothing
 * left to drain or the next candidate cannot fit the remaining run bounds.
 */
export async function releaseReviewQuotaWait(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  attempted: Set<string>,
): Promise<StepResultV1 | null> {
  for (const id of rankReviewDrain(context.snapshot)) {
    if (attempted.has(id) || context.reviewFirstDeferredRecords?.has(id)) {
      continue;
    }
    attempted.add(id);
    const record = context.snapshot.work.find((work) => work.id === id);
    if (record === undefined) continue;
    const queueGuard = await guardQueueOperation(
      deps,
      context,
      record,
      "resume",
    );
    if (queueGuard !== null) return queueGuard;
    // Release eligibility without erasing the submitted attempt's deadline.
    // A confirmed submission no longer has an intent, so this wait is its
    // only durable start anchor until observation settles or replaces it.
    const now = deps.clock.now();
    const released = setWait(record, { ...record.wait!, until: now }, now);
    if (!declaredOperationFits(deps, context, released)) continue;
    const persisted = await persistWork(deps, context, released);
    return persisted;
  }
  return null;
}

export function idleDetail(
  snapshot: RepairStateSnapshotV1,
  skipped: Record<string, string>,
): string {
  const terminal = snapshot.work.filter((record) => record.nextStep === "done")
    .length;
  const blocked =
    snapshot.work.filter((record) => record.nextStep === "blocked")
      .length;
  const waiting =
    Object.values(skipped).filter((reason) => reason === "waiting")
      .length;
  return (
    `${snapshot.work.length} records: ${terminal} terminal, ` +
    `${blocked} blocked, ${waiting} waiting`
  );
}
