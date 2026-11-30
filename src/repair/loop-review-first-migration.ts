import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  allReservationsV1,
  type RepairStateSnapshotV1,
} from "../contracts/state-snapshots.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { hasTakeoverCustody } from "../github/existing-pr-takeover-provenance.ts";
import { CI_PRE_REVIEW_PENDING_PREFIX } from "./ci-first-policy.ts";
import { completeHumanMerge } from "./human-merge.ts";
import {
  holdIssueCandidate,
  REVIEW_FIRST_MIGRATED_REF,
} from "./issue-candidate-markers.ts";
import {
  candidateBranch,
  pullRequestIntentKey,
  pushIntentKey,
} from "./keys.ts";
import { checkGithubCooldown } from "./loop-bounds.ts";
import { checkExistingPrCustody } from "./loop-existing-pr.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
import {
  acknowledgedIssueCandidate,
  verifyMigrationCustody,
} from "./loop-review-first-migration-custody.ts";
import {
  configFor,
  mergeEvidence,
  retireClosedPublication,
  sameRepositoryIdentity,
  withPublishedHead,
} from "./loop-records.ts";
import { persistTransition, replaceWorkMutation } from "./loop-state.ts";
import { readIssueTaskContext } from "./loop-task-context.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { RETIRED_TARGET_MESSAGE } from "./selection.ts";
import { markBlocked } from "./transitions.ts";
import { reviewAuthorizesMerge } from "./review-gate.ts";
import { latestCompletedReview } from "./review-round-cap.ts";
import { advanceToCorrection, clearIntent } from "./transitions.ts";

const LEGACY_REVIEW_PREFIX = "artifact:issue-review-first/v1/legacy-pr/";

function hasEvidence(record: WorkRecordV1, ref: string): boolean {
  return record.evidence.some((item) =>
    item.kind === "review_receipt" && item.ref === ref
  );
}

export function isReviewFirstMigrated(record: WorkRecordV1): boolean {
  return hasEvidence(record, REVIEW_FIRST_MIGRATED_REF);
}

function legacyReviewRef(record: WorkRecordV1): string {
  const { pr, base, head } = record.target;
  return LEGACY_REVIEW_PREFIX +
    [pr, record.counters.reviewRounds, base, head].join("/");
}

/** Only an unsubmitted legacy review gets the CI bypass. */
export function bypassLegacyReviewFirstCi(
  record: WorkRecordV1,
  snapshot?: RepairStateSnapshotV1,
): boolean {
  const { pr, base, head, candidateState } = record.target;
  if (
    record.source.kind !== "issue" || pr === null ||
    record.intent !== null || !isReviewFirstMigrated(record)
  ) return false;
  if (hasEvidence(record, legacyReviewRef(record))) return true;

  const prefix = LEGACY_REVIEW_PREFIX + pr + "/";
  const markers = record.evidence.filter((item) =>
    item.kind === "review_receipt" && item.ref.startsWith(prefix)
  );
  if (markers.length !== 1) return false;
  const fields = markers[0]!.ref.slice(prefix.length).split("/");
  const [roundText, originalBase, originalHead] = fields;
  const firstRound = Number(roundText);
  const currentRound = record.counters.reviewRounds;
  if (
    fields.length !== 3 || !Number.isSafeInteger(firstRound) ||
    firstRound < 0 || firstRound > currentRound ||
    String(firstRound) !== roundText || !isGitSha(originalBase) ||
    !isGitSha(originalHead)
  ) return false;

  // A real base refresh before the first submission changes head and base
  // without spending a round. The freshness gate still proves its new tuple.
  const operation = candidateState?.preserved?.operationKey;
  if (
    (originalBase !== base || originalHead !== head) &&
    (operation === undefined || !operation.startsWith(`base_refresh:${pr}:`) ||
      !operation.endsWith(`:${base}`))
  ) return false;
  if (firstRound === currentRound) return true;
  if (snapshot === undefined) return false;

  // The legacy admission path advances its round even after a proven
  // never-submitted disposition. Those ledger rows cannot end the bypass.
  const intervening = allReservationsV1(snapshot).filter((row) =>
    row.purpose === "review_request" && row.taskId === record.id &&
    sameRepositoryIdentity(row.repository, record.repository) &&
    row.attempt > firstRound && row.attempt <= currentRound
  );
  return new Set(intervening.map((row) => row.attempt)).size ===
      currentRound - firstRound &&
    intervening.every((row) => row.outcome === "confirmed_not_submitted");
}

