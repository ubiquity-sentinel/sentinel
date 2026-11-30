import {
  candidateCorrectionAnchor,
  isIssueCandidateMode,
} from "./issue-candidate-markers.ts";
/** Repair loop internals: eligibility. */
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import { hasTakeoverCustody } from "../github/existing-pr-takeover-provenance.ts";
import type { RepairStateSnapshotV1 } from "../contracts/state-snapshots.ts";
import type {
  IncompleteOperationV1,
  WorkRecordV1,
} from "../contracts/work-record.ts";
import { ciCorrectionRouteOpen } from "./ci-rejection.ts";
import { preReviewCiFixRouteOpen } from "./ci-first-policy.ts";
import {
  conflictResolutionAdmissible,
  conflictResolutionRouteOpen,
} from "./conflict-resolution.ts";
import { OPERATION_MARGIN_MS } from "./loop-bounds.ts";
import { configFor } from "./loop-records.ts";
import { headNeedsCorrection } from "./loop-review-records.ts";
import { legacyCutoff, reviewRoundsSpentOut } from "./loop-review-round-cap.ts";
import type { LoopContextV1, RepairCycleDepsV1 } from "./loop-types.ts";
import type { LegacyCutoff } from "./review-round-cap.ts";

/**
 * The existing-published-head continuation shape (owner throughput, 2026-10-30):
 * an issue record whose own published pull request head IS its target head
 * while no durable candidate descriptor was preserved
 * (`candidateState.preserved === null`). These are the rows the formerly
 * configured protected-path park left holding an existing PR and no
 * descriptor: the ordinary lane refuses to regenerate, publish or review them
 * from an unverified head, so nothing advanced them.
 *
 * The continuation start corrects that EXACT head (`checkoutBase`) instead of
 * starting a fresh candidate from the base, which would overwrite an
 * unverified head. `publishedHead` must name the target head, so the
 * unpublished-candidate park (`publishedHead !== head`) and every record
 * without a recorded custody binding stay refused.
 */
export function existingHeadContinuationShape(record: WorkRecordV1): boolean {
  const { base, branch, candidateState, head, pr } = record.target;
  return record.source.kind === "issue" &&
    head !== null && head !== base && pr !== null && branch !== null &&
    candidateState !== undefined && candidateState.preserved === null &&
    candidateState.publishedHead === head &&
    // Takeover custody keeps its own reviewed-head correction authority
    // (only an unresolved P0 corrects it); it is never re-authorized here.
    !hasTakeoverCustody(record);
}

/**
 * True when a preserved-null record owns a publishable artifact: a pull request
 * or a recorded published head. Such a record must keep the existing-head
 * continuation (its PR or published head is never regenerated or reviewed from
 * an unverified head). A preserved-null record that owns neither holds only a
 * dead worker-local candidate that was never pushed.
 */
export function ownsPublishedArtifact(record: WorkRecordV1): boolean {
  return record.target.pr !== null ||
    (record.target.candidateState?.publishedHead ?? null) !== null;
}

/**
 * Pristine issue starts belong to the matrix planner, including its batched
 * branch assignment and live admission checks. Never skip an intent, candidate,
 * incident replay or published artifact: those still need serial reconciliation.
 */
export function matrixOwnsFreshImplementation(record: WorkRecordV1): boolean {
  return record.source.kind === "issue" && record.nextStep === "work" &&
    record.intent === null && record.target.head === null &&
    record.target.pr === null && record.target.checkpoint === null &&
    record.target.candidateState === undefined && !hasTakeoverCustody(record);
}

/**
 * A dead worker-local candidate (owner throughput, 2026-10-31): a preserved-null
 * issue record with NO pull request and NO recorded published head, so nothing
 * published can be overwritten. These rows were parked permanently by the
 * preserved-null refusal even though they own no artifact; they are released to
 * an ordinary fresh implementation start from the base.
 *
 * A pending intent of ANY kind (`candidate_preservation` above all) means the
 * record's next action is that deterministic step, not a model start, so the
 * intent must be null before this shape is reported. Takeover custody keeps its
 * own authority and is never re-authorized here.
 */
