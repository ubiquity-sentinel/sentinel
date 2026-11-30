import { type GitSha, isSha256Hex } from "../contracts/brands.ts";
import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import type { IssueCandidateReadyV1 } from "../contracts/issue-candidate-review.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import { TASK_ACCEPTANCE_ALREADY_SATISFIED_DETAIL } from "../contracts/review-task-acceptance.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  baseReviewOrigin,
  type CandidateBaseReviewMarker,
  candidateBaseReviewMarkerRef,
} from "./base-satisfaction-marker.ts";
import {
  clearIssueCandidateMode,
  isIssueCandidateHeld,
} from "./issue-candidate-markers.ts";
import {
  candidateBranch,
  candidatePreservationRef,
  implementationIntentKey,
  pullRequestIntentKey,
} from "./keys.ts";
import type { BaseTaskReviewGitHubV1 } from "./loop-base-satisfaction.ts";
import {
  candidateReviewDisposition,
  nativeCandidateCompletion,
} from "./loop-candidate-review-binding.ts";
import { isOwnCandidatePull } from "./loop-candidate-review-publication.ts";
import { configFor, sameRepositoryIdentity } from "./loop-records.ts";
import { persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { markBlocked } from "./transitions.ts";

async function branchCarries(
  deps: RepairCycleDepsV1,
  branch: string,
  head: GitSha,
): Promise<boolean> {
  const refName = `refs/heads/${branch}`;
  const ref = await deps.github.readRef(refName);
  return ref.ok && ref.value?.ref === refName && ref.value.sha === head;
}

async function noCurrentCandidatePull(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  branch: string,
  publishedHead: GitSha,
): Promise<boolean> {
  const found = await deps.github.findPullRequestByHeadRef(branch);
  if (!found.ok) return false;
  const pull = found.value;
  if (pull === null) return true;

  const { retiredOwnPr, ...target } = record.target;
  const config = configFor(deps, record.repository);
  if (
    config === null || branch !== candidateBranch(record.id) ||
    pull.number !== retiredOwnPr || pull.state !== "closed" ||
    pull.mergeSha !== null || pull.headRef !== branch ||
    pull.head !== publishedHead || publishedHead !== target.head
  ) return false;

  // The listing can rediscover the prior PR of a replacement. Authenticate
  // the recorded closed PR without assigning its number to the current row.
  const retired = await deps.github.readPullRequest(pull.number);
  if (
    !retired.ok || retired.value === null ||
    retired.value.number !== pull.number || retired.value.state !== "closed" ||
    retired.value.mergeSha !== null || retired.value.head !== publishedHead ||
    !isOwnCandidatePull(
      deps,
      { ...record, target: { ...target, pr: pull.number } },
      config,
      retired.value,
    )
  ) return false;
  return await branchCarries(deps, branch, publishedHead);
}

async function ownsOpenCandidatePredecessor(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
): Promise<boolean> {
  const { pr, branch, head, candidateState } = record.target;
  const published = candidateState?.publishedHead;
  const config = configFor(deps, record.repository);
  if (
    config === null || pr === null || branch !== candidateBranch(record.id) ||
    published == null || published === head
  ) return false;
  const read = await deps.github.readPullRequest(pr);
  const pull = read.ok ? read.value : null;
  return pull !== null && pull.state === "open" && pull.mergeSha === null &&
    pull.head === published && isOwnCandidatePull(deps, record, config, pull) &&
    await branchCarries(deps, branch, published);
}

/** A changed verdict can request an independent base review. */
export function routeCandidateToBaseSatisfaction(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  ready: IssueCandidateReadyV1,
): Promise<StepResultV1> {
  return beginCandidateBaseReview(deps, context, record, ready);
}

/** Called after publication reconciliation has proved current base inclusion. */
export async function routeIncludedCandidateToBaseSatisfaction(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  ready: IssueCandidateReadyV1,
  observedBase: GitSha,
): Promise<StepResultV1 | null> {
  const { intent, target } = record;
  if (
    target.pr !== null || target.head === null ||
    target.branch !== candidateBranch(record.id) ||
    target.candidateState?.publishedHead !== target.head ||
    intent?.kind !== "pull_request" || intent.branch !== target.branch ||
    intent.expectedHead !== target.head ||
    intent.observedBase !== target.base ||
    intent.key !== pullRequestIntentKey(target.head, target.retiredOwnPr) ||
    intent.pr !== null || intent.requestId !== null || intent.resultId !== null
  ) return null;
  return await beginCandidateBaseReview(
    deps,
    context,
    record,
    ready,
    observedBase,
  );
}

async function beginCandidateBaseReview(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
  ready: IssueCandidateReadyV1,
  includedBase?: GitSha,
): Promise<StepResultV1> {
  const now = deps.clock.now();
  const save = (next: WorkRecordV1) =>
    persistWork(deps, context, next, context.head ?? undefined);
  const park = (detail: string) =>
    save(markBlocked(record, "missing_evidence", detail, now));
  const numbered = record.target.pr !== null;
  const publishedHead = record.target.candidateState?.publishedHead;
  if (
    numbered && (publishedHead == null || publishedHead === record.target.head)
  ) {
    return park(TASK_ACCEPTANCE_ALREADY_SATISFIED_DETAIL);
  }
  if ((deps.github as BaseTaskReviewGitHubV1).baseTaskReview === undefined) {
    return park("independent base review capability unavailable");
  }

  const { binding } = ready;
  const { base, branch, candidateState, head } = record.target;
  const preserved = candidateState?.preserved;
  const producer = preserved?.operationKey.slice("impl:".length);
  const attemptKey = ready.requestId.slice("issue-review:".length);
  if (
    !isIssueCandidateHeld(record) ||
    (includedBase === undefined && record.intent !== null) || !preserved ||
    branch === null || !isSha256Hex(producer) || !isSha256Hex(attemptKey) ||
    !isSha256Hex(ready.reservationId) ||
    ready.requestId !== `issue-review:${attemptKey}` ||
    preserved.operationKey !== implementationIntentKey(producer) ||
    preserved.base !== base || preserved.head !== head ||
    preserved.ref !== await candidatePreservationRef(
        record.repository,
        record.id,
        preserved.operationKey,
      ) ||
    !sameRepositoryIdentity(binding.repository, record.repository) ||
    binding.taskId !== record.id ||
    binding.issueNumber !== record.related.issueNumber ||
    binding.base !== base || binding.head !== head ||
    binding.controllerRevision !== deps.controllerSha ||
    candidateReviewDisposition(ready, {
        issueNumber: binding.issueNumber,
        digest: binding.taskDigest,
      }).kind !==
      (includedBase === undefined ? "already_satisfied" : "accept") ||
    !await nativeCandidateCompletion(ready)
  ) {
    return park("independent base review candidate origin unavailable");
  }
  if (numbered) {
    if (!await ownsOpenCandidatePredecessor(deps, record).catch(() => false)) {
      return {
        kind: "deferred",
        detail:
          "independent base review requires the exact open PR predecessor",
      };
    }
  } else if (
    includedBase === undefined && publishedHead != null &&
    !await noCurrentCandidatePull(deps, record, branch, publishedHead).catch(
      () => false,
    )
  ) {
    return {
      kind: "deferred",
      detail: "independent base review requires a verified PR-less candidate",
    };
  }

  const unheld = clearIssueCandidateMode(record);
  const next: WorkRecordV1 = {
    ...unheld,
    wait: { reason: "manual", since: now, until: null },
    intent: null,
    evidence: [...unheld.evidence, {
      kind: "review_receipt",
      ref: candidateBaseReviewMarkerRef({
        producer,
        candidateAdmission: ready.reservationId,
        attemptKey,
        readyDigest: await canonicalStringifySha256(ready),
        ...(includedBase === undefined ? {} : { includedBase }),
      }),
    }],
    updatedAt: now,
  };
  return baseReviewOrigin(next, context.snapshot) === producer
    ? save(next)
    : park("independent base review producing charge unavailable");
}

/** A resumed base review still needs the exact native result that routed it. */
export async function qualifyCandidateBaseReviewOrigin(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  marker: CandidateBaseReviewMarker,
  base: GitSha,
  taskDigest: string,
  deadline: number,
): Promise<PortResultV1<void>> {
  try {
    const read = await deps.state.issueCandidateReviews?.read(
      record.repository,
      marker.attemptKey,
      "ready",
    );
    if (
      !read?.ok || read.value?.phase !== "ready" ||
      read.value.requestId !== `issue-review:${marker.attemptKey}` ||
      read.value.reservationId !== marker.candidateAdmission ||
      await canonicalStringifySha256(read.value) !== marker.readyDigest
    ) {
      return portError(
        "unavailable",
        "independent base review candidate result unavailable",
      );
    }
    if (
      record.target.pr !== null &&
      !await ownsOpenCandidatePredecessor(deps, record)
    ) {
      return portError(
        "unavailable",
        "independent base review open PR changed",
      );
    }
    if (marker.includedBase !== undefined) {
      if (read.value.binding.taskDigest !== taskDigest) {
        return portError("conflict", "included candidate source task changed");
      }
      return await qualifyIncludedCandidate(deps, record, base, deadline);
    }
    return portOk(undefined);
  } catch {
    return portError(
      "unavailable",
      "independent base review origin unavailable",
    );
  }
}

async function qualifyIncludedCandidate(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  base: GitSha,
  deadline: number,
): Promise<PortResultV1<void>> {
  const { branch, head } = record.target;
  const config = configFor(deps, record.repository);
  if (config === null || branch === null || head === null) {
    return portError("invalid", "included candidate identity unavailable");
  }
  const readBase = () => deps.github.readRef(`refs/heads/${config.baseBranch}`);
  const live = await readBase();
  if (!live.ok || live.value === null) {
    return portError("unavailable", "included candidate base unavailable");
  }
  if (live.value.sha !== base) {
    return portError("conflict", "included candidate base moved");
  }
  if (
    !await branchCarries(deps, branch, head) ||
    !await noCurrentCandidatePull(deps, record, branch, head)
  ) {
    return portError(
      "unavailable",
      "included candidate branch or PR identity unproved",
    );
  }
  if (head !== base) {
    const included = await deps.github.readCommitAncestry?.(
      head,
      base,
      deadline,
    );
    if (!included?.ok || !included.value) {
      return portError("unavailable", "target base inclusion is unproved");
    }
  }
  if (deps.clock.now() >= deadline) {
    return portError(
      "unavailable",
      "included candidate proof deadline reached",
    );
  }
  const after = await readBase();
  if (!after.ok || after.value === null) {
    return portError("unavailable", "included candidate base unavailable");
  }
  return after.value.sha === base
    ? portOk(undefined)
    : portError("conflict", "included candidate base moved");
}
