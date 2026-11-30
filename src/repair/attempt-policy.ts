/**
 * Attempt-equivalence policy: the durable loop breaker.
 *
 * Sentinel's own history shows the failure mode this module exists to stop:
 * a task fails, the hosted retry pass manufactures a fresh attempt identity at
 * the same base and runtime revision, the same failure repeats, and the loop
 * continues for many cycles without learning anything. This module turns the
 * trusted settlement details into durable attempt-memory entries and answers
 * one question for the retry pass and the planner: "is the next attempt
 * equivalent to one that already failed, and if so, must it be refused?"
 *
 * Rules:
 * - An attempt is equivalent when its identity-bearing inputs match a prior
 *   entry: same task, same target base, same purpose, same runtime revision
 *   (the approach generation) and the same closed failure detail. A new base
 *   or a new runtime revision is changed evidence and is always allowed.
 * - Each failure class has its own tolerated count. Semantic failures (the
 *   model ran and produced nothing usable) tolerate fewer repeats than
 *   transient infrastructure failures (a provider/run fault that a later
 *   attempt may genuinely resolve). `unknown` is conservative.
 * - Transient entries additionally decay: once the recorded window is older
 *   than the transient decay window, one more attempt is allowed, so a long
 *   provider outage can never permanently wedge a task.
 *
 * The policy is consulted by the hosted retry pass (`planHostedRetries`); the
 * memory records it reads are written only by trusted settlement paths in the
 * same state commit as the blocker they describe.
 */

import type {
  AttemptFailureClassV1,
  AttemptMemoryRecordV1,
  AttemptPurposeV1,
  AttemptStageV1,
} from "../contracts/attempt-memory.ts";
import {
  attemptFingerprintV1,
  attemptMemoryIdV1,
  mergeAttemptOutcomeV1,
  recordAttemptSuccessV1,
} from "../contracts/attempt-memory.ts";
import type { RepairStateSnapshotV1 } from "../contracts/state-snapshots.ts";
import { type GitSha, isGitSha } from "../contracts/brands.ts";
import type {
  ModelRunReceiptV1,
  PriorAttemptFactV1,
  RepositoryRegressionFactV1,
} from "../contracts/ports.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import { isPassportWorkTrial } from "./passport-work-trial.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { CANDIDATE_COMMIT_REFUSAL_DETAILS } from "./model-port-checkout.ts";
import { recordAttemptInputs } from "./identical-attempt.ts";

/**
 * Closed settlement details the implementation path already produces. These
 * constants are the single source for both the blocker text and the memory
 * classification, so the two can never drift.
 */
export const ATTEMPT_DETAIL_NO_TRUSTED_RECEIPT =
  "model run ended without a trusted receipt" as const;
export const ATTEMPT_DETAIL_INCOMPLETE =
  "model run did not complete with a trusted candidate" as const;
/** Public diagnostic details only; attempt memory retains the incomplete key. */
export const IMPLEMENTATION_RECEIPT_FAILURE_DETAILS = {
  failed: `${ATTEMPT_DETAIL_INCOMPLETE} (failed)`,
  interrupted: `${ATTEMPT_DETAIL_INCOMPLETE} (interrupted)`,
  "host-timeout": `${ATTEMPT_DETAIL_INCOMPLETE} (host-timeout)`,
  "dirty-tree": `${ATTEMPT_DETAIL_INCOMPLETE} (dirty-tree)`,
} as const;

/** Never copy runtime error text or infer a dirty tree from a missing candidate. */
export function implementationReceiptFailureDetail(
  receipt: ModelRunReceiptV1,
): string | null {
  if (receipt.error === "failed_command_loop") return null;
  if (receipt.actual.terminalOrigin === "host-timeout") {
    return IMPLEMENTATION_RECEIPT_FAILURE_DETAILS["host-timeout"];
  }
  if (receipt.candidate === null && receipt.error === "dirty-tree") {
    return IMPLEMENTATION_RECEIPT_FAILURE_DETAILS["dirty-tree"];
  }
  return receipt.outcome === "failed" || receipt.outcome === "interrupted"
    ? IMPLEMENTATION_RECEIPT_FAILURE_DETAILS[receipt.outcome]
    : null;
}

