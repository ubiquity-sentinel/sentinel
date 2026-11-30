/**
 * m04-repair: deterministic trusted identities. The repair module owns every
 * work item id, candidate branch name, operation intent key and result id; no
 * model-supplied value ever contributes to an identity. All identities are
 * pure functions of exact record fields (never wall clock, never list order),
 * so a crash or restart reproduces byte-identical values. Where a compact
 * digest is required, the one trusted SHA-256 of the canonical identity object
 * is used (same canonicalization and digest discipline as the frozen
 * contracts); no homegrown hash or truncation ever identifies anything.
 */

import { asWorkItemId } from "../contracts/brands.ts";
import type { GitSha, WorkItemId } from "../contracts/brands.ts";
import type {
  PrivateGateMergeReceiptReferenceV1,
  PrivateGateReceiptV1,
} from "../contracts/private-gate.ts";
import {
  type RepositoryIdentityV1,
  stableIdentityValue,
  stableRepositoryIdentity,
} from "../contracts/shared.ts";
import { canonicalStringify } from "../contracts/canonical.ts";

/** Repository identity part of an id: exact owner/name, no normalization. */
function repositorySlug(repository: RepositoryIdentityV1): string {
  const stable = stableRepositoryIdentity(repository);
  return `${stable.owner}-${stable.name}`;
}

/** Deterministic work item id for one incident fingerprint. */
export function workItemIdForIncident(
  repository: RepositoryIdentityV1,
  fingerprint: string,
): WorkItemId {
  return asWorkItemId(
    `incident-${repositorySlug(repository)}-${fingerprint}`,
  );
}

/** Deterministic work item id for one numbered repository issue. */
export function workItemIdForIssue(
  repository: RepositoryIdentityV1,
  issueNumber: number,
): WorkItemId {
  return asWorkItemId(`issue-${repositorySlug(repository)}-${issueNumber}`);
}

/** Deterministic work item id for an existing Sentinel PR repair item. */
export function workItemIdForPullRequest(
  repository: RepositoryIdentityV1,
  pullRequestNumber: number,
): WorkItemId {
  return asWorkItemId(
    `pr-${repositorySlug(repository)}-${pullRequestNumber}`,
  );
}

/**
 * Deterministic isolated candidate branch. Ref components allow only
 * [A-Za-z0-9._-] (git and the push validator), so a decomposition part's ':'
 * separator maps to '-'. Every colon-free id keeps its exact branch, and a
 * part branch (`issue-<slug>-<n>-part-<i>-of-<k>`) can never equal a whole
 * issue, pull request or incident branch of the same repository.
 */
export function candidateBranch(workId: WorkItemId): string {
  return `sentinel/repair/${workId.replaceAll(":", "-")}`;
}

/** Operation key for one implementation start, derived from the durable reservation id. */
export function implementationIntentKey(reservationId: string): string {
  return `impl:${reservationId}`;
}

/** Operation key for one candidate push (exact head). */
export function pushIntentKey(head: GitSha): string {
  return `push:${head}`;
}

/** Operation key for one PR publication (exact head). */
export function pullRequestIntentKey(
  head: GitSha,
  retiredOwnPr?: number,
): string {
  return `pull_request:${head}${
    retiredOwnPr === undefined ? "" : `:after-pr:${retiredOwnPr}`
  }`;
}

/**
 * Operation key for one review request of one exact head.
 *
 * The first attempt keeps the original PR/head identity, so every review
 * requested before attempt identities existed stays exactly addressable. A
 * later attempt for the SAME head (a bounded re-attempt after an attempt
 * concluded without an accepted verdict) is a distinct durable operation, so
 * it carries its round explicitly; the transport binds by this exact key and
 * one attempt can never be mistaken for another.
 */
export function reviewOperationKey(
  pullRequestNumber: number,
  head: GitSha,
  attempt = 1,
): string {
  const base = `review:${pullRequestNumber}:${head}`;
  return attempt <= 1 ? base : `${base}:attempt-${attempt}`;
}

/** Operation key for one exact-identity merge. */
export function mergeIntentKey(
  pullRequestNumber: number,
  head: GitSha,
): string {
  return `merge:${pullRequestNumber}:${head}`;
}

/** V1 readers treat the enrolled receipt suffix as opaque operation-key text. */
export function privateGateMergeIntentKey(
  pull: number,
  head: GitSha,
  reference: PrivateGateMergeReceiptReferenceV1,
): string {
  return `${
    mergeIntentKey(pull, head)
  }:gate:${reference.requestKey}:${reference.runId}:${reference.attempt}`;
}

