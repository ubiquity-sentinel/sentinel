/** Ordering for the enrolled delivery lane on the exact live base. */
import type { GitSha } from "../contracts/brands.ts";
import type { RepairStateSnapshotV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  legacyDependenciesDone,
  releaseRequestMatchesDelivery,
  sameRepositoryIdentity,
} from "./loop-records.ts";

function compareIssues(left: WorkRecordV1, right: WorkRecordV1): number {
  return (left.related.issueNumber ?? 0) - (right.related.issueNumber ?? 0) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

/**
 * Probe only rows that can outrank this verified candidate. A verified merge
 * already in flight goes first. Without an intent, the lowest live, verified
 * issue owns the next merge. The probe is read-only, and a fault only excludes
 * its row. Callers check their deadline again before writing.
 */
export async function privateGateQueueAhead(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  tip: GitSha,
  deadlineReached: () => boolean,
  verify: (peer: WorkRecordV1) => Promise<boolean>,
): Promise<WorkRecordV1 | null> {
  // An existing merge operation reconciles under its own exact intent.
  if (record.intent?.kind === "merge") return null;
  const peers = snapshot.work.filter((peer) => {
    const { pr, branch, base, head } = peer.target;
    const issue = peer.related.issueNumber;
    if (
      peer.id === record.id ||
      !sameRepositoryIdentity(peer.repository, record.repository) ||
      peer.source.kind !== "issue" || issue === null ||
      peer.source.id !== String(issue) ||
      base !== tip || head === null || pr === null || branch === null ||
      peer.ownerLanding !== undefined ||
      !legacyDependenciesDone(snapshot, peer) ||
      snapshot.releaseRequests.some((request) =>
        releaseRequestMatchesDelivery(request, peer)
      )
    ) return false;
    const intent = peer.intent;
    return intent === null
      ? compareIssues(peer, record) < 0
      : intent.kind === "merge" && intent.observedBase === tip &&
        intent.expectedHead === head && intent.pr === pr &&
        intent.branch === branch;
  }).sort((left, right) =>
    Number(right.intent !== null) - Number(left.intent !== null) ||
    compareIssues(left, right)
  );
  for (const peer of peers) {
    if (deadlineReached()) break;
    try {
      if (await verify(peer)) return peer;
    } catch {
      // An unreadable contender cannot establish authority for this base.
    }
  }
  return null;
}
