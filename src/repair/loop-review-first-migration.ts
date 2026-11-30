import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  allReservationsV1,
  type RepairStateSnapshotV1,
} from "../contracts/state-snapshots.ts";
import type { GitHubPullRequestV1 } from "../contracts/ports.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { hasTakeoverCustody } from "../github/existing-pr-takeover-provenance.ts";
import { completeHumanMerge } from "./human-merge.ts";
import {
  holdIssueCandidate,
  REVIEW_FIRST_MIGRATED_REF,
} from "./issue-candidate-markers.ts";
import { candidateBranch } from "./keys.ts";
import { checkGithubCooldown } from "./loop-bounds.ts";
import { checkExistingPrCustody } from "./loop-existing-pr.ts";
import { guardQueueOperation } from "./loop-queue-guard.ts";
import {
  acknowledgedIssueCandidate,
  verifyMigrationBase,
  verifyMigrationCustody,
} from "./loop-review-first-migration-custody.ts";
import {
  configFor,
  mergeEvidence,
  releaseRequestMatchesDelivery,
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
import {
  classifyReviewFirstMigration,
  exactLegacyPublicationIntent,
  hasReviewFirstEvidence,
  isReviewFirstMigrated,
  LEGACY_REVIEW_PREFIX,
  legacyReviewRef,
} from "./review-first-migration-classification.ts";
import { latestCompletedReview } from "./review-round-cap.ts";
import { advanceToCorrection, clearIntent } from "./transitions.ts";

export { isReviewFirstMigrated };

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
  if (hasReviewFirstEvidence(record, legacyReviewRef(record))) return true;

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

/** Keep existing callers on the positive stored-state classifier. */
export function needsReviewFirstMigration(record: WorkRecordV1): boolean {
  return classifyReviewFirstMigration(record).decision === "migrate";
}

function deferred(detail: string): StepResultV1 {
  return { kind: "deferred", detail };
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

function hasExistingOperation(
  context: LoopContextV1,
  record: WorkRecordV1,
): boolean {
  return context.snapshot.releaseRequests.some((request) =>
    releaseRequestMatchesDelivery(request, record)
  ) || latestCompletedReview(context.snapshot, record) !== null ||
    allReservationsV1(context.snapshot).some((row) =>
      row.purpose === "review_request" && row.taskId === record.id &&
      sameRepositoryIdentity(row.repository, record.repository) &&
      row.head === record.target.head &&
      row.outcome !== "confirmed_not_submitted"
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
): Promise<StepResultV1 | null> {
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
    return null;
  }
  const tree = await deps.github.readCommitTree?.(mergeSha);
  if (tree?.ok !== true || tree.value === null) {
    return deferred("legacy pull request landed tree unavailable");
  }

  let owned = record;
  if (record.target.pr !== pull.number || record.intent !== null) {
    const now = deps.clock.now();
    // A restart after association re-enters this observation with the real PR.
    // No new review intent is written for a human landing.
    owned = {
      ...advanceToCorrection(clearIntent(record, now), now),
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
  const selection = classifyReviewFirstMigration(record);
  if (selection.decision === "leave") return null;
  if (
    (selection.reason === "legacy_publication_wait" ||
      selection.reason === "preserved_unpublished") &&
    record.wait?.until != null && record.wait.until > deps.clock.now()
  ) return null;
  const observedStateHead = context.head;
  const config = configFor(deps, record.repository);
  const { branch, head, pr, candidateState } = record.target;
  if (config === null || branch === null || head === null) return null;
  const takeover = hasTakeoverCustody(record);
  if (!takeover && branch !== candidateBranch(record.id)) return null;
  if (!takeover && deps.github.publicationIdentity === undefined) {
    return deferred("legacy review publication authority unavailable");
  }
  const intent = record.intent;
  const continuingPublication = exactLegacyPublicationIntent(record, head);
  if (hasExistingOperation(context, record)) return null;
  const expectedPr = pr;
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
  const noCurrentPublication = pull === null && continuingPublication;
  let sourceGone = task !== null && typeof task === "object" &&
    task.state === "closed";
  if (noCurrentPublication && task === "missing") {
    // Intake can hide an existing opted-out issue. Retire only after an
    // unfiltered native read proves absence or closure of this exact number.
    const issueNumber = record.related.issueNumber!;
    const native = await deps.github.readUnfilteredIssue?.(issueNumber);
    if (
      native?.ok !== true ||
      (native.value !== null && native.value.number !== issueNumber)
    ) return deferred("legacy source issue existence unavailable");
    sourceGone = native.value === null || native.value.state === "closed";
  }
  const now = deps.clock.now();
  if (noCurrentPublication && sourceGone) {
    // A complete all-states lookup exhausted the exact publication identity.
    // A proved absent source now follows the ordinary retirement disposition.
    return acknowledge(
      deps,
      context,
      noteObservation(
        markBlocked(
          clearIntent(record, now),
          "other",
          RETIRED_TARGET_MESSAGE,
          now,
        ),
        now,
        false,
      ),
      observedStateHead,
    );
  }
  if (task === null || task === "read_failed" || task === "malformed") {
    return deferred("legacy review source issue unavailable");
  }
  if (task === "missing" || task.state !== "open" || !task.admitted) {
    return null;
  }

  const branchRef = await deps.github.readRef(`refs/heads/${branch}`);
  if (!branchRef.ok) return deferred("legacy publication branch unavailable");
  if (
    branchRef.value === null && pull?.state === "closed" &&
    pull.mergeSha === null && !takeover
  ) {
    // The same fresh-start disposition as closed-existing-head recovery.
    const restarted = advanceToCorrection(clearIntent(record, now), now);
    return acknowledge(
      deps,
      context,
      noteObservation(
        {
          ...restarted,
          target: {
            ...restarted.target,
            checkpoint: null,
            head: null,
            pr: null,
            candidateState: { preserved: null, publishedHead: null },
          },
        },
        now,
        false,
      ),
      observedStateHead,
    );
  }
  if (
    branchRef.value !== null
      ? branchRef.value.sha !== (unpublishedSuccessor ? savedPredecessor : head)
      : pull !== null || candidateState?.publishedHead != null ||
        (!continuingPublication && selection.reason !== "preserved_unpublished")
  ) return deferred("legacy publication branch identity drift");

  if (pull?.state === "open") {
    const base = await verifyMigrationBase(
      deps,
      context,
      config.baseBranch,
      pull.base,
    );
    if (base !== null) return base;
  }

  const publishedObserved = !unpublishedSuccessor &&
    branchRef.value?.sha === head;
  const proposed = continuingPublication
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

  if (hasExistingOperation(context, associated)) return null;
  if (
    !await verifyMigrationCustody(deps, associated, pull, head)
  ) return deferred("legacy candidate custody unavailable");

  let next: WorkRecordV1;
  let firstReview = false;
  if (pull?.state === "closed") {
    if (
      takeover || pull.mergeSha !== null ||
      associated.target.candidateState?.preserved == null
    ) return null;
    next = holdIssueCandidate(
      retireClosedPublication(advanceToCorrection(associated, now), now),
      now,
    );
  } else if (pull === null || unpublishedSuccessor) {
    if (associated.target.candidateState?.preserved == null) {
      return deferred("legacy unpublished candidate custody unavailable");
    }
    next = holdIssueCandidate(associated, now);
  } else {
    if (
      pull.mergeSha !== null ||
      selection.reason === "preserved_unpublished"
    ) return null;
    next = advanceToCorrection(associated, now);
    firstReview = true;
  }

  return acknowledge(
    deps,
    context,
    noteObservation(next, now, firstReview),
    observedStateHead,
  );
}