export function unpublishedLocalCandidateShape(record: WorkRecordV1): boolean {
  const candidateState = record.target.candidateState;
  return record.source.kind === "issue" && record.intent === null &&
    candidateState !== undefined && candidateState.preserved === null &&
    !ownsPublishedArtifact(record) && !hasTakeoverCustody(record);
}

/**
 * A review round is left for the candidate a model start of `record` would
 * produce. Owner directive 2026-10-30 retired the review-round ceiling: rounds
 * are accounting, never an admission limit, so every candidate start has its
 * review round.
 */
export function roundLeftForStart(
  _snapshot: RepairStateSnapshotV1,
  _record: WorkRecordV1,
  _ciRouteOpen: boolean,
  _cutoff: LegacyCutoff,
): boolean {
  return true;
}

/**
 * True only when this record's NEXT work step is an implementation start the
 * ordinary lifecycle would dispatch to `executeImplementationStep`: a GitHub
 * issue at `work`, with no in-flight operation intent, no unusable candidate
 * lifecycle, a deterministic branch and a real session bound, and either a
 * fresh candidate (no saved head) or a review-rejected candidate correction.
 * This mirrors the real dispatcher's implementation branch; review, delivery,
 * preservation, live-intent and unpublished-head records are left to the
 * ordinary serial lifecycle and must never receive a matrix grant.
 */
/**
 * TTL for an in-flight implementation intent. Any implementation intent older
 * than this with no result is treated as stale (its run died without settling)
 * and no longer blocks re-admission. 6h exceeds the 5h matrix timeout ceiling.
 */
export const STALE_IMPLEMENTATION_INTENT_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * True when an implementation intent is stale: started longer than the TTL ago
 * with no result recorded. Stale intents come from runs that died after
 * reserving but before settling; they must not block re-admission forever.
 */
export function isStaleImplementationIntent(
  intent: IncompleteOperationV1 | null,
  now: number,
): boolean {
  if (intent === null) return false;
  if (intent.kind !== "implementation") return false;
  if (intent.resultId !== null) return false;
  return intent.startedAt <= now - STALE_IMPLEMENTATION_INTENT_TTL_MS;
}

/**
 * True for a stale implementation intent that only names its dead admission:
 * a charged `requestId` and no carried marker. A conflict-resolution or
 * base-review marker (`failure`) and a self-merge binding belong to their own
 * routes and are never retired here. Admission requires a null intent
 * (`admittedImplementationWork`), so such an intent must be retired before the
 * next start or the budget refuses it `invalid`.
 */
export function isRetirableStaleImplementationIntent(
  intent: IncompleteOperationV1 | null,
  now: number,
): boolean {
  return intent !== null && isStaleImplementationIntent(intent, now) &&
    intent.requestId !== null && intent.failure === undefined &&
    intent.selfMerge === undefined;
}

