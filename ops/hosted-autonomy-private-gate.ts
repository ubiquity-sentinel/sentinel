import { isGitSha } from "../src/contracts/brands.ts";
import type {
  PrivateGateMergeReceiptReferenceV1,
  PrivateGateSubjectV1,
} from "../src/contracts/private-gate.ts";
import {
  checkReviewTaskStatement,
  type ReviewReceiptV1,
  reviewTaskStatementDigest,
  type ReviewTaskStatementV1,
} from "../src/contracts/review-receipt.ts";
import { hasTakeoverCustody } from "../src/github/existing-pr-takeover-provenance.ts";
import {
  isLocalRepairIssue,
  issueAuthorAdmitted,
} from "../src/repair/issue-admission.ts";
import {
  mergeIntentKey,
  privateGateMergeIntentKey,
  privateGateMergeIntentReference,
  privateGateReceiptReference,
} from "../src/repair/keys.ts";
import { privateGateQueueAhead } from "../src/repair/private-gate-delivery-queue.ts";
import { currentMergeReviewReceipt } from "../src/repair/private-gate-delivery.ts";
import {
  evaluatePrivateGate,
  privateGateTargetCheckState,
} from "../src/repair/private-gate-target-checks.ts";
import { reviewAuthorizesMerge } from "../src/repair/review-gate.ts";
import {
  ownerMergeWait,
  withOwnerLanding,
} from "../src/repair/owner-landing.ts";
import {
  advanceToDelivery,
  clearIntent,
  setIntent,
  setWait,
} from "../src/repair/transitions.ts";
import {
  HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR,
  HOSTED_AUTONOMY_TRUSTED_AUTHORS,
  hostedIssueKey,
} from "./hosted-autonomy-policy.ts";
import {
  type HostedAutonomyPassContextV1,
  type HostedAutonomyScopeV1,
  hostedPassDeadlineReached,
} from "./hosted-autonomy-scopes.ts";
import {
  latestAuthorizingReceipt,
  parkedStep,
  preMergeGate,
  spentDeliveryAdmissible,
} from "./hosted-autonomy-spent-delivery.ts";
import type {
  HostedAutonomyPullV1,
  HostedAutonomyRecordV1,
} from "./hosted-autonomy-types.ts";

interface GateAdmission {
  context: HostedAutonomyPassContextV1;
  scope: HostedAutonomyScopeV1;
  record: HostedAutonomyRecordV1;
  review: ReviewReceiptV1;
}

type SubjectRead =
  | {
    kind: "current";
    subject: PrivateGateSubjectV1;
    pull: HostedAutonomyPullV1;
    task: ReviewTaskStatementV1;
  }
  | { kind: "refused"; reason: string };

/** Authenticate the live issue and exact open publication before any gate effect. */
async function readSubject(
  { context, scope, record, review }: GateAdmission,
): Promise<SubjectRead> {
  const { pr, base, head, branch } = record.target;
  const issueNumber = record.related.issueNumber;
  const { surface, baseBranch } = scope;
  if (
    surface === null || baseBranch === null || pr === null || base === null ||
    head === null || branch === null || issueNumber === null ||
    record.source.kind !== "issue" || record.source.id !== String(issueNumber)
  ) return { kind: "refused", reason: "private_gate_identity_unavailable" };
  if (
    context.closedIssues.has(hostedIssueKey(record.repository, issueNumber))
  ) {
    return { kind: "refused", reason: "issue_not_open" };
  }
  const issue = await surface.readIssueFacts?.(issueNumber, true) ?? null;
  if (
    issue === null || issue.number !== issueNumber || issue.state !== "open"
  ) {
    return { kind: "refused", reason: "issue_not_open" };
  }
  if (issue.labels === undefined) {
    return { kind: "refused", reason: "issue_labels_unavailable" };
  }
  if (!issueAuthorAdmitted(issue) || !isLocalRepairIssue(issue)) {
    return { kind: "refused", reason: "issue_not_admitted" };
  }
  const text = { issueNumber, title: issue.title, body: issue.body };
  const taskDigest = await reviewTaskStatementDigest(text);
  const task = await checkReviewTaskStatement({ ...text, digest: taskDigest });
  if (
    !task.ok || !reviewAuthorizesMerge(
      review,
      record,
      HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR,
      task.statement,
    )
  ) return { kind: "refused", reason: "task_acceptance_refused" };
  const pull = await context.readPull(scope, pr);
  if (
    pull === null || pull.number !== pr || pull.merged ||
    pull.state !== "open" || pull.headSha !== head ||
    pull.author === null ||
    !HOSTED_AUTONOMY_TRUSTED_AUTHORS.includes(pull.author)
  ) return { kind: "refused", reason: "pull_changed" };
  if (pull.baseRef !== baseBranch || pull.baseSha !== base) {
    return { kind: "refused", reason: "base_moved" };
  }
  if (await surface.readBaseTip(branch) !== head) {
    return { kind: "refused", reason: "pull_changed" };
  }
  return {
    kind: "current",
    pull,
    task: task.statement,
    subject: {
      workId: record.id,
      pullNumber: pr,
      issueNumber,
      taskDigest,
      base,
      head,
      baseRef: baseBranch,
      headRef: branch,
    },
  };
}

