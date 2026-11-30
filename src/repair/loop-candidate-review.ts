import { rowStateError } from "./loop-types.ts";
import { deriveReservationId } from "../budget/budget-rolling.ts";
import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import type {
  IssueCandidateIntentV1,
  IssueCandidateReadyV1,
  IssueCandidateRunningV1,
} from "../contracts/issue-candidate-review.ts";
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import { allReservationsV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { findingMessage } from "../github/review-result-parser.ts";
import { acceptanceFindingMessage } from "./acceptance-correction.ts";
import {
  countCandidateRound,
  matchesReservation,
  reservationRequest,
  sameWork,
  settleCandidateAttempt,
} from "./candidate-review-attempt.ts";
import {
  reconcileCandidateAttempt,
  reconcileOutgoingCandidateAttempt,
} from "./candidate-review-attempt-recovery.ts";
import {
  candidateCorrectionAnchor,
  candidateReviewAttempt,
  isIssueCandidateHeld,
  markCandidateCorrection,
  markCandidateReviewAttempt,
} from "./issue-candidate-markers.ts";
import { reconcileIssueCandidateHold } from "./loop-candidate-hold.ts";
import {
  checkGithubCooldown,
  OPERATION_MARGIN_MS,
  REVIEW_BOUND_MS,
} from "./loop-bounds.ts";
import {
  candidateReviewDeferred,
  candidateReviewDisposition,
  type CandidateReviewInput,
  guardCandidateVerdictTask,
  nativeCandidateCompletion,
  readCandidateReviewInput,
  readCandidateReviewPhase,
} from "./loop-candidate-review-binding.ts";
import {
  continueCandidatePublication,
  observeCandidatePull,
} from "./loop-candidate-review-publication.ts";
import { executePublishStep } from "./loop-publication.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
import { sameRepositoryIdentity } from "./loop-records.ts";
import { loadSnapshot, persistWork } from "./loop-state.ts";
import { semanticRefusalKind } from "./loop-task-context.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import {
  boundedCorrectionFindings,
  type CorrectionFindingV1,
} from "./review-feedback.ts";
import { markBlocked } from "./transitions.ts";

export { continueCandidatePublication };

/** Exact prompt material shared by the serial and matrix correction paths. */
export function candidateCorrectionFindings(
  ready: IssueCandidateReadyV1,
): CorrectionFindingV1[] {
  const binding = ready.binding;
  const verdict = candidateReviewDisposition(ready, {
    issueNumber: binding.issueNumber,
    digest: binding.taskDigest,
  });
  if (verdict.kind !== "correct") return [];
  const findings = [...ready.result.findings]
    .sort((left, right) => left.priority - right.priority)
    .map((finding) => ({
      severity: `P${finding.priority}`,
      path: finding.path as string | null,
      message: findingMessage(finding),
      resolved: false,
    }));
  const acceptance = ready.result.taskAcceptance;
  if (
    acceptance?.verdict === "not_fulfilled" &&
    acceptance.issueNumber === binding.issueNumber &&
    acceptance.taskDigest === binding.taskDigest
  ) {
    // Keep a slot for the task acceptance finding even when the reviewer
    // returned the maximum number of correction findings.
    findings.unshift({
      severity: "P1",
      path: null,
      message: acceptanceFindingMessage(acceptance),
      resolved: false,
    });
  }
  return boundedCorrectionFindings([findings]);
}

async function finishCandidateReview(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
  input: CandidateReviewInput,
  ready: IssueCandidateReadyV1,
): Promise<StepResultV1> {
  if (!await nativeCandidateCompletion(ready)) {
    return rowStateError(
      "candidate native review completion is invalid",
      "review_first_invalid_evidence",
      record.id,
    );
  }
  const settled = await settleCandidateAttempt(
    deps,
    context,
    record,
    ready,
    "submitted",
  );
  if ("kind" in settled) return settled;
  const now = deps.clock.now();
  const counted = countCandidateRound(record, ready.round, now);
  const disposition = candidateReviewDisposition(ready, input.task);
  const guardTask = () =>
    guardCandidateVerdictTask(deps, settled, record, ready.binding);
  if (disposition.kind === "correct") {
    const findings = candidateCorrectionFindings(ready);
    if (findings.length === 0) {
      return rowStateError(
        "candidate review correction has no findings",
        "review_first_invalid_evidence",
        record.id,
      );
    }
    const feedbackDigest = await canonicalStringifySha256(findings);
    const anchor = candidateCorrectionAnchor(counted);
    if (
      counted !== record || anchor?.key !== input.key ||
      anchor.feedbackDigest !== feedbackDigest
    ) {
      return persistWork(
        deps,
        settled,
        markCandidateCorrection(counted, {
          key: input.key,
          attemptKey: input.attemptKey,
          head: input.binding.head,
          base: input.binding.base,
          feedbackDigest,
        }, now),
        settled.head ?? undefined,
        guardTask,
      );
    }
    return candidateReviewDeferred("candidate review requires correction");
  }
  if (disposition.kind !== "accept") {
    // A sealed result with no accepting task verdict cannot establish a
    // changed repair. Retain the proof and park it for owner disposition.
    const reason = disposition.kind === "already_satisfied"
      ? "changed candidate review found the task already satisfied on its base"
      : disposition.reason;
    return persistWork(
      deps,
      settled,
      markBlocked(counted, semanticRefusalKind(reason), reason, now),
      settled.head ?? undefined,
      guardTask,
    );
  }
  if (counted !== record) {
    return persistWork(deps, settled, counted, settled.head ?? undefined);
  }
  return executePublishStep(deps, settled, record, config);
}

