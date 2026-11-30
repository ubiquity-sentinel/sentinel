import type { GitSha } from "../contracts/brands.ts";
import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import { issueCandidateKey } from "../contracts/issue-candidate-review.ts";
import type { ModelRunRequestV1 } from "../contracts/ports.ts";
import { reviewTaskStatementDigest } from "../contracts/review-task-acceptance.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  candidateCorrectionAnchor,
  isIssueCandidateMode,
  pendingIssueCandidatePreservation,
} from "./issue-candidate-markers.ts";
import { candidateBranch } from "./keys.ts";
import { candidateCorrectionFindings } from "./loop-candidate-review.ts";
import { isOwnCandidatePull } from "./loop-candidate-review-publication.ts";
import { configFor } from "./loop-records.ts";
import type { RepairCycleDepsV1 } from "./loop-types.ts";
import type { CorrectionFindingV1 } from "./review-feedback.ts";

type UnpublishedCorrectionV1 =
  | { kind: "none" | "unavailable" | "stale" }
  | { kind: "ready"; findings: CorrectionFindingV1[] };

function hasPreservedCorrectionHead(
  record: WorkRecordV1,
  anchor: NonNullable<ReturnType<typeof candidateCorrectionAnchor>>,
): boolean {
  const state = record.target.candidateState;
  return anchor.base !== anchor.head &&
    state?.preserved?.base === anchor.base &&
    state.preserved.head === anchor.head &&
    (state.publishedHead !== anchor.head || record.target.branch !== null);
}

async function verifyPublishedCorrectionHead(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  head: GitSha,
): Promise<boolean> {
  const { pr, branch } = record.target;
  if (branch === null) return false;
  if (pr === null) {
    // The task can change after the exact push has been acknowledged.
    // Continue the managed branch only after proving no PR owns it.
    if (branch !== candidateBranch(record.id)) return false;
    const read = await deps.github.findPullRequestByHeadRef(branch);
    if (!read.ok || read.value !== null) return false;
  } else {
    const config = configFor(deps, record.repository);
    if (config === null) return false;
    const read = await deps.github.readPullRequest(pr);
    if (
      !read.ok || read.value === null || read.value.state !== "open" ||
      read.value.mergeSha !== null || read.value.head !== head ||
      !isOwnCandidatePull(deps, record, config, read.value)
    ) return false;
  }
  const ref = await deps.github.readRef(`refs/heads/${branch}`);
  return ref.ok && ref.value?.sha === head;
}

/** The planner reads the durable verdict before admitting a corrective turn. */
export async function readUnpublishedCorrection(
  deps: RepairCycleDepsV1,
  record: WorkRecordV1,
  issue: ModelRunRequestV1["issue"],
): Promise<UnpublishedCorrectionV1> {
  const anchor = candidateCorrectionAnchor(record);
  if (anchor === null) return { kind: "none" };
  const store = deps.state.issueCandidateReviews;
  const review = deps.github.issueCandidateReview;
  if (
    store === undefined || review === undefined || issue === null ||
    !hasPreservedCorrectionHead(record, anchor)
  ) {
    return { kind: "unavailable" };
  }
  try {
    const read = await store.read(
      record.repository,
      anchor.attemptKey,
      "ready",
    );
    if (!read.ok || read.value?.phase !== "ready") {
      return { kind: "unavailable" };
    }
    const { binding } = read.value;
    if (
      binding.repository.owner !== record.repository.owner ||
      binding.repository.name !== record.repository.name ||
      binding.repository.installationId !== record.repository.installationId ||
      binding.taskId !== record.id || binding.issueNumber !== issue.number ||
      binding.base !== anchor.base || binding.head !== anchor.head ||
      await issueCandidateKey(binding) !== anchor.key
    ) return { kind: "unavailable" };
    const taskDigest = await reviewTaskStatementDigest({
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
    });
    if (
      binding.taskDigest !== taskDigest ||
      binding.controllerRevision !== deps.controllerSha
    ) return { kind: "stale" };

    const findings = candidateCorrectionFindings(read.value);
    if (
      findings.length === 0 ||
      await canonicalStringifySha256(findings) !== anchor.feedbackDigest
    ) return { kind: "unavailable" };
    if (
      record.target.candidateState?.publishedHead === anchor.head &&
      !await verifyPublishedCorrectionHead(deps, record, anchor.head)
    ) return { kind: "unavailable" };
    const restored = await review.restore(record);
    return restored.ok ? { kind: "ready", findings } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/** A worker cell and its artifact independently bind the exact planned feedback. */
export async function matchesUnpublishedCorrectionRequest(
  record: WorkRecordV1,
  request: ModelRunRequestV1,
): Promise<boolean> {
  const anchor = candidateCorrectionAnchor(record);
  const findings = request.reviewFindings;
  return anchor !== null && hasPreservedCorrectionHead(record, anchor) &&
    request.checkoutBase === anchor.head &&
    request.base === anchor.base && request.mergeBase === undefined &&
    request.issue?.number === record.related.issueNumber &&
    findings !== undefined && findings.length > 0 &&
    await canonicalStringifySha256(findings) === anchor.feedbackDigest;
}

/** A consumed correction may have replaced the anchor before bundle recovery. */
export function heldCorrectionBase(
  record: WorkRecordV1,
  request: ModelRunRequestV1,
): GitSha | undefined {
  return (isIssueCandidateMode(record) ||
      pendingIssueCandidatePreservation(record)) &&
      request.mergeBase === undefined
    ? request.checkoutBase
    : undefined;
}