export const ATTEMPT_DETAIL_INTERRUPTED_BOUND =
  "model run did not complete with a trusted candidate: interrupted output bound exceeded" as const;
export const ATTEMPT_DETAIL_LOOP_STOP = "failed_command_loop" as const;
export const ATTEMPT_DETAIL_ARTIFACT_ONLY =
  "model candidate changed only generated/cache artifacts" as const;
/**
 * A completed candidate whose change set is only an unapplied patch/diff file
 * plus tests (`candidate-shape.ts`): the real file is unchanged, so it is
 * refused before publication and review. The wording is the instruction the
 * next attempt's prompt carries as a verified prior fact.
 */
export const ATTEMPT_DETAIL_UNAPPLIED_PATCH =
  "model candidate committed an unapplied patch file instead of the fix; apply the change to the real file in place (even a protected path) and remove the patch file" as const;
/**
 * A charged conflict-resolution cell settled LOST (its run completed, or its
 * evidence expired, without an uploaded artifact; `conflict-lost-cell.ts`).
 * It is recorded in the attempt-memory family of the conflict's merge base,
 * so the lost cells of one (task, merge base) are counted durably. It starts
 * with the launcher's retryable `model run ended without a trusted receipt`
 * prefix, so a parked loss returns only through the conflict marker's
 * moved-tip rule, and identical losses across bases feed the repeat-failure
 * streak (its normal park and re-arms).
 */
export const ATTEMPT_DETAIL_LOST_CELL =
  "model run ended without a trusted receipt: conflict resolution cell lost before upload" as const;
export const ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE =
  "source issue read is unavailable" as const;
export const SOURCE_READ_RETRIES_EXHAUSTED =
  `${ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE}; automatic retries exhausted` as const;
export const ATTEMPT_DETAIL_UNCERTAIN =
  "implementation outcome uncertain; awaiting authoritative disposition" as const;
/**
 * Gateway throttling (HTTP 429) of a whole failed turn with no candidate,
 * after the port's failover and bounded backoff. Deliberately the EXACT
 * existing port-unavailable cell detail (`model run failed (unavailable)`):
 * it already classifies as model/transient_infrastructure (with decay) here,
 * in the matrix ingester and in the launcher's retryable set, so a throttled
 * run never writes a new detail, stage or class value.
 */
export const ATTEMPT_DETAIL_PROVIDER_THROTTLED =
  "model run failed (unavailable)" as const;
/**
 * A model session that COMPLETED and left its checkout exactly at the
 * requested base (the trusted committer's `unchanged_base` refusal). It is a
 * model outcome — typically the task is already satisfied at base, as for
 * ai.ubq.fi issue 300, fixed upstream before its first charge — never
 * provider unavailability, so it is a no-progress class: the attempt stays
 * charged and the launcher's repeat-failure bound parks it for the owner.
 * Deliberately NOT a `model run failed (` family member.
 */
export const ATTEMPT_DETAIL_NO_CHANGE =
  "model run completed without any change to its checkout" as const;

/**
 * Failed settlements that are JUDGED outcomes of their inputs (#334): the
 * session completed and its result was evaluated (no change at all, or only
 * generated/cache artifacts). Only these record an input fingerprint; every
 * incomplete, interrupted, looped, transient or uncertain run does not.
 */
export const JUDGED_ATTEMPT_DETAILS: ReadonlySet<string> = new Set([
  ATTEMPT_DETAIL_NO_CHANGE,
  ATTEMPT_DETAIL_ARTIFACT_ONLY,
  ATTEMPT_DETAIL_UNAPPLIED_PATCH,
]);

/**
 * The closed settlement detail of one failed implementation port result.
 * Only the committer's exact unchanged-base refusal maps to
 * `ATTEMPT_DETAIL_NO_CHANGE`; every other port error keeps the caller's
 * existing detail byte for byte.
 */
