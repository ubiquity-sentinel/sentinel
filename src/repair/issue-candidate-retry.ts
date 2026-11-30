import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  candidateHoldReason,
  isIssueCandidateMode,
  pendingIssueCandidatePreservation,
} from "./issue-candidate-markers.ts";

const RETRY_PREFIX = "artifact:issue-review-first/v1/retry/";

function retryAddress(record: WorkRecordV1): string | null {
  const { base, head } = record.target;
  return head === null ? null : `${RETRY_PREFIX}${base}/${head}/`;
}

/** The retry of this candidate only. Evidence for a different head or base is inert. */
export function issueCandidateRetryAt(record: WorkRecordV1): number | null {
  const address = retryAddress(record);
  if (address === null) return null;
  const refs = record.evidence.filter(({ kind, ref }) =>
    kind === "review_receipt" && ref.startsWith(address)
  );
  if (refs.length !== 1) return null;
  const epoch = refs[0].ref.slice(address.length);
  const retryAt = Number(epoch);
  return /^(?:0|[1-9][0-9]*)$/.test(epoch) && Number.isSafeInteger(retryAt)
    ? retryAt
    : null;
}

/** Keep the finite retry while representing the hold in the prior reader's V1 shape. */
export function preserveIssueCandidateHold(record: WorkRecordV1): WorkRecordV1 {
  if (
    record.nextStep !== "work" ||
    (!isIssueCandidateMode(record) &&
      !pendingIssueCandidatePreservation(record))
  ) return record;
  const reason = candidateHoldReason(record);
  if (record.wait?.reason === reason && record.wait.until === null) {
    return record;
  }
  const address = retryAddress(record);
  const until = record.wait?.until;
  const evidence = address !== null && typeof until === "number" &&
      Number.isSafeInteger(until) && until >= 0
    ? [
      ...record.evidence.filter(({ kind, ref }) =>
        kind !== "review_receipt" || !ref.startsWith(RETRY_PREFIX)
      ),
      { kind: "review_receipt" as const, ref: address + until },
    ]
    : record.evidence;
  return {
    ...record,
    evidence,
    wait: {
      reason,
      since: record.wait?.since ?? record.updatedAt,
      until: null,
    },
  };
}