function publicationIntent(record: WorkRecordV1): boolean {
  const intent = record.intent;
  return intent?.kind === "push" || intent?.kind === "pull_request";
}

/** Existing PR stages and the waits written ahead of review by CI-first. */
export function needsReviewFirstMigration(record: WorkRecordV1): boolean {
  const { target, intent, nextStep, wait, blocker } = record;
  if (
    record.source.kind !== "issue" || target.head === null ||
    target.head === target.base || target.branch === null ||
    isReviewFirstMigrated(record)
  ) return false;
  if (nextStep === "blocked") {
    return target.pr !== null && intent === null && blocker?.kind === "other" &&
      blocker.message.startsWith(CI_PRE_REVIEW_PENDING_PREFIX);
  }
  if (nextStep === "review") {
    return target.pr !== null || intent?.kind === "review_request";
  }
  if (nextStep === "delivery") return target.pr !== null;
  return nextStep === "work" &&
    (intent?.kind === "review_request" || publicationIntent(record) ||
      (intent === null && target.pr !== null &&
        (wait === null || wait.reason === "ci_pending" ||
          wait.reason === "unavailable")));
}

function deferred(detail: string): StepResultV1 {
  return { kind: "deferred", detail };
}

function exactPublicationIntent(record: WorkRecordV1, head: GitSha): boolean {
  const intent = record.intent;
  if (intent?.kind !== "pull_request" && intent?.kind !== "push") return false;
  return intent.key ===
      (intent.kind === "pull_request"
        ? pullRequestIntentKey(head, record.target.retiredOwnPr)
        : pushIntentKey(head)) &&
    intent.branch === record.target.branch &&
    intent.expectedHead === head &&
    intent.observedBase === record.target.base &&
    intent.pr === null && intent.requestId === null && intent.resultId === null;
}

function noteObservation(
  record: WorkRecordV1,
  now: number,
  firstReview: boolean,
): WorkRecordV1 {
  return {
    ...record,
    evidence: mergeEvidence(record.evidence, [
      { kind: "review_receipt", ref: REVIEW_FIRST_MIGRATED_REF },
      ...(firstReview
        ? [{ kind: "review_receipt" as const, ref: legacyReviewRef(record) }]
        : []),
    ]),
    updatedAt: now,
  };
}

function exactPull(
  record: WorkRecordV1,
  pull: GitHubPullRequestV1,
  expectedPr: number | null,
  branch: string,
  baseBranch: string,
  publicationIdentity: string | undefined,
  priorIssuePublicationIdentity: string | undefined,
  takeover: boolean,
): boolean {
  return (expectedPr === null || pull.number === expectedPr) &&
    pull.headRef === branch && pull.baseRef === baseBranch &&
    (takeover ||
      (publicationIdentity !== undefined &&
        (pull.author === publicationIdentity ||
          (record.target.pr === pull.number &&
            pull.author === priorIssuePublicationIdentity)) &&
        pull.body === `Resolves #${record.related.issueNumber}`));
}

function reviewPending(context: LoopContextV1, record: WorkRecordV1): boolean {
  const { intent, wait, target, counters } = record;
  return intent?.kind === "review_request" ||
    wait?.reason === "review_pending" ||
    (record.nextStep === "review" && wait?.reason === "review_quota") ||
    allReservationsV1(context.snapshot).some((row) =>
      row.purpose === "review_request" && row.taskId === record.id &&
      sameRepositoryIdentity(row.repository, record.repository) &&
      row.head === target.head && row.outcome === "reserved" &&
      row.attempt === counters.reviewRounds + 1
    );
}

function acknowledge(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  observedStateHead: GitSha | null,
): Promise<StepResultV1> {
  if (deps.clock.now() >= context.bounds.runDeadline) {
    return Promise.resolve({
      kind: "margin",
      detail: "legacy migration crossed run deadline",
    });
  }
  return persistTransition(
    deps,
    context,
    replaceWorkMutation(record),
    observedStateHead ?? undefined,
  );
}