export function implementationPortFailureDetail(
  error: { readonly detail: string },
  otherwise: string,
): string {
  return error.detail === CANDIDATE_COMMIT_REFUSAL_DETAILS.unchanged_base
    ? ATTEMPT_DETAIL_NO_CHANGE
    : otherwise;
}

interface AttemptDetailClassification {
  stage: AttemptStageV1;
  failureClass: AttemptFailureClassV1;
}

/**
 * Closed detail → (stage, class) table. Exact matches only: an unknown detail
 * never inherits a classification it was not explicitly given.
 */
const DETAIL_CLASSIFICATION: readonly (readonly [
  string,
  AttemptDetailClassification,
])[] = [
  [
    ATTEMPT_DETAIL_NO_TRUSTED_RECEIPT,
    { stage: "model", failureClass: "transient_infrastructure" },
  ],
  [
    ATTEMPT_DETAIL_LOST_CELL,
    { stage: "reservation", failureClass: "transient_infrastructure" },
  ],
  [
    ATTEMPT_DETAIL_INCOMPLETE,
    { stage: "model", failureClass: "semantic_no_progress" },
  ],
  [
    ATTEMPT_DETAIL_INTERRUPTED_BOUND,
    { stage: "model", failureClass: "transient_infrastructure" },
  ],
  [
    ATTEMPT_DETAIL_LOOP_STOP,
    { stage: "model", failureClass: "semantic_no_progress" },
  ],
  [
    ATTEMPT_DETAIL_ARTIFACT_ONLY,
    { stage: "candidate", failureClass: "semantic_no_progress" },
  ],
  [
    ATTEMPT_DETAIL_NO_CHANGE,
    { stage: "model", failureClass: "semantic_no_progress" },
  ],
  [
    ATTEMPT_DETAIL_UNAPPLIED_PATCH,
    { stage: "candidate", failureClass: "semantic_no_progress" },
  ],
  [
    ATTEMPT_DETAIL_UNCERTAIN,
    { stage: "reservation", failureClass: "unknown" },
  ],
];

/**
 * Closed FAMILY table for trusted producer formats whose details carry a
 * variable suffix (a port error kind, a bundle step). Matching is a strict
 * prefix check against the exact producer wording — never a heuristic — and
 * the stored detail stays verbatim for diagnostics. A pre-inference refusal
 * and a transfer failure are infrastructure facts, not tested code strategies,
 * so they consume the bounded transient allowance instead of the no-progress
 * allowance.
 */
const DETAIL_FAMILIES: readonly (readonly [
  string,
  AttemptDetailClassification,
])[] = [
  [
    "model run failed (",
    { stage: "model", failureClass: "transient_infrastructure" },
  ],
  [
    "candidate bundle ",
    { stage: "candidate", failureClass: "transient_infrastructure" },
  ],
  [
    "matrix cell produced no trusted receipt",
    { stage: "model", failureClass: "transient_infrastructure" },
  ],
];

export function classifyAttemptDetailV1(detail: string): {
  stage: AttemptStageV1;
  failureClass: AttemptFailureClassV1;
} {
  for (const [known, classification] of DETAIL_CLASSIFICATION) {
    if (known === detail) return classification;
  }
  for (const [family, classification] of DETAIL_FAMILIES) {
    if (detail.startsWith(family)) return classification;
  }
  return { stage: "reservation", failureClass: "unknown" };
}

export interface AttemptEquivalencePolicyV1 {
  /**
   * Maximum equivalent outcomes observed before an equivalent attempt is
   * refused, per failure class.
   */
  maxEquivalentOutcomes: Readonly<Record<AttemptFailureClassV1, number>>;
  /**
   * Decay window for transient infrastructure failures: an entry whose
   * window is older than this allows one more attempt even at the cap.
   * `null` disables decay for that class.
   */
  transientDecayMs: number;
}

export const ATTEMPT_TRANSIENT_DECAY_MS = 6 * 60 * 60 * 1000;