export function privateGateReceiptReference(
  receipt: PrivateGateReceiptV1,
): PrivateGateMergeReceiptReferenceV1 {
  return {
    requestKey: receipt.request.key,
    runId: receipt.run.id,
    attempt: receipt.run.attempt,
  };
}

export function privateGateMergeIntentReference(
  key: string,
  pull: number,
  head: GitSha,
): PrivateGateMergeReceiptReferenceV1 | null {
  const prefix = `${mergeIntentKey(pull, head)}:gate:`;
  if (!key.startsWith(prefix)) return null;
  const fields = /^([a-f0-9]{64}):([1-9]\d*):([1-9]\d*)$/.exec(
    key.slice(prefix.length),
  );
  if (fields === null) return null;
  const [, requestKey, rawRun, rawAttempt] = fields;
  const runId = Number(rawRun);
  const attempt = Number(rawAttempt);
  return Number.isSafeInteger(runId) && Number.isSafeInteger(attempt)
    ? { requestKey, runId, attempt }
    : null;
}

/**
 * Operation key for one deterministic candidate-base refresh: exact PR, exact
 * old candidate head and exact observed new base. The persisted intent key is
 * the same value (see the repair loop's base-refresh preparation).
 */
export function baseRefreshIntentKey(
  pullRequestNumber: number,
  expectedHead: GitSha,
  observedBase: GitSha,
): string {
  return `base_refresh:${pullRequestNumber}:${expectedHead}:${observedBase}`;
}

/** Fixed namespace of every operation-bound candidate-preservation ref. */
export const CANDIDATE_PRESERVATION_REF_PREFIX =
  "refs/heads/sentinel-candidates/";

/**
 * Trusted deterministic candidate-preservation ref for one producing
 * operation: `refs/heads/sentinel-candidates/<64 lowercase hex>`, the SHA-256
 * of the canonical identity object `{repository, taskId, operationKey}`. The
 * candidate head/base are deliberately EXCLUDED: one producing operation owns
 * exactly one create-only destination, so a changed head under the same
 * operation is a conflict, never a different ref.
 */
export async function candidatePreservationRef(
  repository: RepositoryIdentityV1,
  taskId: WorkItemId,
  operationKey: string,
): Promise<string> {
  const digest = await deriveDigest({ repository, taskId, operationKey });
  return `${CANDIDATE_PRESERVATION_REF_PREFIX}${digest}`;
}

/** Operation key for one issue closure (closure-only retry identity). */
export function closureIntentKey(issueNumber: number): string {
  return `issue_closure:${issueNumber}`;
}

/** Deterministic replay result id for one exact before/after fixture pair. */
export async function replayResultId(
  taskId: WorkItemId,
  originalSha: GitSha,
  candidateSha: GitSha,
  fixtureDigest: string,
): Promise<string> {
  return `replay:${await deriveDigest({
    taskId,
    originalSha,
    candidateSha,
    fixtureDigest,
  })}`;
}

/** Deterministic release request id for one exact accepted merged SHA. */
export async function releaseRequestId(
  repository: RepositoryIdentityV1,
  revision: GitSha,
  pullRequestNumber: number,
): Promise<string> {
  return `release:${await deriveDigest({
    repository,
    revision,
    pullRequestNumber,
  })}`;
}

/** Deterministic review receipt id for one exact PR/head observation. */
export async function reviewReceiptId(
  operationKey: string,
  observedHead: GitSha,
): Promise<string> {
  return `review-receipt:${await deriveDigest({ operationKey, observedHead })}`;
}

/**
 * Deterministic evidence ref for a durable replay result. The frozen
 * parseEvidenceRef admits only the artifact/fixture/secret opaque schemes (or
 * an opaque relative record name), so the restricted storage namespace is the
 * `artifact:` scheme with the record kind as the first segment.
 */
export function replayEvidenceRef(replayId: string): string {
  return `artifact:replay-result/${replayId}`;
}

/** Deterministic evidence ref (restricted storage shape) for a review receipt. */
export function reviewEvidenceRef(receiptId: string): string {
  return `artifact:review-receipt/${receiptId}`;
}

/**
 * SHA-256 digest of the canonical form of an identity object in hex. This is
 * the one trusted digest used by every repair identity and deduplication key;
 * values are always hex strings and are never echoed into public payloads.
 */
export async function deriveDigest(value: unknown): Promise<string> {
  const stable = stableIdentityValue(value);
  const canonical = typeof stable === "object" && stable !== null
    ? canonicalStringify(stable)
    : String(stable);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