async function observeMergedPull(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  pull: GitHubPullRequestV1,
  observedStateHead: GitSha | null,
): Promise<StepResultV1> {
  const actor = pull.mergedBy;
  const mergeSha = pull.mergeSha;
  if (mergeSha === null) {
    return deferred("legacy pull request merge identity unavailable");
  }
  if (
    actor == null || actor.length === 0 ||
    actor === deps.github.publicationIdentity ||
    actor.endsWith("[bot]")
  ) {
    // Existing autonomous merge proof still owns its reconciliation.
    return record.nextStep === "delivery" && record.intent?.kind === "merge"
      ? acknowledge(
        deps,
        context,
        noteObservation(record, deps.clock.now(), false),
        observedStateHead,
      )
      : deferred("legacy pull request merge requires trusted reconciliation");
  }
  const tree = await deps.github.readCommitTree?.(mergeSha);
  if (tree?.ok !== true || tree.value === null) {
    return deferred("legacy pull request landed tree unavailable");
  }

  let owned = record;
  if (record.target.pr !== pull.number || publicationIntent(record)) {
    const now = deps.clock.now();
    // A restart after association re-enters this observation with the real PR.
    // No new review intent is written for a human landing.
    owned = {
      ...advanceToCorrection(
        publicationIntent(record) ? clearIntent(record, now) : record,
        now,
      ),
      target: { ...record.target, pr: pull.number },
      nextStep: "review",
    };
    const claimed = await acknowledge(deps, context, owned, observedStateHead);
    if (claimed.kind !== "progress") return claimed;
  }
  return completeHumanMerge(deps, context, owned, pull, mergeSha);
}

