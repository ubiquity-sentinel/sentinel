import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import {
  issueCandidateAttemptKey,
  type IssueCandidateBoundV1,
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidatePhaseV1,
  type IssueCandidateReviewRowV1,
  nextIssueCandidateAttemptKey,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  parseRepositoryIdentity,
  type RepositoryIdentityV1,
} from "../contracts/shared.ts";
import { sameRepository } from "./state-transition.ts";

export const ISSUE_CANDIDATE_ATTEMPT_KEY = /^[a-f0-9]{64}$/;
export const ISSUE_CANDIDATE_PHASES = [
  "intent",
  "running",
  "ready",
  "dead",
  "bound",
] as const;

export interface IssueCandidateJournalAddress {
  repository: RepositoryIdentityV1;
  key: string;
  legacy: string;
  current: string;
}

export interface IssueCandidateJournal {
  phases: Map<
    Exclude<IssueCandidatePhaseV1, "bound">,
    Exclude<IssueCandidateReviewRowV1, IssueCandidateBoundV1>
  >;
  bindings: IssueCandidateBoundV1[];
}

export function emptyIssueCandidateJournal(): IssueCandidateJournal {
  return { phases: new Map(), bindings: [] };
}

export async function issueCandidateJournalAddress(
  input: RepositoryIdentityV1,
  key: string,
): Promise<IssueCandidateJournalAddress> {
  const repository = parseRepositoryIdentity(input, "$.repository");
  const path = `${await canonicalStringifySha256(repository)}/${key}`;
  return { repository, key, legacy: `v1/${path}`, current: `v2/${path}` };
}

/** New bindings are scoped by PR in the namespace the V1 reader skips. */
export function issueCandidateJournalPath(
  address: IssueCandidateJournalAddress,
  row: IssueCandidateReviewRowV1,
): string {
  if (row.phase === "bound") {
    return `${address.current}/bindings/${row.pullRequestNumber}.json`;
  }
  const directory = row.version === "v1" ? address.legacy : address.current;
  return `${directory}/${row.phase}.json`;
}

export async function issueCandidateJournalAddressMatches(
  address: IssueCandidateJournalAddress,
  row: IssueCandidateReviewRowV1,
): Promise<boolean> {
  const previous = row.attempt?.previousKey;
  const expectedKey = previous == null
    ? await issueCandidateKey(row.binding)
    : await nextIssueCandidateAttemptKey(previous);
  return sameRepository(address.repository, row.binding.repository) &&
    address.key === await issueCandidateAttemptKey(row) &&
    address.key === expectedKey &&
    row.requestId === `issue-review:${address.key}`;
}

export function issueCandidateJournalRow(
  journal: IssueCandidateJournal,
  phase: IssueCandidatePhaseV1,
  pullRequestNumber?: number,
): IssueCandidateReviewRowV1 | undefined {
  if (phase !== "bound") return journal.phases.get(phase);
  return pullRequestNumber === undefined
    ? journal.bindings[0]
    : journal.bindings.find((row) =>
      row.pullRequestNumber === pullRequestNumber
    );
}

export function addIssueCandidateJournalRow(
  journal: IssueCandidateJournal,
  row: IssueCandidateReviewRowV1,
): void {
  if (row.phase === "bound") journal.bindings.push(row);
  else journal.phases.set(row.phase, row);
}

export async function parseIssueCandidateJournal(
  address: IssueCandidateJournalAddress,
  entries: { path: string; sha: string }[],
  blobs: string[],
): Promise<PortResultV1<IssueCandidateJournal>> {
  const journal = emptyIssueCandidateJournal();
  try {
    for (const [index, entry] of entries.entries()) {
      const text = blobs[index];
      const row = parseIssueCandidateReviewRowV1(JSON.parse(text));
      const legacyBound = row.phase === "bound" && row.version === "v1" &&
        row.previousBindingDigest === undefined &&
        entry.path === `${address.legacy}/bound.json`;
      if (
        !await issueCandidateJournalAddressMatches(address, row) ||
        (!legacyBound &&
          entry.path !== issueCandidateJournalPath(address, row)) ||
        text !== `${canonicalStringify(row)}\n` ||
        issueCandidateJournalRow(
            journal,
            row.phase,
            row.phase === "bound" ? row.pullRequestNumber : undefined,
          ) !== undefined
      ) {
        return portError(
          "invalid",
          "review journal row does not match its address",
        );
      }
      addIssueCandidateJournalRow(journal, row);
    }
  } catch {
    return portError("invalid", "review journal row failed validation");
  }
  const invalid = await issueCandidateJournalLineageError(journal);
  return invalid === null ? portOk(journal) : portError("invalid", invalid);
}