/** Repeated failures after which a repair waits for its owner. */
export const REPEAT_FAILURE_PARK_THRESHOLD = 3;

export const DEFAULT_ATTEMPT_EQUIVALENCE_POLICY_V1: AttemptEquivalencePolicyV1 =
  {
    maxEquivalentOutcomes: {
      transient_infrastructure: 4,
      semantic_no_progress: 2,
      unknown: 1,
    },
    transientDecayMs: ATTEMPT_TRANSIENT_DECAY_MS,
  };

export interface AttemptEquivalenceDecisionV1 {
  decision: "allow" | "refuse";
  /** Equivalent outcomes already observed for this fingerprint. */
  priorCount: number;
  fingerprint: string;
  failureClass: AttemptFailureClassV1;
  /** Bounded static reason; safe to persist or log. */
  reason: string;
}

/**
 * Decide whether one more attempt with `fingerprint` may start. Pure and
 * synchronous so the retry pass can consult it while planning.
 */
export function decideEquivalentAttemptV1(input: {
  record: AttemptMemoryRecordV1 | null;
  fingerprint: string;
  failureClass: AttemptFailureClassV1;
  now: number;
  policy?: AttemptEquivalencePolicyV1;
}): AttemptEquivalenceDecisionV1 {
  const policy = input.policy ?? DEFAULT_ATTEMPT_EQUIVALENCE_POLICY_V1;
  const entry =
    input.record?.entries.find((candidate) =>
      candidate.fingerprint === input.fingerprint
    ) ?? null;
  const priorCount = entry?.count ?? 0;
  const max = policy.maxEquivalentOutcomes[input.failureClass];
  if (priorCount < max) {
    return {
      decision: "allow",
      priorCount,
      fingerprint: input.fingerprint,
      failureClass: input.failureClass,
      reason: "equivalent outcomes below the tolerated count",
    };
  }
  if (
    input.failureClass === "transient_infrastructure" &&
    entry !== null &&
    input.now - entry.lastAtMs >= policy.transientDecayMs
  ) {
    return {
      decision: "allow",
      priorCount,
      fingerprint: input.fingerprint,
      failureClass: input.failureClass,
      reason:
        "transient decay window elapsed since the last equivalent outcome",
    };
  }
  return {
    decision: "refuse",
    priorCount,
    fingerprint: input.fingerprint,
    failureClass: input.failureClass,
    reason: `${priorCount} equivalent ${
      input.failureClass === "transient_infrastructure"
        ? "transient failures"
        : input.failureClass === "semantic_no_progress"
        ? "no-progress outcomes"
        : "outcomes"
    } already recorded at this base and revision; changed evidence is required`,
  };
}

function sameRepository(
  left: RepositoryIdentityV1,
  right: RepositoryIdentityV1,
): boolean {
  return left.owner === right.owner && left.name === right.name &&
    left.installationId === right.installationId;
}

/**
 * The latest-entry refusal check the retry pass uses. Synchronous: it only
 * compares the current base and supplied authenticated runtime, so no
 * digest recomputation is needed for the common decision.
 */
export function attemptEquivalenceRefusalForRecordV1(input: {
  record: WorkRecordV1;
  snapshot: RepairStateSnapshotV1;
  now: number;
  /** Authenticated selected runtime, never the work record's intake origin. */
  runtimeSha: GitSha;
  purpose?: AttemptPurposeV1;
  policy?: AttemptEquivalencePolicyV1;
}): {
  refuse: boolean;
  entry: AttemptMemoryRecordV1["entries"][number] | null;
} {
  const runtimeSha = requireAttemptRuntime(input.runtimeSha);
  if (isPassportWorkTrial(input.record.repository)) {
    return { refuse: false, entry: null };
  }
  const purpose = input.purpose ?? "implementation";
  const memory = input.snapshot.attemptMemory.find((candidate) =>
    sameRepository(candidate.repository, input.record.repository) &&
    candidate.taskId === input.record.id &&
    candidate.base === input.record.target.base &&
    candidate.purpose === purpose
  );
  if (memory === undefined || memory.entries.length === 0) {
    return { refuse: false, entry: null };
  }
  // Late imports from an older runtime cannot mask this runtime's failures.
  const entry = memory.entries.findLast((entry) =>
    entry.controllerSha === runtimeSha
  );
  if (entry === undefined) return { refuse: false, entry: null };
  const decision = decideEquivalentAttemptV1({
    record: memory,
    fingerprint: entry.fingerprint,
    failureClass: entry.failureClass,
    now: input.now,
    policy: input.policy,
  });
  return { refuse: decision.decision === "refuse", entry };
}