async function recoverCandidateAttempt(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
  input: CandidateReviewInput,
  running: IssueCandidateRunningV1,
): Promise<StepResultV1> {
  const reconciled = await reconcileCandidateAttempt(
    deps,
    context,
    record,
    input,
    running,
  );
  return reconciled.kind === "issue_candidate_review"
    ? finishCandidateReview(deps, context, record, config, input, reconciled)
    : reconciled;
}

async function prepareReviewIntent(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  input: CandidateReviewInput,
  existing: IssueCandidateIntentV1 | null,
  latestStartAt: number,
  settleBy: number,
): Promise<IssueCandidateIntentV1 | StepResultV1> {
  const cursor = candidateReviewAttempt(record);
  if (cursor?.key !== input.key || cursor.attemptKey !== input.attemptKey) {
    const prior = allReservationsV1(context.snapshot).filter((charge) =>
      charge.taskId === record.id && charge.purpose === "review_request" &&
      sameRepositoryIdentity(charge.repository, record.repository)
    );
    const round = existing?.round ?? Math.max(
          record.counters.reviewRounds,
          cursor?.highestRound ?? 0,
          ...prior.map((charge) => charge.attempt),
        ) + 1;
    if (!Number.isSafeInteger(round)) {
      return candidateReviewDeferred("candidate review ordinal unavailable");
    }
    if (context.head === null) {
      return {
        kind: "state_error",
        detail: "candidate review ordinal unavailable",
      };
    }
    // Claim the round on the authoritative work row before reserving because
    // the legacy budget identity does not include the entire candidate tuple.
    return persistWork(
      deps,
      context,
      markCandidateReviewAttempt(
        record,
        { key: input.key, attemptKey: input.attemptKey, round },
        deps.clock.now(),
      ),
      context.head,
    );
  }
  if (existing !== null) {
    return existing.round === cursor.round ? existing : rowStateError(
      "candidate review ordinal mismatch",
      "review_first_accounting",
      record.id,
    );
  }
  const draft: IssueCandidateIntentV1 = {
    version: "v2",
    kind: "issue_candidate_review",
    phase: "intent",
    binding: input.binding,
    reservationId: await deriveReservationId({
      repository: input.binding.repository,
      taskId: input.binding.taskId,
      head: input.binding.head,
      attempt: cursor.round,
      purpose: "review_request",
    }),
    requestId: `issue-review:${input.attemptKey}`,
    round: cursor.round,
    requestedAt: deps.clock.now(),
    attempt: {
      key: input.attemptKey,
      previousKey: input.previousKey,
      latestStartAt,
      settleBy,
    },
  };
  const written = await input.store.append(draft);
  return written.ok &&
      (written.value === "applied" || written.value === "duplicate")
    ? draft
    : candidateReviewDeferred("candidate review intent is not confirmed");
}

