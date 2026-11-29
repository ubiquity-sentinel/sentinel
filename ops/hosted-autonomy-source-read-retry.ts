import type { RepairStateSnapshotV1 } from "../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../src/contracts/work-record.ts";
import {
  ATTEMPT_DETAIL_SOURCE_READ_UNAVAILABLE,
  SOURCE_READ_RETRIES_EXHAUSTED,
} from "../src/repair/attempt-policy.ts";
import {
  REPEAT_FAILURE_PARK_THRESHOLD,
  repeatFailureStreak,
} from "./hosted-autonomy-repeat-failure.ts";

export const SOURCE_READ_EXHAUSTED_DETAIL =
  `${SOURCE_READ_RETRIES_EXHAUSTED} (${
    REPEAT_FAILURE_PARK_THRESHOLD - 1
  } retries)`;

// Start after one supervisor interval and double once before the last try.
const SOURCE_READ_BACKOFF_MS = 5 * 60_000;

/** Use the durable source-read streak across base and runtime revisions. */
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

  const streak = repeatFailureStreak(snapshot, record);
  const failures = streak?.count ?? 1;
  if (failures >= REPEAT_FAILURE_PARK_THRESHOLD) return "exhausted";
  // The blocker proves one refusal even if its old attempt memory is absent.
  const lastFailure = Math.max(blocker.since, streak?.lastAtMs ?? 0);
  const delay = SOURCE_READ_BACKOFF_MS * 2 ** (failures - 1);
  return now - lastFailure < delay ? "backoff" : "ready";
}