/** A saved launcher or runtime intent must name the same exact review. */
function privateGateMergeIntentMatches(
  record: HostedAutonomyRecordV1,
  review: ReviewReceiptV1,
): boolean {
  const { pr, head, base, branch } = record.target;
  const intent = record.intent;
  return intent?.kind === "merge" && pr !== null && head !== null &&
    base !== null && branch !== null &&
    (intent.key === mergeIntentKey(pr, head) ||
      privateGateMergeIntentReference(intent.key, pr, head) !== null) &&
    intent.pr === pr && intent.branch === branch &&
    intent.expectedHead === head &&
    intent.observedBase === base && intent.requestId === review.requestId &&
    intent.resultId === review.resultId;
}

/** Keep the ordinary V1 merge intent so the runtime and prior reader can resume it. */
export function privateGateMergeIntent(
  record: HostedAutonomyRecordV1,
  review: ReviewReceiptV1,
  reference: PrivateGateMergeReceiptReferenceV1,
  now: number,
): HostedAutonomyRecordV1 {
  const { pr, head, base, branch } = record.target;
  if (
    pr === null || head === null || base === null || branch === null ||
    record.intent !== null
  ) throw new Error("private gate merge intent could not bind the candidate");
  return setIntent(advanceToDelivery(record, now), {
    kind: "merge",
    key: privateGateMergeIntentKey(pr, head, reference),
    startedAt: now,
    branch,
    pr,
    expectedHead: head,
    observedBase: base,
    requestId: review.requestId,
    resultId: review.resultId,
  }, now);
}

type GateRead =
  | { kind: "refused"; reason: string }
  | { kind: "runtime"; reason: string }
  | { kind: "owner"; reason: string; paths: readonly string[] }
  | { kind: "authorized"; reference: PrivateGateMergeReceiptReferenceV1 };

