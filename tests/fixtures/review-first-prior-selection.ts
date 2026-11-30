/**
 * Frozen eligibility functions from src/repair/selection.ts at public
 * 93978391c8ca0f299e23411d85466b8f79eb94fc, lines 165–169 and 206–226.
 * Import paths are relative to this fixture. The rollback test checks the
 * function bytes against the prior revision and pins the imported marker check.
 */
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import { baseReviewHeld } from "../../src/repair/base-satisfaction-marker.ts";

export function isWaiting(record: WorkRecordV1, now: number): boolean {
  if (record.wait === null) return false;
  if (record.wait.until === null || baseReviewHeld(record)) return true;
  return now < record.wait.until;
}

export function isEligible(
  record: WorkRecordV1,
  snapshot: RepairStateSnapshotV1,
  now: number,
): boolean {
  if (record.nextStep === "done" || record.nextStep === "blocked") return false;
  if (isWaiting(record, now)) return false;
  if (!dependenciesDone(record, snapshot)) return false;
  return true;
}

function dependenciesDone(
  record: WorkRecordV1,
  snapshot: RepairStateSnapshotV1,
): boolean {
  for (const dependency of record.dependencies) {
    const dep = snapshot.work.find((work) => work.id === dependency);
    if (dep === undefined || dep.nextStep !== "done") return false;
  }
  return true;
}