/** Maximum verified prior-attempt facts carried into one model request. */
export const MAX_PRIOR_ATTEMPT_FACTS = 8;

/**
 * Bounded, newest-first verified facts for the current approach generation of
 * one work item: entries of its attempt-memory family at the record's exact
 * base whose runtime revision equals the supplied authenticated runtime. Entries
 * from older revisions are deliberately excluded — they describe a different
 * approach generation, and the prompt must not advise a session to avoid
 * failures that the current runtime already replaced. Pure; returns [] when no
 * memory applies.
 */
export function priorAttemptFactsForRecordV1(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  runtimeSha: GitSha,
  maxFacts: number = MAX_PRIOR_ATTEMPT_FACTS,
): PriorAttemptFactV1[] {
  requireAttemptRuntime(runtimeSha);
  const purpose: AttemptPurposeV1 = "implementation";
  const memory = snapshot.attemptMemory.find((candidate) =>
    sameRepository(candidate.repository, record.repository) &&
    candidate.taskId === record.id &&
    candidate.base === record.target.base &&
    candidate.purpose === purpose
  );
  if (memory === undefined || memory.entries.length === 0) return [];
  const facts: PriorAttemptFactV1[] = [];
  for (let index = memory.entries.length - 1; index >= 0; index--) {
    const entry = memory.entries[index];
    if (entry.controllerSha !== runtimeSha) continue;
    facts.push({
      detail: entry.detail,
      stage: entry.stage,
      failureClass: entry.failureClass,
      count: entry.count,
      lastAtMs: entry.lastAtMs,
    });
    if (facts.length >= maxFacts) break;
  }
  return facts;
}

/** Maximum regression facts carried into one model request or digest. */
export const MAX_REGRESSION_FACTS = 3;

/**
 * Version-control awareness: work whose SAME failure-detail history shows an
 * accepted candidate at an OLDER runtime revision while equivalent failures
 * are recorded at the CURRENT revision. The repository is version-controlled,
 * so "it worked at revision X and fails at the current revision" is evidence
 * that a change in `(X, current]` regressed the behavior, and argues for
 * restoring/aligning with the older working behavior instead of pressing
 * forward. Pure; newest-first, deduped per detail, capped.
 */
export function repositoryRegressionFactsV1(
  snapshot: RepairStateSnapshotV1,
  repository: RepositoryIdentityV1,
  currentRevision: GitSha,
  maxFacts: number = MAX_REGRESSION_FACTS,
): RepositoryRegressionFactV1[] {
  requireAttemptRuntime(currentRevision);
  const failures = new Map<string, { count: number; lastAtMs: number }>();
  for (const memory of snapshot.attemptMemory) {
    if (!sameRepository(memory.repository, repository)) continue;
    for (const entry of memory.entries) {
      if (entry.controllerSha !== currentRevision) continue;
      const aggregate = failures.get(entry.detail) ??
        { count: 0, lastAtMs: 0 };
      aggregate.count += entry.count;
      aggregate.lastAtMs = Math.max(aggregate.lastAtMs, entry.lastAtMs);
      failures.set(entry.detail, aggregate);
    }
  }
  if (failures.size === 0) return [];
  const byDetail = new Map<string, RepositoryRegressionFactV1>();
  for (const memory of snapshot.attemptMemory) {
    if (!sameRepository(memory.repository, repository)) continue;
    const successRevision = memory.lastSuccessRevision ?? null;
    const successAt = memory.lastSuccessAtMs ?? null;
    if (
      successRevision === null || successRevision === currentRevision ||
      successAt === null
    ) continue;
    for (const entry of memory.entries) {
      if (entry.controllerSha !== currentRevision) continue;
      if (entry.lastAtMs <= successAt) continue;
      const aggregate = failures.get(entry.detail);
      if (aggregate === undefined) continue;
      const prior = byDetail.get(entry.detail);
      if (prior === undefined || successAt > prior.priorSuccessAtMs) {
        byDetail.set(entry.detail, {
          detail: entry.detail,
          priorSuccessRevision: successRevision,
          priorSuccessAtMs: successAt,
          failuresAtCurrentRevision: aggregate.count,
          lastFailureAtMs: aggregate.lastAtMs,
        });
      }
    }
  }
  return [...byDetail.values()]
    .sort((left, right) => right.lastFailureAtMs - left.lastFailureAtMs)
    .slice(0, maxFacts);
}

