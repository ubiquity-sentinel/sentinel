import { rowStateError } from "./loop-types.ts";
import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import type {
  IssueCandidateBoundV1,
  IssueCandidateReadyV1,
} from "../contracts/issue-candidate-review.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports-github-requests.ts";
import { portError, portOk } from "../contracts/ports.ts";
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import {
  parseReviewReceiptV1,
  type ReviewReceiptV1,
} from "../contracts/review-receipt.ts";
import { findReservationV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  candidatePullAuthorMatches,
  candidateReviewOperationRound,
  checkCandidateVerdictCapacity,
  readCandidateVerdictBindings,
} from "../github/candidate-verdict-evidence.ts";
import {
  operationKeyOfReviewRequest,
  prioritySeverity,
  reviewRecordId,
} from "../github/review-normalize.ts";
import { findingMessage } from "../github/review-result-parser.ts";
import type { PublicationEffectGuard } from "../github/port-publication.ts";
import { completeHumanMerge } from "./human-merge.ts";
import {
  clearIssueCandidateMode,
  isIssueCandidateHeld,
  isIssueCandidateMode,
  issueReviewFirstEnabled,
  REVIEW_FIRST_MIGRATED_REF,
} from "./issue-candidate-markers.ts";
import {
  reviewEvidenceRef,
  reviewOperationKey,
  reviewReceiptId,
} from "./keys.ts";
import { checkGithubCooldown } from "./loop-bounds.ts";
import {
  candidateReviewDeferred,
  candidateReviewDisposition,
  type CandidateReviewInput,
  guardCandidateVerdictTask,
  nativeCandidateCompletion,
  readCandidateReviewInput,
  readCandidateReviewPhase,
} from "./loop-candidate-review-binding.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
import { mergeEvidence, sameRepositoryIdentity } from "./loop-records.ts";
import {
  persistTransition,
  persistWork,
  replaceWorkMutation,
  synchronizeSnapshot,
} from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { reviewAuthorizesMerge } from "./review-gate.ts";
import { advanceToDelivery, clearIntent, markBlocked } from "./transitions.ts";

export function matchesIssuePullPublication(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
  pull: GitHubPullRequestV1,
): boolean {
  return candidatePullAuthorMatches(
    pull.author,
    deps.github.publicationIdentity,
    deps.github.priorIssuePublicationIdentity,
    record.target.pr === pull.number,
  ) &&
    pull.body === `Resolves #${record.related.issueNumber}` &&
    pull.headRef === record.target.branch &&
    pull.baseRef === config.baseBranch &&
    (record.target.pr === null || record.target.pr === pull.number);
}

export function isOwnCandidatePull(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
  pull: GitHubPullRequestV1,
): boolean {
  return pull.number !== record.target.retiredOwnPr &&
    matchesIssuePullPublication(deps, record, config, pull);
}