export function isMatrixImplementationReadyV1(
  record: WorkRecordV1,
  snapshot: RepairStateSnapshotV1,
  config: RepositoryConfigV1,
  now: number,
  /** `ciCorrectionRouteOpen(deps)` of the planning run. */
  ciRouteOpen = true,
  /** `conflictResolutionRouteOpen(deps)` of the planning run. */
  conflictRouteOpen = false,
  /** `preReviewCiFixRouteOpen(deps)` of the planning run. */
  preReviewRouteOpen = false,
  /** The legacy review cutoff of the planning run (`review-round-cap.ts`). */
  cutoff?: LegacyCutoff,
): boolean {
  if (record.source.kind !== "issue") return false;
  if (record.nextStep !== "work") return false;
  // No implementation, correction or resolution cell is charged for a record
  // with no review round left: its candidate could never be reviewed.
  if (!roundLeftForStart(snapshot, record, ciRouteOpen, cutoff)) return false;
  // A pending refresh-conflict resolution is the one live intent a grant may
  // start from (its admission re-confirms the conflict before any charge).
  if (
    conflictResolutionAdmissible(
      conflictRouteOpen,
      snapshot,
      record,
      cutoff,
    ) !==
      null
  ) {
    return config.sessionBound !== null;
  }
  if (
    record.intent !== null &&
    !isStaleImplementationIntent(record.intent, now)
  ) return false;
  const candidateState = record.target.candidateState;
  const continuation = existingHeadContinuationShape(record);
  // Only a preserved-null record that OWNS a publishable artifact is refused
  // here without the continuation: its PR or published head must never be
  // regenerated or reviewed from an unverified head. One that owns neither
  // holds only a dead worker-local candidate and starts fresh from the base.
  if (
    candidateState !== undefined && candidateState.preserved === null &&
    ownsPublishedArtifact(record) &&
    !hasTakeoverCustody(record) && !continuation
  ) {
    return false;
  }
  if (record.target.branch === null) return false;
  if (config.sessionBound === null) return false;
  if (isIssueCandidateMode(record)) {
    return (record.intent === null ||
      isRetirableStaleImplementationIntent(record.intent, now)) &&
      candidateCorrectionAnchor(record) !== null &&
      candidateState?.preserved?.head === record.target.head;
  }
  return record.target.head === null ||
    // A dead worker-local candidate has no publishable artifact, so its fresh
    // base start overwrites nothing (see `unpublishedLocalCandidateShape`).
    unpublishedLocalCandidateShape(record) ||
    headNeedsCorrection(
      snapshot,
      record,
      ciRouteOpen,
      preReviewRouteOpen,
      cutoff,
    ) ||
    // A published head no review has refused still has one authorized start:
    // the continuation that re-verifies and corrects that exact head (the
    // planner's admission re-proves the live PR head and the live CI failure
    // before anything is charged).
    continuation;
}

// ---------------------------------------------------------------------------
// Scheduling: declared operations must fit the run bounds.
// ---------------------------------------------------------------------------

/**
 * A record whose immediate next action starts NEW model work (implementation
 * or a correction session). Review/publish phases keep their deterministic
 * parts but their review request is gated at the request site (they have no
 * declared session duration of their own). A record with no review round
 * left starts none: its work step only parks it, deterministically.
 */
export function isModelStartAction(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  /** `ciCorrectionRouteOpen(deps)` of the run. */
  ciRouteOpen = true,
  /** `conflictResolutionRouteOpen(deps)` of the run. */
  conflictRouteOpen = false,
  /** `preReviewCiFixRouteOpen(deps)` of the run. */
  preReviewRouteOpen = false,
  /** The legacy review cutoff of the run (`review-round-cap.ts`). */
  cutoff?: LegacyCutoff,
): boolean {
  if (
    record.nextStep !== "work" ||
    !roundLeftForStart(snapshot, record, ciRouteOpen, cutoff)
  ) return false;
  // Match executeWorkStep precedence: a saved refresh does Git work unless its
  // actual conflict is admitted to the separate correction worker.
  if (record.intent?.kind === "base_refresh") {
    return conflictResolutionAdmissible(
      conflictRouteOpen,
      snapshot,
      record,
      cutoff,
    ) !== null;
  }
  if (record.intent?.kind === "candidate_preservation") return false;
  if (isIssueCandidateMode(record)) {
    return record.intent === null && candidateCorrectionAnchor(record) !== null;
  }
  return record.target.head === null ||
    unpublishedLocalCandidateShape(record) ||
    headNeedsCorrection(
      snapshot,
      record,
      ciRouteOpen,
      preReviewRouteOpen,
      cutoff,
    );
}

/**
 * Whether the declared operation of `record` may start now: the clock must be
 * before the bounded run deadline, and a model start additionally requires the
 * full declared session plus the reserved margin AND a clock before the
 * no-new-model-work cutoff. Deterministic operations stay available within
 * the reserved margin up to the total deadline.
 */