function sameIntent(
  intent: IssueCandidateIntentV1,
  row: IssueCandidateReviewRowV1,
): boolean {
  return row.version === intent.version &&
    canonicalStringify(row.attempt ?? null) ===
      canonicalStringify(intent.attempt ?? null) &&
    canonicalStringify(row.binding) === canonicalStringify(intent.binding) &&
    row.requestedAt === intent.requestedAt && row.round === intent.round &&
    row.reservationId === intent.reservationId &&
    row.requestId === intent.requestId;
}

export async function issueCandidateJournalLineageError(
  journal: IssueCandidateJournal,
): Promise<string | null> {
  const { phases, bindings } = journal;
  if (phases.size === 0 && bindings.length === 0) return null;
  const intent = phases.get("intent");
  if (intent?.phase !== "intent") return "review intent is missing";
  for (const row of [...phases.values(), ...bindings]) {
    if (!sameIntent(intent, row)) return "review journal identity changed";
  }
  const running = phases.get("running");
  const ready = phases.get("ready");
  const dead = phases.get("dead");
  if (dead?.phase === "dead") {
    if (ready !== undefined) return "review attempt is already terminal";
    const digest = running === undefined
      ? null
      : await canonicalStringifySha256(running);
    if (dead.runningDigest !== digest) {
      return "dead review running digest mismatch";
    }
  }
  if (ready?.phase === "ready") {
    if (
      running?.phase !== "running" ||
      canonicalStringify(ready.execution) !== canonicalStringify({
          ...running.execution,
          turnId: ready.execution.turnId,
          resultId: ready.execution.resultId,
          actual: ready.execution.actual,
        })
    ) return "review execution differs from its running journal";
    if (ready.resultDigest !== await canonicalStringifySha256(ready.result)) {
      return "review result differs from its ready journal";
    }
  }
  if (bindings.length === 0) return null;
  if (ready?.phase !== "ready") {
    return "pull request binding has no ready journal";
  }
  const readyDigest = await canonicalStringifySha256(ready);
  const byPredecessor = new Map<string | undefined, IssueCandidateBoundV1>();
  const reviewIds = new Set<number>();
  for (const binding of bindings) {
    const previous = binding.previousBindingDigest;
    if (
      binding.readyDigest !== readyDigest ||
      binding.boundAt < ready.completedAt ||
      byPredecessor.has(previous) || reviewIds.has(binding.reviewId)
    ) {
      return "pull request binding differs from its ready journal or predecessor";
    }
    byPredecessor.set(previous, binding);
    reviewIds.add(binding.reviewId);
  }
  const ordered: IssueCandidateBoundV1[] = [];
  let cursor: string | undefined;
  let boundAt = ready.completedAt;
  for (
    let next = byPredecessor.get(cursor);
    next;
    next = byPredecessor.get(cursor)
  ) {
    if (next.boundAt < boundAt) return "pull request binding moved backward";
    byPredecessor.delete(cursor);
    ordered.push(next);
    boundAt = next.boundAt;
    cursor = await canonicalStringifySha256(next);
  }
  if (byPredecessor.size > 0) {
    return "pull request binding predecessor is missing";
  }
  journal.bindings = ordered;
  return null;
}

export function issueCandidateJournalSuccessorError(
  current: IssueCandidateIntentV1,
  previous: IssueCandidateJournal,
): string | null {
  const dead = previous.phases.get("dead");
  if (dead?.phase !== "dead") return "previous review attempt is not dead";
  if (
    canonicalStringify(dead.binding) !== canonicalStringify(current.binding) ||
    current.round <= dead.round ||
    current.reservationId === dead.reservationId ||
    current.requestedAt < dead.deadAt
  ) return "review successor does not advance the exact dead attempt";
  return null;
}