export async function observeCandidatePull(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<GitHubPullRequestV1 | StepResultV1> {
  if (record.target.pr === null) {
    return candidateReviewDeferred(
      "candidate pull request identity unavailable",
    );
  }
  const cooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (cooling.kind !== "ok") return cooling;
  const result = await deps.github.readPullRequest(record.target.pr);
  if (!result.ok || result.value === null) {
    return candidateReviewDeferred("candidate pull request unavailable");
  }
  const pull = result.value;
  const publishedHead = record.target.candidateState?.publishedHead;
  if (
    !isOwnCandidatePull(deps, record, config, pull) ||
    (pull.head !== record.target.head && pull.head !== publishedHead)
  ) {
    return candidateReviewDeferred("candidate pull request identity mismatch");
  }
  if (pull.state === "merged" && pull.mergeSha !== null) {
    return completeHumanMerge(deps, context, record, pull, pull.mergeSha);
  }
  if (pull.state === "closed" && pull.mergeSha === null) {
    const now = deps.clock.now();
    return persistWork(
      deps,
      context,
      markBlocked(
        clearIntent(record, now),
        "other",
        "candidate pull request closed unmerged before review binding",
        now,
      ),
    );
  }
  if (pull.state !== "open" || pull.mergeSha !== null) {
    return candidateReviewDeferred(
      "candidate pull request terminal state is incomplete",
    );
  }
  return pull;
}

interface PublicationProof {
  input: CandidateReviewInput;
  ready: IssueCandidateReadyV1;
}

export async function candidatePublicationProof(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<PublicationProof | StepResultV1> {
  if (!isIssueCandidateHeld(record)) {
    return rowStateError(
      "candidate publication rollback hold missing",
      "review_first_invalid_operation",
      record.id,
    );
  }
  const input = await readCandidateReviewInput(deps, context, record);
  if ("kind" in input) return input;
  const ready = await readCandidateReviewPhase(input, "ready");
  if (ready === null) {
    return candidateReviewDeferred(
      "candidate publication awaits accepted review",
    );
  }
  if (ready.kind !== "issue_candidate_review") return ready;
  if (
    !await nativeCandidateCompletion(ready) ||
    candidateReviewDisposition(ready, input.task).kind !== "accept"
  ) {
    return candidateReviewDeferred(
      "candidate publication requires a completed accepting review",
    );
  }
  const capacity = await checkCandidateVerdictCapacity(
    ready,
    deps.github.reviewerIdentity,
  );
  if (!capacity.ok) return candidateReviewDeferred(capacity.error.detail);
  const current = await synchronizeSnapshot(deps, context);
  if (current.status !== "ok") {
    return candidateReviewDeferred(
      "candidate publication state is unavailable or changed",
    );
  }
  const latest = current.snapshot.work.find((work) => work.id === record.id);
  if (
    latest === undefined || !isIssueCandidateHeld(latest) ||
    latest.target.head !== record.target.head ||
    latest.target.base !== record.target.base ||
    latest.target.pr !== record.target.pr ||
    latest.target.retiredOwnPr !== record.target.retiredOwnPr ||
    latest.target.branch !== record.target.branch ||
    latest.related.issueNumber !== input.binding.issueNumber ||
    canonicalStringify(latest.intent) !== canonicalStringify(record.intent) ||
    canonicalStringify(latest.target.candidateState ?? null) !==
      canonicalStringify(record.target.candidateState ?? null) ||
    ready.round > latest.counters.reviewRounds
  ) {
    return candidateReviewDeferred("candidate publication identity changed");
  }
  const reservation = findReservationV1(current.snapshot, ready.reservationId);
  if (
    !reservation || reservation.taskId !== record.id ||
    !sameRepositoryIdentity(reservation.repository, record.repository) ||
    reservation.head !== input.binding.head ||
    reservation.attempt !== ready.round ||
    reservation.purpose !== "review_request" ||
    (reservation.outcome !== "submitted" && reservation.outcome !== "ambiguous")
  ) {
    return rowStateError(
      "candidate publication review charge is unproved",
      "review_first_accounting",
      record.id,
    );
  }
  if (deps.clock.now() >= context.bounds.runDeadline) {
    return {
      kind: "margin",
      detail: "candidate publication crossed the run deadline",
    };
  }
  return { input, ready };
}

/** Verify accepted evidence and pass its task guard to the publication adapter. */
export async function guardCandidatePublication(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<StepResultV1 | PublicationEffectGuard> {
  if (!isIssueCandidateMode(record)) {
    // A legacy row may observe its already-open PR while it is being migrated.
    // Neither a missing V1 descriptor nor an unclaimed old intent authorizes
    // a new branch update or PR creation in a review-first runtime.
    const writing = record.target.pr === null ||
      record.intent?.kind === "push" ||
      record.intent?.kind === "pull_request";
    return writing && record.source.kind === "issue" &&
        issueReviewFirstEnabled(deps)
      ? candidateReviewDeferred(
        "issue publication requires a reviewed candidate in custody",
      )
      : {};
  }
  const proof = await candidatePublicationProof(deps, context, record);
  if ("kind" in proof) return proof;
  if (record.target.pr !== null) {
    const pull = await observeCandidatePull(deps, context, record, config);
    if ("kind" in pull) return pull;
  }
  const binding = proof.ready.binding;
  const guardTask = () =>
    guardCandidateVerdictTask(deps, context, record, binding);
  const refusal = await guardTask();
  if (refusal !== null) return refusal;
  return {
    beforePublicationEffect: async () =>
      (await guardTask()) === null ? portOk(undefined) : portError(
        "unavailable",
        "candidate task publication authority unavailable",
      ),
  };
}

function receiptMatchesReady(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  proof: PublicationProof,
  receipt: ReviewReceiptV1,
  id: string,
  operationKey: string,
  reviewId: number,
  bound: IssueCandidateBoundV1 | null,
): boolean {
  const { ready, input } = proof;
  const journalKey = operationKeyOfReviewRequest(receipt.requestId);
  const journalRound = journalKey === null
    ? null
    : candidateReviewOperationRound(
      journalKey,
      receipt.pullRequest.number,
      ready.binding.head,
    );
  const requestMatches = receipt.requestId === reviewRecordId(operationKey) ||
    (bound?.reviewId === reviewId && journalRound !== null &&
      journalRound >= ready.round &&
      journalRound < record.counters.reviewRounds);
  return receipt.id === id &&
    requestMatches &&
    receipt.resultId === ready.execution.resultId &&
    receipt.submittedAt === ready.requestedAt &&
    receipt.completedAt === ready.completedAt &&
    receipt.summary === ready.result.summary &&
    canonicalStringify(receipt.taskAcceptance ?? null) ===
      canonicalStringify(ready.result.taskAcceptance ?? null) &&
    receipt.findings.length === ready.result.findings.length &&
    receipt.findings.every((finding, index) => {
      const source = ready.result.findings[index];
      return finding.id === `github-review-${reviewId}-finding-${index}` &&
        finding.severity === prioritySeverity(source.priority) &&
        finding.path === source.path &&
        finding.message === findingMessage(source);
    }) &&
    reviewAuthorizesMerge(
      receipt,
      record,
      deps.github.reviewerIdentity,
      input.task,
    );
}

/** Finish PR binding only after the exact App COMMENT is authenticated and read back. */
export async function continueCandidatePublication(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  config: RepositoryConfigV1,
): Promise<StepResultV1> {
  const pull = await observeCandidatePull(deps, context, record, config);
  if ("kind" in pull) return pull;
  if (
    pull.head !== record.target.head ||
    record.target.candidateState?.publishedHead !== pull.head
  ) {
    return candidateReviewDeferred(
      "candidate pull request head is not published",
    );
  }
  const queue = await guardQueueOperation(
    deps,
    context,
    record,
    "publication",
    pull.head,
  );
  if (queue !== null) return queue;
  const proof = await candidatePublicationProof(deps, context, record);
  if ("kind" in proof) return proof;
  const { input, ready } = proof;
  const branch = await deps.github.readRef(`refs/heads/${pull.headRef}`);
  if (!branch.ok || branch.value?.sha !== pull.head) {
    return candidateReviewDeferred(
      "candidate review pull request branch moved",
    );
  }
  const operationKey = reviewOperationKey(
    pull.number,
    pull.head,
    record.counters.reviewRounds,
  );
  const id = await reviewReceiptId(operationKey, pull.head);
  const readyDigest = await canonicalStringifySha256(ready);
  const history = await readCandidateVerdictBindings(
    input.store,
    ready,
    pull.number,
    record.target.retiredOwnPr,
  );
  if (!history.ok) return candidateReviewDeferred(history.error.detail);
  const { current: bound, predecessor } = history.value;
  if (predecessor !== null) {
    const prior = await deps.github.readPullRequest(
      predecessor.pullRequestNumber,
    );
    const { retiredOwnPr: _, ...target } = record.target;
    if (
      !prior.ok || prior.value === null || prior.value.state !== "closed" ||
      prior.value.mergeSha !== null || prior.value.head !== pull.head ||
      !isOwnCandidatePull(
        deps,
        {
          ...record,
          target: { ...target, pr: predecessor.pullRequestNumber },
        },
        config,
        prior.value,
      )
    ) {
      return candidateReviewDeferred(
        "candidate replacement predecessor is not proved retired",
      );
    }
  }
  if (deps.clock.now() >= context.bounds.runDeadline) {
    return {
      kind: "margin",
      detail: "candidate review publication crossed the run deadline",
    };
  }
  const guardTask = () =>
    guardCandidateVerdictTask(deps, context, record, ready.binding);
  const commentGuard = await guardTask();
  if (commentGuard !== null) return commentGuard;
  const published = await input.port.publish({
    record,
    ready,
    task: input.task,
    operationKey,
    deadline: context.bounds.runDeadline,
  });
  if (!published.ok) {
    return candidateReviewDeferred(
      "candidate review COMMENT readback is unavailable",
    );
  }
  const { reviewId } = published.value;
  if (
    !Number.isSafeInteger(reviewId) || reviewId < 1 ||
    (bound !== null && bound.reviewId !== reviewId)
  ) {
    return rowStateError(
      "candidate review COMMENT identity mismatch",
      "review_first_invalid_evidence",
      record.id,
    );
  }
  let receipt: ReviewReceiptV1;
  try {
    receipt = parseReviewReceiptV1(published.value.receipt);
  } catch {
    return rowStateError(
      "candidate review pull request receipt is invalid",
      "review_first_invalid_evidence",
      record.id,
    );
  }
  if (
    !receiptMatchesReady(
      deps,
      record,
      proof,
      receipt,
      id,
      operationKey,
      reviewId,
      bound,
    )
  ) {
    return rowStateError(
      "candidate review pull request receipt binding mismatch",
      "review_first_invalid_evidence",
      record.id,
    );
  }
  if (bound === null) {
    const row: IssueCandidateBoundV1 = {
      version: ready.version,
      kind: ready.kind,
      ...(ready.attempt === undefined ? {} : { attempt: ready.attempt }),
      phase: "bound",
      binding: ready.binding,
      reservationId: ready.reservationId,
      requestId: ready.requestId,
      round: ready.round,
      requestedAt: ready.requestedAt,
      readyDigest,
      pullRequestNumber: pull.number,
      reviewId,
      boundAt: deps.clock.now(),
      ...(predecessor === null ? {} : {
        previousBindingDigest: await canonicalStringifySha256(predecessor),
      }),
    };
    const bindingGuard = await guardTask();
    if (bindingGuard !== null) return bindingGuard;
    const saved = await input.store.append(row);
    if (
      !saved.ok || (saved.value !== "applied" && saved.value !== "duplicate")
    ) {
      return candidateReviewDeferred(
        "candidate review pull request binding is unconfirmed",
      );
    }
  }
  const finalProof = await candidatePublicationProof(deps, context, record);
  if ("kind" in finalProof) return finalProof;
  if (
    finalProof.input.key !== input.key ||
    finalProof.input.attemptKey !== input.attemptKey ||
    await canonicalStringifySha256(finalProof.ready) !== readyDigest
  ) {
    return candidateReviewDeferred(
      "candidate review tuple changed during pull request binding",
    );
  }
  const finalPull = await observeCandidatePull(deps, context, record, config);
  if ("kind" in finalPull) return finalPull;
  if (finalPull.head !== pull.head) {
    return candidateReviewDeferred(
      "candidate pull request head changed during review binding",
    );
  }
  const prior = context.snapshot.reviews.find((review) =>
    review.id === receipt.id
  );
  if (prior && canonicalStringify(prior) !== canonicalStringify(receipt)) {
    return rowStateError(
      "candidate review pull request receipt already differs",
      "review_first_invalid_evidence",
      record.id,
    );
  }
  const now = deps.clock.now();
  const delivered = advanceToDelivery(
    clearIntent(clearIssueCandidateMode(record), now),
    now,
  );
  return persistTransition(
    deps,
    context,
    (draft) => {
      replaceWorkMutation({
        ...delivered,
        evidence: mergeEvidence(delivered.evidence, [
          { kind: "review_receipt", ref: reviewEvidenceRef(receipt.id) },
          {
            kind: "review_receipt",
            ref:
              `artifact:issue-review-first/v1/bound/${input.attemptKey}/${readyDigest}/${pull.number}`,
          },
          { kind: "review_receipt", ref: REVIEW_FIRST_MIGRATED_REF },
        ]),
      })(draft);
      if (!prior) draft.reviews.push(receipt);
    },
    undefined,
    guardTask,
  );
}
