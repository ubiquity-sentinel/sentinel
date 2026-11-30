import assert from "node:assert/strict";
import {
  allReservationsV1,
  type RepairStateSnapshotV1,
} from "../../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import {
  isIssueCandidateHeld,
  pendingIssueCandidatePreservation,
} from "../../src/repair/issue-candidate-markers.ts";
import { sameRepositoryIdentity } from "../../src/repair/loop-records.ts";

export function assertPendingMatrixPreservation(record: WorkRecordV1): void {
  assert.ok(pendingIssueCandidatePreservation(record));
  assert.ok(isIssueCandidateHeld(record));
  assert.equal(record.wait?.reason, "unavailable");
  assert.equal(record.wait?.until, null);
  assert.equal(record.target.candidateState?.preserved, null);
  assert.equal(record.target.pr, null);
}

export function assertReviewedMatrixPublication(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
): void {
  const { base, head, pr, candidateState } = record.target;
  assert.ok(head !== null && pr !== null);
  assert.equal(candidateState?.preserved?.head, head);
  assert.equal(candidateState?.preserved?.base, base);
  assert.equal(candidateState?.publishedHead, head);
  const receipts = snapshot.reviews.filter((receipt) =>
    sameRepositoryIdentity(receipt.repository, record.repository) &&
    receipt.pullRequest.number === pr && receipt.pullRequest.head === head
  );
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.outcome, "completed");
  assert.equal(receipts[0]?.pullRequest.base, base);
  assert.equal(
    receipts[0]?.taskAcceptance?.issueNumber,
    record.related.issueNumber,
  );
  assert.equal(receipts[0]?.taskAcceptance?.verdict, "fulfilled");
  const charges = allReservationsV1(snapshot).filter((reservation) =>
    sameRepositoryIdentity(reservation.repository, record.repository) &&
    reservation.taskId === record.id && reservation.head === head &&
    reservation.purpose === "review_request"
  );
  assert.equal(charges.length, 1);
  assert.equal(charges[0]?.outcome, "submitted");
}