/** Review the held, preserved candidate without reading or waiting on target CI. */
export async function advanceCandidateReview(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<StepResultV1> {
  if (!isIssueCandidateHeld(record)) {
    return reconcileIssueCandidateHold(deps, context, record);
  }
  const queue = await guardQueueOperation(deps, context, record, "resume");
  if (queue !== null) return queue;
  if (
    record.intent?.kind === "push" || record.intent?.kind === "pull_request"
  ) {
    // Only reconcile an effect that may already have happened. The publisher
    // still requires a current accepting verdict before a new effect.
    return executePublishStep(deps, context, record, config);
  }
  if (record.intent !== null) {
    return candidateReviewDeferred(
      "candidate review awaits the current operation",
    );
  }
  if (record.target.pr !== null) {
    const pull = await observeCandidatePull(deps, context, record, config);
    if ("kind" in pull) return pull;
  }

  const input = await readCandidateReviewInput(deps, context, record);
  if ("kind" in input) return input;
  const outgoing = await reconcileOutgoingCandidateAttempt(
    deps,
    context,
    record,
    input,
  );
  if (outgoing !== null) return outgoing;
  const ready = await readCandidateReviewPhase(input, "ready");
  if (ready !== null) {
    return ready.kind !== "issue_candidate_review"
      ? ready
      : finishCandidateReview(deps, context, record, config, input, ready);
  }
  const running = await readCandidateReviewPhase(input, "running");
  if (running !== null) {
    return running.kind !== "issue_candidate_review"
      ? running
      : recoverCandidateAttempt(deps, context, record, config, input, running);
  }
  const existing = await readCandidateReviewPhase(input, "intent");
  if (existing !== null && existing.kind !== "issue_candidate_review") {
    return existing;
  }
  if (existing !== null) {
    if (existing.attempt === undefined) {
      return candidateReviewDeferred(
        "legacy candidate review intent has no recorded settle deadline",
      );
    }
    if (deps.clock.now() >= existing.attempt.settleBy) {
      const reconciled = await reconcileCandidateAttempt(
        deps,
        context,
        record,
        input,
        existing,
      );
      return reconciled.kind === "issue_candidate_review"
        ? finishCandidateReview(
          deps,
          context,
          record,
          config,
          input,
          reconciled,
        )
        : reconciled;
    }
  }
  const runLatestStartAt = Math.min(
    context.bounds.modelCutoff,
    context.bounds.runDeadline - OPERATION_MARGIN_MS - REVIEW_BOUND_MS,
  );
  const latestStartAt = existing?.attempt?.latestStartAt ?? runLatestStartAt;
  const settleBy = existing?.attempt?.settleBy ??
    latestStartAt + REVIEW_BOUND_MS;
  if (
    deps.clock.now() >= Math.min(runLatestStartAt, latestStartAt) ||
    settleBy > context.bounds.runDeadline - OPERATION_MARGIN_MS
  ) {
    return candidateReviewDeferred(
      "candidate review cannot fit the remaining run bounds",
    );
  }
  const acquired = input.port.acquireCheckout?.();
  if (acquired?.ok === false) {
    return candidateReviewDeferred(acquired.error.detail);
  }
  using checkout = acquired?.value;
  const intent = await prepareReviewIntent(
    deps,
    context,
    record,
    input,
    existing,
    latestStartAt,
    settleBy,
  );
  if (intent.kind !== "issue_candidate_review") return intent;
  const restored = await input.port.restore(record);
  if (!restored.ok) {
    return candidateReviewDeferred("preserved candidate could not be restored");
  }
  const cooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (cooling.kind !== "ok") return cooling;
  if (deps.clock.now() >= latestStartAt) {
    return candidateReviewDeferred(
      "candidate review crossed its start deadline",
    );
  }
  if (record.target.pr !== null) {
    const pull = await observeCandidatePull(deps, context, record, config);
    if ("kind" in pull) return pull;
  }
  const reserved = await deps.budget.reserveModelStart(
    reservationRequest(intent),
  );
  if (reserved.status !== "admitted" && reserved.status !== "duplicate") {
    return candidateReviewDeferred("candidate review admission unavailable");
  }
  if (
    !matchesReservation(reserved.reservation, intent) ||
    reserved.reservation.outcome !== "reserved"
  ) {
    return candidateReviewDeferred(
      "candidate review reservation is already settled",
    );
  }
  const fresh = await loadSnapshot(deps, context.bounds);
  if (fresh === null || !sameWork(fresh, record)) {
    return candidateReviewDeferred(
      "candidate review work changed after admission",
    );
  }
  const submitGuard = await guardQueueOperation(deps, fresh, record, "resume");
  if (submitGuard !== null) return submitGuard;
  if (record.target.pr !== null) {
    const pull = await observeCandidatePull(deps, fresh, record, config);
    if ("kind" in pull) return pull;
  }
  if (deps.clock.now() >= latestStartAt) {
    return candidateReviewDeferred(
      "candidate review crossed its start deadline after admission",
    );
  }
  // The service atomically claims the native start by appending the running
  // execution row and writes a ready result only after native lifecycle proof.
  const request = {
    record,
    intent,
    task: input.task,
    latestStartAt,
    settleBy,
  };
  if (checkout !== undefined) {
    const queued = await checkout.submit(request);
    if (!queued.ok) {
      return candidateReviewDeferred("candidate native submission unavailable");
    }
  } else {
    await input.port.run(request).catch(() => undefined);
  }

  const observed = await readCandidateReviewPhase(input, "ready");
  if (observed !== null) {
    return observed.kind !== "issue_candidate_review"
      ? observed
      : finishCandidateReview(deps, fresh, record, config, input, observed);
  }
  const started = await readCandidateReviewPhase(input, "running");
  if (started === null) {
    return candidateReviewDeferred("candidate review start is not confirmed");
  }
  return started.kind !== "issue_candidate_review"
    ? started
    : recoverCandidateAttempt(deps, fresh, record, config, input, started);
}