/** Maximum cross-task lessons carried into one model request. */
export const MAX_REPOSITORY_LESSONS = 5;

/**
 * Bounded cross-task learning: the most recent distinct failure modes recorded
 * for OTHER work items in the same repository at the authenticated runtime
 * revision. This is the OpenClaw "memory search" analog made deterministic:
 * a new task sees what already failed elsewhere in this repository under this
 * exact revision, so a fresh session inherits the repository's operational
 * lessons instead of repeating them. Deduped per failure detail (highest count
 * wins), newest first, capped. Pure; returns [] when nothing applies.
 */
export function repositoryPriorFactsForRecordV1(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  runtimeSha: GitSha,
  maxFacts: number = MAX_REPOSITORY_LESSONS,
): PriorAttemptFactV1[] {
  requireAttemptRuntime(runtimeSha);
  const byDetail = new Map<string, PriorAttemptFactV1>();
  for (const memory of snapshot.attemptMemory) {
    if (!sameRepository(memory.repository, record.repository)) continue;
    if (memory.taskId === record.id) continue;
    for (const entry of memory.entries) {
      if (entry.controllerSha !== runtimeSha) continue;
      const prior = byDetail.get(entry.detail);
      if (
        prior === undefined || entry.count > prior.count ||
        (entry.count === prior.count && entry.lastAtMs > prior.lastAtMs)
      ) {
        byDetail.set(entry.detail, {
          detail: entry.detail,
          stage: entry.stage,
          failureClass: entry.failureClass,
          count: entry.count,
          lastAtMs: entry.lastAtMs,
        });
      }
    }
  }
  return [...byDetail.values()]
    .sort((left, right) => right.lastAtMs - left.lastAtMs)
    .slice(0, maxFacts);
}

/**
 * Mutation factory for one accepted candidate: records the success on the
 * family record (creating it when the task never failed). Callers persist it
 * in the same state commit as the candidate transition.
 */
export async function attemptMemorySuccessMutationV1(input: {
  record: WorkRecordV1;
  now: number;
  /** Authenticated producing runtime of this accepted attempt. */
  runtimeSha: GitSha;
  /** The accepted candidate head; omitted when not a plain candidate. */
  producedHead?: GitSha | null;
}): Promise<(draft: RepairStateSnapshotV1) => void> {
  const runtimeSha = requireAttemptRuntime(input.runtimeSha);
  const purpose: AttemptPurposeV1 = "implementation";
  const base = input.record.target.base;
  const id = await attemptMemoryIdV1({
    repository: input.record.repository,
    taskId: input.record.id,
    base,
    purpose,
  });
  return (draft) => {
    const index = draft.attemptMemory.findIndex((record) => record.id === id);
    const existing: AttemptMemoryRecordV1 = index === -1
      ? {
        version: "v1",
        kind: "attempt_memory",
        id,
        repository: input.record.repository,
        taskId: input.record.id,
        base,
        purpose,
        entries: [],
      }
      : draft.attemptMemory[index];
    // #334: an accepted attempt records its inputs only when it reproduced
    // the exact candidate it started from (`producedHead` equals the input
    // head): that outcome is judged, and an identical replay can only
    // reproduce it again. A NEW candidate is never recorded: when it later
    // goes missing (positive absence) or is otherwise dropped, the record
    // returns to the same inputs and the fresh attempt must be admitted.
    const succeeded = recordAttemptSuccessV1(existing, input.now, runtimeSha);
    const next = input.producedHead !== undefined &&
        input.producedHead !== null &&
        input.producedHead === input.record.target.head
      ? recordAttemptInputs(
        succeeded,
        draft,
        input.record,
        runtimeSha,
        input.now,
      )
      : succeeded;
    const sorted = [...draft.attemptMemory];
    if (index === -1) {
      sorted.push(next);
    } else {
      sorted[index] = next;
    }
    sorted.sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    );
    draft.attemptMemory = sorted;
  };
}

