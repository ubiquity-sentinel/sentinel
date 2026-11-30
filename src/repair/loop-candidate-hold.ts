import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  candidateCorrectionAnchor,
  candidateReviewAttempt,
  isIssueCandidateHeld,
  isIssueCandidateMode,
  pendingIssueCandidatePreservation,
} from "./issue-candidate-markers.ts";
import { preserveIssueCandidateHold } from "./issue-candidate-retry.ts";
import {
  candidatePreservationRef,
  implementationIntentKey,
  pullRequestIntentKey,
  pushIntentKey,
} from "./keys.ts";
import { persistWork } from "./loop-state.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";

function carriesMarker(record: WorkRecordV1, kind: "attempt" | "correction") {
  return record.evidence.some((item) =>
    item.kind === "review_receipt" &&
    (item.ref.startsWith(`artifact:issue-review-first/v1/${kind}/`) ||
      item.ref.startsWith(`artifact:issue-review-first/v2/${kind}/`))
  );
}

/** Validate the stored operation and its exact preservation descriptor before scheduling it. */
export async function issueCandidateHoldRefusal(
  record: WorkRecordV1,
): Promise<string | null> {
  const { source, related, target, intent } = record;
  const { base, head, branch, candidateState, retiredOwnPr } = target;
  if (
    record.nextStep !== "work" || record.blocker !== null ||
    source.kind !== "issue" || related.issueNumber === null ||
    head === null || head === base || branch === null
  ) return "candidate review work identity unavailable";
  if (intent?.kind === "candidate_preservation") {
    if (
      pendingIssueCandidatePreservation(record) &&
      candidateState?.preserved === null && intent.requestId !== null &&
      intent.key === implementationIntentKey(intent.requestId) &&
      intent.pr === null && intent.resultId === null &&
      intent.branch === await candidatePreservationRef(
          record.repository,
          record.id,
          intent.key,
        )
    ) return null;
    return "candidate preservation intent identity mismatch";
  }
  const preserved = candidateState?.preserved;
  if (
    !isIssueCandidateMode(record) ||
    !preserved || preserved.base !== base || preserved.head !== head ||
    preserved.ref !== await candidatePreservationRef(
        record.repository,
        record.id,
        preserved.operationKey,
      )
  ) return "candidate review preservation identity unavailable";
  if (
    carriesMarker(record, "attempt") && candidateReviewAttempt(record) === null
  ) {
    return "candidate review attempt evidence is malformed";
  }
  const correction = candidateCorrectionAnchor(record);
  if (carriesMarker(record, "correction") && correction === null) {
    return "candidate review correction evidence is malformed";
  }
  if (intent === null) return null;
  if (
    intent.branch !== branch || intent.observedBase !== base ||
    intent.pr !== null || intent.resultId !== null
  ) return "candidate review operation identity mismatch";
  if (intent.kind === "implementation") {
    return correction !== null && intent.requestId !== null &&
        intent.expectedHead === null &&
        intent.key === implementationIntentKey(intent.requestId)
      ? null
      : "candidate correction intent identity mismatch";
  }
  if (intent.kind !== "push" && intent.kind !== "pull_request") {
    return "candidate review awaits the current operation";
  }
  const key = intent.kind === "push"
    ? pushIntentKey(head)
    : pullRequestIntentKey(head, retiredOwnPr);
  return intent.key === key && intent.expectedHead === head &&
      intent.requestId === null
    ? null
    : "candidate publication intent identity mismatch";
}

/** Recover a hold dropped by a writer that only knows the V1 work record. */
export async function reconcileIssueCandidateHold(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<StepResultV1> {
  const refusal = await issueCandidateHoldRefusal(record);
  if (refusal !== null) return { kind: "deferred", detail: refusal };
  if (isIssueCandidateHeld(record)) {
    return {
      kind: "deferred",
      detail: "candidate review hold already present",
    };
  }
  const now = deps.clock.now();
  if (now >= context.bounds.runDeadline) {
    return {
      kind: "margin",
      detail: "candidate hold recovery crossed the run deadline",
    };
  }
  if (context.head === null) {
    return { kind: "state_error", detail: "repair state unavailable" };
  }
  return persistWork(
    deps,
    context,
    preserveIssueCandidateHold({ ...record, updatedAt: now }),
    context.head,
  );
}

const CANDIDATE_EVIDENCE_FAULTS = new Set([
  "candidate native review completion is invalid",
  "candidate publication review charge is unproved",
  "candidate review COMMENT identity mismatch",
  "candidate review correction has no findings",
  "candidate review existing pull request binding mismatch",
  "candidate review journal identity mismatch",
  "candidate review journal is invalid",
  "candidate review ordinal mismatch",
  "candidate review pull request receipt already differs",
  "candidate review pull request receipt binding mismatch",
  "candidate review pull request receipt is invalid",
  "candidate review reservation mismatch",
]);

/** Only faults in an individual candidate's evidence can yield to another row. */
export function deferCandidateEvidenceFault(
  result: StepResultV1,
): StepResultV1 {
  return result.kind === "state_error" &&
      CANDIDATE_EVIDENCE_FAULTS.has(result.detail)
    ? { kind: "deferred", detail: result.detail }
    : result;
}