/** Observe the old external effects, then claim the transition with one state CAS. */
export async function migrateReviewFirstRecord(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1 | null> {
  if (!needsReviewFirstMigration(record)) return null;
  const observedStateHead = context.head;
  const config = configFor(deps, record.repository);
  const { branch, head, pr, candidateState } = record.target;
  if (config === null || branch === null || head === null) {
    return deferred("legacy review migration target unavailable");
  }
  const takeover = hasTakeoverCustody(record);
  if (
    !takeover && (branch !== candidateBranch(record.id) ||
      deps.github.publicationIdentity === undefined)
  ) {
    return deferred("legacy review publication authority unavailable");
  }
  const intent = record.intent;
  const expectedPr = pr ??
    (intent?.kind === "review_request" ? intent.pr : null);
  if (
    (publicationIntent(record) && !exactPublicationIntent(record, head)) ||
    (intent?.kind === "review_request" &&
      (intent.pr === null || intent.pr !== expectedPr ||
        intent.branch !== branch ||
        intent.expectedHead !== head ||
        intent.observedBase !== record.target.base))
  ) return deferred("legacy review operation identity drift");

  if (expectedPr === null && !publicationIntent(record)) {
    return deferred("legacy review publication intent unavailable");
  }
  const cooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (cooling.kind !== "ok") {
    return { kind: cooling.kind, detail: cooling.detail };
  }

  const lookup = expectedPr === null
    ? await deps.github.findPullRequestByHeadRef(branch)
    : await deps.github.readPullRequest(expectedPr);
  if (!lookup.ok || (lookup.value === null && expectedPr !== null)) {
    return deferred("legacy pull request observation unavailable");
  }
  // The collection can omit merge actor and other terminal metadata. A lost
  // create reply always adopts from the exact numbered read.
  const exact = expectedPr === null && lookup.value !== null
    ? await deps.github.readPullRequest(lookup.value.number)
    : lookup;
  if (!exact.ok || (lookup.value !== null && exact.value === null)) {
    return deferred("legacy pull request readback unavailable");
  }
  let pull = exact.value;
  const savedPredecessor = candidateState?.publishedHead;
  const unpublishedSuccessor = !takeover && pr !== null &&
    pull?.state === "open" && savedPredecessor != null &&
    savedPredecessor !== head && pull.head === savedPredecessor &&
    (intent?.kind === "push" || acknowledgedIssueCandidate(context, record));
  if (pull !== null) {
    if (
      !exactPull(
        record,
        pull,
        expectedPr ?? lookup.value?.number ?? null,
        branch,
        config.baseBranch,
        deps.github.publicationIdentity,
        deps.github.priorIssuePublicationIdentity,
        takeover,
      ) ||
      ((pull.state !== "merged" || expectedPr === null) &&
        pull.head !== head && !unpublishedSuccessor)
    ) return deferred("legacy pull request identity drift");
    if (pull.number === record.target.retiredOwnPr) {
      // The existing finder refuses multiple closed matches. Its sole
      // authenticated retired PR is evidence of the earlier publication.
      if (
        expectedPr !== null || pull.state !== "closed" || pull.mergeSha !== null
      ) {
        return deferred("legacy pull request was already retired");
      }
      pull = null;
    }

    // A proven human landing owns its history even if the branch was deleted.
    if (pull?.state === "merged" && !takeover) {
      return observeMergedPull(deps, context, record, pull, observedStateHead);
    }
  }

  const queue = await guardQueueOperation(
    deps,
    context,
    record,
    "resume",
    pull?.head ?? candidateState?.publishedHead ?? head,
  );
  if (queue !== null) return queue;
  if (takeover) {
    const custody = await checkExistingPrCustody(
      deps,
      context,
      record,
      "review",
    );
    if (custody !== null) return custody;
  }

  const task = await readIssueTaskContext(deps, record);
  if (task === null || typeof task === "string") {
    return deferred("legacy review source issue unavailable");
  }

  const branchRef = await deps.github.readRef(`refs/heads/${branch}`);
  if (!branchRef.ok) return deferred("legacy publication branch unavailable");
  if (
    branchRef.value !== null
      ? branchRef.value.sha !== (unpublishedSuccessor ? savedPredecessor : head)
      : pull !== null || candidateState?.publishedHead != null ||
        intent?.kind !== "push"
  ) return deferred("legacy publication branch identity drift");

  if (pull?.state === "open") {
    const base = await deps.github.readRef(`refs/heads/${config.baseBranch}`);
    if (!base.ok || base.value === null || base.value.sha !== pull.base) {
      return deferred("legacy pull request base observation unavailable");
    }
  }

  if (
    !await verifyMigrationCustody(
      deps,
      context,
      record,
      pull,
      head,
      task.statement,
    )
  ) {
    return deferred("legacy candidate custody unavailable");
  }

  const now = deps.clock.now();
  const publishedObserved = !unpublishedSuccessor &&
    branchRef.value?.sha === head;
  const proposed = publicationIntent(record)
    ? publishedObserved
      ? withPublishedHead(record, head, now)
      : clearIntent(record, now)
    : publishedObserved && intent === null && candidateState !== undefined &&
        candidateState.publishedHead !== head
    ? withPublishedHead(record, head, now)
    : record;
  const associated: WorkRecordV1 =
    pull === null || pull.number === proposed.target.pr
      ? proposed
      : { ...proposed, target: { ...proposed.target, pr: pull.number } };

  let next: WorkRecordV1;
  let firstReview = false;
  if (pull?.state === "closed") {
    if (
      takeover || pull.mergeSha !== null ||
      associated.target.candidateState?.preserved == null
    ) {
      return deferred(
        "closed legacy pull request requires custody reconciliation",
      );
    }
    // An existing journal keeps its own charge and closed-PR recovery path.
    next = reviewPending(context, associated) || associated.intent !== null
      ? associated
      : holdIssueCandidate(
        retireClosedPublication(advanceToCorrection(associated, now), now),
        now,
      );
  } else if (
    pull === null && task.state === "closed" && publicationIntent(record)
  ) {
    // The all-states PR observation found no landing for this exact intent.
    // Complete ordinary source retirement after that proof, without opening a PR.
    next = markBlocked(
      clearIntent(associated, now),
      "other",
      RETIRED_TARGET_MESSAGE,
      now,
    );
  } else if (pull === null || unpublishedSuccessor) {
    if (associated.target.candidateState?.preserved == null) {
      return deferred("legacy unpublished candidate custody unavailable");
    }
    if (task.state !== "open" || !task.admitted) {
      return deferred("legacy candidate source issue is not eligible");
    }
    next = holdIssueCandidate(associated, now);
  } else if (
    reviewPending(context, associated) ||
    associated.nextStep === "delivery" || associated.intent !== null
  ) {
    next = associated;
  } else {
    if (pull.mergeSha !== null) {
      return deferred("legacy pull request state conflict");
    }
    const latest = latestCompletedReview(context.snapshot, associated);
    const accepted = reviewAuthorizesMerge(
      latest,
      associated,
      deps.github.reviewerIdentity,
      task.statement,
    );
    if (!accepted && (task.state !== "open" || !task.admitted)) {
      return deferred("legacy review source issue is not eligible");
    }
    next = accepted
      ? {
        ...advanceToCorrection(associated, now),
        nextStep: "delivery",
        wait: associated.wait?.reason === "ci_pending" ? associated.wait : null,
      }
      : advanceToCorrection(associated, now);
    firstReview = !accepted && latest?.pullRequest.base !== record.target.base;
  }

  return acknowledge(
    deps,
    context,
    noteObservation(next, now, firstReview),
    observedStateHead,
  );
}