/**
 * Mutation factory for one failed implementation settlement. Callers persist
 * the returned mutation in the SAME state commit as the blocker it describes
 * (via `persistAfterSettlement`/`persistTransition`), so memory and outcome
 * move atomically. The factory resolves the record against the draft it is
 * applied to — never a stale preloaded snapshot.
 */
export async function attemptMemorySettlementMutationV1(input: {
  record: WorkRecordV1;
  detail: string;
  now: number;
  /** Authenticated producing runtime; missing identity must not be invented. */
  runtimeSha: GitSha;
  /**
   * Trusted call-site classification (stage/failure class) when the caller has
   * structured knowledge the detail string does not carry — e.g. the matrix
   * ingester, which knows whether the cell refused before the model ran. Omit
   * to derive from the closed detail table.
   */
  classification?: {
    stage: AttemptStageV1;
    failureClass: AttemptFailureClassV1;
  };
  /**
   * The family's base when it is not the record's target base: a lost
   * conflict cell is recorded at the conflict's merge base.
   */
  base?: GitSha;
}): Promise<(draft: RepairStateSnapshotV1) => void> {
  const purpose: AttemptPurposeV1 = "implementation";
  const base = input.base ?? input.record.target.base;
  const controllerSha = requireAttemptRuntime(input.runtimeSha);
  const classification = input.classification ??
    classifyAttemptDetailV1(input.detail);
  const id = await attemptMemoryIdV1({
    repository: input.record.repository,
    taskId: input.record.id,
    base,
    purpose,
  });
  const fingerprint = await attemptFingerprintV1({
    taskId: input.record.id,
    base,
    purpose,
    controllerSha,
    detail: input.detail,
  });
  return (draft) => {
    const index = draft.attemptMemory.findIndex((record) => record.id === id);
    const existing: AttemptMemoryRecordV1 = index === -1
      ? {
        version: "v1",
        kind: "attempt_memory",
        id,
        repository: input.record.repository,
        taskId: input.record.id,
        base,
        purpose,
        entries: [],
      }
      : draft.attemptMemory[index];
    const outcome = mergeAttemptOutcomeV1(existing, {
      fingerprint,
      stage: classification.stage,
      failureClass: classification.failureClass,
      detail: input.detail,
      controllerSha,
      atMs: input.now,
    }, ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE);
    // Only a JUDGED outcome is recorded as an input fingerprint (#334): a
    // session that completed and whose result was evaluated. An incomplete,
    // interrupted, looped, transient or unknown run proves nothing about its
    // inputs and keeps the bounded equivalence allowance above.
    const merged = JUDGED_ATTEMPT_DETAILS.has(input.detail)
      ? recordAttemptInputs(
        outcome,
        draft,
        input.record,
        controllerSha,
        input.now,
      )
      : outcome;
    if (index === -1) {
      draft.attemptMemory.push(merged);
    } else {
      draft.attemptMemory[index] = merged;
    }
  };
}

function requireAttemptRuntime(runtimeSha: GitSha): GitSha {
  if (!isGitSha(runtimeSha)) {
    throw new TypeError("authenticated attempt runtime revision is required");
  }
  return runtimeSha;
}