export function declaredOperationFits(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): boolean {
  const bounds = context.bounds;
  const now = deps.clock.now();
  if (now >= bounds.runDeadline) return false;
  const config = configFor(deps, record.repository);
  if (config === null) return false;
  // Fresh matrix intake still needs the ordinary deterministic branch assignment.
  // No model admission occurs until the planner prepares the resulting record.
  if (
    deps.externalImplementations === true && record.nextStep === "work" &&
    record.intent === null && record.target.branch === null
  ) return true;
  if (
    isModelStartAction(
      context.snapshot,
      record,
      ciCorrectionRouteOpen(deps),
      conflictResolutionRouteOpen(deps),
      preReviewCiFixRouteOpen(deps),
      legacyCutoff(context),
    )
  ) {
    if (now >= bounds.modelCutoff) return false;
    const bound = config.sessionBound;
    if (bound === null) return true;
    if (now + bound.maxDurationMs + OPERATION_MARGIN_MS > bounds.runDeadline) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Matrix-owned serial pass: records whose only action is matrix admission.
// ---------------------------------------------------------------------------

/**
 * Every record of `context` whose ONLY remaining action is the matrix
 * admission the planner owns (owner throughput, 2026-11-01, issue #297).
 *
 * This is deliberately narrower than the planner's admission shape
 * (`isMatrixImplementationReadyV1`): that shape also admits records whose
 * serial step still has an ordinary action, and such a record must never be
 * skipped. A record is matrix-admission-only only when its serial work step
 * would reach `executeImplementationStep` with nothing else to do:
 *
 * - no pending intent (candidate preservation, implementation uncertainty or
 *   base refresh/conflict resolution each have their own serial step);
 * - no spent reviewed head (`executeCarriedDelivery` is delivery bookkeeping);
 * - `nextStep === "work"` (review observation and delivery stay serial);
 * - no takeover custody (custody reconciliation stays serial); and
 * - no head of its own, or only a dead worker-local candidate whose fresh
 *   base start owns nothing publishable.
 *
 * Every record that owns a head keeps its serial/planner lifecycle: a green
 * existing-head continuation reaches `requestReviewFor` in `loop-work.ts`, a
 * reviewed red head reaches its CI correction gate, and a publishable head
 * reaches publication. Those are never matrix-admission-only. A non-matrix
 * run returns an empty set: its serial lane is the implementer.
 */
export function matrixAdmissionOnlyIds(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (deps.externalImplementations !== true) return ids;
  const now = deps.clock.now();
  const ciRouteOpen = ciCorrectionRouteOpen(deps);
  const conflictRouteOpen = conflictResolutionRouteOpen(deps);
  const preReviewRouteOpen = preReviewCiFixRouteOpen(deps);
  const cutoff = legacyCutoff(context);
  for (const record of context.snapshot.work) {
    if (record.nextStep !== "work") continue;
    const config = configFor(deps, record.repository);
    if (config === null) continue;
    if (
      !isMatrixImplementationReadyV1(
        record,
        context.snapshot,
        config,
        now,
        ciRouteOpen,
        conflictRouteOpen,
        preReviewRouteOpen,
        cutoff,
      )
    ) continue;
    // Every intent has its own deterministic serial reconciliation.
    if (record.intent !== null) continue;
    // Takeover custody keeps its own serial reconciliation authority.
    if (hasTakeoverCustody(record)) continue;
    // A spent, cleanly reviewed head still has carried-delivery bookkeeping.
    if (reviewRoundsSpentOut(context, record)) continue;
    // Any record that owns a head has another serial or planner lifecycle
    // (review request, CI correction gate, publication). Only a fresh start
    // (no head) or a dead worker-local candidate is matrix-admission-only.
    if (
      record.target.head !== null && !unpublishedLocalCandidateShape(record)
    ) continue;
    ids.add(record.id);
  }
  return ids;
}
