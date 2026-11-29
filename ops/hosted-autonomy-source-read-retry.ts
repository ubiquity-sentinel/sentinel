import {
  allReservationsV1,
  type RepairStateSnapshotV1,
} from "../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../src/contracts/work-record.ts";
import {
  ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE,
  SOURCE_READ_RETRIES_EXHAUSTED,
} from "../src/repair/attempt-policy.ts";
import { REPEAT_FAILURE_PARK_THRESHOLD } from "./hosted-autonomy-repeat-failure.ts";
import { sameRepository } from "./hosted-autonomy-policy.ts";

export const SOURCE_READ_EXHAUSTED_DETAIL =
  `${SOURCE_READ_RETRIES_EXHAUSTED} (${
    REPEAT_FAILURE_PARK_THRESHOLD - 1
  } retries)`;

// Start after one supervisor interval and double once before the last try.
const SOURCE_READ_BACKOFF_MS = 5 * 60_000;

/** A different cell failure never replenishes a source-read retry. */
export function sourceReadRetryDelay(failures: number): number | null {
  return failures >= REPEAT_FAILURE_PARK_THRESHOLD
    ? null
    : SOURCE_READ_BACKOFF_MS * 2 ** (failures - 1);
}

export function sourceReadRetryVerdict(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  now: number,
): "ready" | "backoff" | "exhausted" | null {
  const blocker = record.blocker;
  if (
    blocker?.kind !== "other" ||
    blocker.message !== ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE ||
    record.source.kind !== "issue" || record.related.issueNumber === null
  ) return null;

  let sourceFailures = 0;
  let recordedFailures = 0;
  let lastFailure = blocker.since;
  for (const memory of snapshot.attemptMemory) {
    if (
      memory.taskId !== record.id || memory.purpose !== "implementation" ||
      !sameRepository(memory.repository, record.repository)
    ) continue;
    for (const entry of memory.entries) {
      recordedFailures += entry.count;
      if (entry.detail === ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE) {
        sourceFailures += entry.count;
        lastFailure = Math.max(lastFailure, entry.lastAtMs);
      }
    }
  }
  // A historical park can predate attempt memory. Its ambiguous charge
  // survives the first re-arm (including in the archive). Carry one possible
  // original refusal when the ledger has an unattributed settlement.
  const ambiguous =
    allReservationsV1(snapshot).filter((row) =>
      row.taskId === record.id &&
      sameRepository(row.repository, record.repository) &&
      row.purpose !== "review_request" && row.outcome === "ambiguous"
    ).length;
  const failures = Math.max(
    1,
    sourceFailures + Number(ambiguous > recordedFailures),
  );
  const delay = sourceReadRetryDelay(failures);
  if (delay === null) return "exhausted";
  return now - lastFailure < delay ? "backoff" : "ready";
}