/** Verify an already-merged enrolled pull before the launcher can book it. */
export async function settleHostedPrivateGateLanding(
  scope: HostedAutonomyScopeV1,
  record: HostedAutonomyRecordV1,
  pull: HostedAutonomyPullV1,
): Promise<"gated" | "without_receipt" | "off_tip" | "unavailable"> {
  const surface = scope.surface;
  const gate = surface?.privateGate;
  const { pr, base, head } = record.target;
  const mergeSha = pull.mergeCommitSha;
  if (
    surface === null || gate === undefined || pr === null ||
    pull.number !== pr || pull.headSha !== head ||
    !isGitSha(base) || !isGitSha(head) || !isGitSha(mergeSha) ||
    pull.baseRef !== scope.baseBranch || !pull.revisionOnBaseBranch
  ) return "unavailable";
  const ref = record.intent?.kind === "merge"
    ? privateGateMergeIntentReference(record.intent.key, pr, head)
    : null;
  const parents = pull.parents;
  const twoParents = parents.length === 2 && parents[0] === base &&
    parents[1] === head;
  if (
    !twoParents && (ref !== null || parents.length !== 1 || parents[0] !== base)
  ) {
    return "off_tip";
  }
  try {
    const [tree, headTree] = await Promise.all([
      surface.readCommitTree?.(mergeSha),
      surface.readCommitTree?.(head),
    ]);
    if (!isGitSha(tree) || !isGitSha(headTree)) return "unavailable";
    if (tree !== headTree) return "off_tip";
    if (ref === null || pull.mergedBy !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR) {
      return "without_receipt";
    }
    const settled = await gate.recordLanding?.({
      reference: ref,
      workId: record.id,
      pullNumber: pr,
      base,
      head,
      mergeSha,
      tree,
    });
    return settled?.ok ? "gated" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function privateGateOwnerHandoff(
  record: HostedAutonomyRecordV1,
  paths: readonly string[],
  now: number,
): HostedAutonomyRecordV1 {
  const ready = withOwnerLanding(
    advanceToDelivery(clearIntent(record, now), now),
    paths,
    now,
  );
  return setWait(ready, ownerMergeWait(ready, now), now);
}

/** Maintenance reads only. The runtime owns gate effects and executes the merge intent. */
async function readPrivateGateMerge(
  input: GateAdmission,
  beforeIntent: (
    current: Extract<SubjectRead, { kind: "current" }>,
  ) => Promise<string | null>,
): Promise<GateRead> {
  const { context, scope, record, review } = input;
  const gate = scope.surface?.privateGate;
  if (gate === undefined) {
    return { kind: "refused", reason: "private_gate_unavailable" };
  }
  if (
    record.intent === null
      ? (record.nextStep === "review" && record.wait !== null)
      : !privateGateMergeIntentMatches(record, review)
  ) return { kind: "refused", reason: "private_gate_merge_intent_changed" };
  try {
    const currentReview = await currentMergeReviewReceipt(
      context.snapshot,
      record,
    );
    if (currentReview?.id !== review.id) {
      return {
        kind: "refused",
        reason: "private_gate_current_head_review_required",
      };
    }
    const current = await readSubject(input);
    if (current.kind === "refused") return current;
    const { subject } = current;
    if (await context.readTip(scope) !== subject.base) {
      return { kind: "refused", reason: "base_moved" };
    }
    if (hostedPassDeadlineReached(context)) {
      return { kind: "refused", reason: "private_gate_deadline" };
    }
    const verified = await evaluatePrivateGate(
      gate,
      subject,
      "verify",
      record.repository,
    );
    if (verified.kind === "parked") {
      return { kind: "runtime", reason: "private_gate_attempts_exhausted" };
    }
    const checks = verified.kind === "changed_ci"
      ? undefined
      : await scope.surface?.privateGateChecks?.(subject.head);
    const target = checks == null
      ? null
      : privateGateTargetCheckState(record.repository, checks);
    if (verified.kind === "passed" && target?.kind === "ready") {
      const refusal = await beforeIntent(current);
      if (refusal !== null) return { kind: "refused", reason: refusal };
    }
    const finalRead = await readSubject(input);
    if (finalRead.kind === "refused") return finalRead;
    if (await context.readTip(scope) !== subject.base) {
      return { kind: "refused", reason: "base_moved" };
    }
    if (verified.kind === "changed_ci") {
      return {
        kind: "owner",
        reason: "private_gate_changed_ci",
        paths: verified.paths,
      };
    }
    if (target === null) {
      return { kind: "refused", reason: "target_checks_unavailable" };
    }
    if (target.kind !== "ready") {
      return {
        kind: "refused",
        reason: target.kind === "failed"
          ? "target_checks_failed"
          : "target_checks_pending",
      };
    }
    if (verified.kind === "waiting") {
      return {
        kind: "runtime",
        reason: `private_gate_wait:${verified.reason}`,
      };
    }
    if (verified.kind === "failed") {
      return { kind: "runtime", reason: "private_gate_failed" };
    }
    const reference = privateGateReceiptReference(verified.receipt);
    const intentKey = record.intent?.key;
    if (
      intentKey !== undefined &&
      intentKey !== mergeIntentKey(subject.pullNumber, subject.head) &&
      intentKey !== privateGateMergeIntentKey(
          subject.pullNumber,
          subject.head,
          reference,
        )
    ) return { kind: "refused", reason: "private_gate_merge_intent_changed" };
    return { kind: "authorized", reference };
  } catch {
    return { kind: "refused", reason: "private_gate_unavailable" };
  }
}

/** Use the launcher's own live merge checks when testing another row's place. */
async function verifiedPrivateGatePeer(
  input: GateAdmission,
  record: HostedAutonomyRecordV1,
): Promise<boolean> {
  const { context, scope } = input;
  if (
    hasTakeoverCustody(record) ||
    (parkedStep(record) && !spentDeliveryAdmissible(record, context.snapshot))
  ) return false;
  const review = await currentMergeReviewReceipt(context.snapshot, record);
  if (review === null) return false;
  const result = await readPrivateGateMerge(
    { ...input, record, review },
    async ({ subject, pull, task }) => {
      const latest = latestAuthorizingReceipt(context.snapshot, record, task);
      if (latest.kind !== "authorized" || latest.receipt.id !== review.id) {
        return "private_gate_current_head_review_required";
      }
      const { refusal } = await preMergeGate({
        context,
        scope,
        record,
        receipt: review,
        pull,
        baseTip: subject.base,
        tipGreen: new Map(),
      });
      return refusal;
    },
  );
  return result.kind === "authorized";
}

export async function authorizePrivateGateMerge(
  input: GateAdmission,
  eligible: (record: HostedAutonomyRecordV1) => boolean,
): Promise<GateRead> {
  const { context, record } = input;
  return await readPrivateGateMerge(input, async ({ subject }) => {
    const deadlineReached = () => hostedPassDeadlineReached(context);
    const ahead = await privateGateQueueAhead(
      context.snapshot,
      record,
      subject.base,
      deadlineReached,
      (peer) =>
        eligible(peer)
          ? verifiedPrivateGatePeer(input, peer)
          : Promise.resolve(false),
    );
    if (deadlineReached()) return "private_gate_deadline";
    return ahead === null ? null : `private_gate_queue:${ahead.id}`;
  });
}
