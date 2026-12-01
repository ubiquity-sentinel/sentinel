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

/** Structural contenders on this tip, before live review and merge verification. */
export function privateGateQueuePeers(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  tip: GitSha,
): WorkRecordV1[] {
  return snapshot.work.filter((peer) => {
    const { pr, branch, base, head } = peer.target;
    const issue = peer.related.issueNumber;
    if (
      peer.id === record.id ||
      !sameRepositoryIdentity(peer.repository, record.repository) ||
      peer.source.kind !== "issue" || issue === null ||
      peer.source.id !== String(issue) ||
      (peer.nextStep !== "delivery" &&
        (peer.nextStep !== "review" || peer.wait !== null)) ||
      base !== tip || head === null || pr === null || branch === null ||
      peer.ownerLanding !== undefined ||
      !legacyDependenciesDone(snapshot, peer) ||
      snapshot.releaseRequests.some((request) =>
        releaseRequestMatchesDelivery(request, peer)
      )
    ) return false;
    const intent = peer.intent;
    return intent === null ||
      (intent.kind === "merge" && intent.observedBase === tip &&
        intent.expectedHead === head && intent.pr === pr &&
        intent.branch === branch);
  });
}

function compareQueuePriority(left: WorkRecordV1, right: WorkRecordV1): number {
  const leftIntent = left.intent?.kind === "merge" ? left.intent : null;
  const rightIntent = right.intent?.kind === "merge" ? right.intent : null;
  return Number(rightIntent !== null) - Number(leftIntent !== null) ||
    (leftIntent !== null && rightIntent !== null
      ? leftIntent.startedAt - rightIntent.startedAt
      : 0) ||
    compareIssues(left, right);
}

/** Only a currently mergeable row may hold another merge or base refresh. */
export async function privateGateQueueAhead(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  tip: GitSha,
  deadlineReached: () => boolean,
  verify: (peer: WorkRecordV1) => Promise<boolean>,
): Promise<WorkRecordV1 | null> {
  const peers = privateGateQueuePeers(snapshot, record, tip)
    .filter((peer) =>
      record.target.base !== tip || compareQueuePriority(peer, record) < 0
    )
    .sort(compareQueuePriority);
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

export type PrivateGateCandidateEligibility = "delivery" | "request";

/** Land a verified peer before spending on another candidate on the same tip. */
export async function privateGateCandidateAhead(
  snapshot: RepairStateSnapshotV1,
  record: WorkRecordV1,
  tip: GitSha,
  deadlineReached: () => boolean,
  eligibility: (
    peer: WorkRecordV1,
  ) => Promise<PrivateGateCandidateEligibility | null>,
): Promise<
  { peer: WorkRecordV1; kind: PrivateGateCandidateEligibility } | null
> {
  const peers = privateGateQueuePeers(snapshot, record, tip)
    .sort(compareQueuePriority);
  let request: WorkRecordV1 | null = null;
  for (const peer of peers) {
    if (deadlineReached()) break;
    const kind = await eligibility(peer).catch(() => null);
    if (kind === "delivery") return { peer, kind };
    if (kind === "request" && compareQueuePriority(peer, record) < 0) {
      request ??= peer;
    }
  }
  return request === null ? null : { peer: request, kind: "request" };
}
