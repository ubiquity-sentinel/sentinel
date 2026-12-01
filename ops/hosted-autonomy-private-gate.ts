import { type GitSha, isGitSha } from "../src/contracts/brands.ts";
import type {
  PrivateGateDeliveryPortV1,
  PrivateGateMergeReceiptReferenceV1,
  PrivateGateSubjectV1,
} from "../src/contracts/private-gate.ts";
import {
  checkReviewTaskStatement,
  type ReviewReceiptV1,
  reviewTaskStatementDigest,
  type ReviewTaskStatementV1,
} from "../src/contracts/review-receipt.ts";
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
import { privateGateQueuePeers } from "../src/repair/private-gate-delivery-queue.ts";
import { currentMergeReviewReceipt } from "../src/repair/private-gate-delivery.ts";
import {
  evaluatePrivateGate,
  privateGateTargetCheckState,
} from "../src/repair/private-gate-target-checks.ts";
import { reviewAuthorizesMerge } from "../src/repair/review-gate.ts";
import { isGatewayVpsRepository } from "../src/repair/vps-delivery.ts";
import {
  OWNER_MERGE_REQUIRED,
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
  isHostedSelf,
} from "./hosted-autonomy-policy.ts";
import {
  type HostedAutonomyPassContextV1,
  type HostedAutonomyScopeV1,
  hostedPassDeadlineReached,
} from "./hosted-autonomy-scopes.ts";
import {
  protectedPathRefusal,
  sourceAdmissionRefusal,
} from "./hosted-autonomy-pull-file-gates.ts";
import {
  headIsGreen,
  HOSTED_AUTONOMY_SPENT_MOVED_BASE_MERGE,
  movedBaseRefusal,
  parkedStep,
  spentDeliveryAdmissible,
  spentMergeRefusal,
} from "./hosted-autonomy-spent-delivery.ts";
import { authorizingReceipt } from "./hosted-autonomy-delivery.ts";
import type { HostedDeliveryProof } from "./hosted-autonomy-delivery-proof.ts";
import { isVerifiedTrainLanding } from "./hosted-autonomy-private-gate-train.ts";
import { verifiedTrainDelivery } from "./hosted-autonomy-train-landing.ts";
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

const enrolledScopes = new WeakSet<HostedAutonomyScopeV1>();

/** A positive binding remains authoritative for this pass if the port drops. */
export function observesHostedPrivateGate(
  scope: HostedAutonomyScopeV1,
): boolean {
  if (enrolledScopes.has(scope)) return true;
  if (scope.surface?.privateGate === undefined) return false;
  enrolledScopes.add(scope);
  return true;
}

export interface HostedPrivateGateLandingProof {
  readonly trainReceipt: ReviewReceiptV1 | null;
}

const landingProofs = new WeakMap<HostedPrivateGateLandingProof, {
  scope: HostedAutonomyScopeV1;
  record: HostedAutonomyRecordV1;
  revision: GitSha;
}>();

/** Issue a proof only after the enrolled landing has been independently verified. */
export async function proveHostedPrivateGateLanding(
  context:
    & Pick<HostedAutonomyPassContextV1, "deps" | "snapshot">
    & Partial<Pick<HostedAutonomyPassContextV1, "actions">>,
  record: HostedAutonomyRecordV1,
  scope: HostedAutonomyScopeV1,
  pull: HostedAutonomyPullV1,
  task: ReviewTaskStatementV1 | null | "unavailable",
): Promise<HostedPrivateGateLandingProof | null | undefined> {
  if (!observesHostedPrivateGate(scope)) return undefined;
  const receipt = authorizingReceipt(context.snapshot, record, task);
  const revision = pull.mergeCommitSha;
  if (receipt === null || !isGitSha(revision)) return null;
  // An ordinary train has its own immutable base and tested tree.
  const trainInput = Object.freeze({
    deps: context.deps,
    record,
    pull,
    surface: scope.surface,
    baseBranch: scope.baseBranch,
  });
  const priorTrain = record.intent === null && record.blocker === null &&
    isVerifiedTrainLanding(await verifiedTrainDelivery(trainInput), trainInput);
  const landing = priorTrain
    ? "without_receipt"
    : await settleHostedPrivateGateLanding(scope, record, pull);
  if (landing !== "gated") {
    const detail = landing === "without_receipt"
      ? "landed_without_gate_receipt"
      : `private_gate_landing_${landing}`;
    const action = `delivery:${record.id}:${detail}`;
    if (!context.actions?.includes(action)) context.actions?.push(action);
  }
  if (landing === "off_tip" || landing === "unavailable") return null;
  const proof = Object.freeze({ trainReceipt: priorTrain ? receipt : null });
  landingProofs.set(proof, { scope, record, revision });
  return proof;
}

/** An ordinary delivery proof cannot authorize closure of an enrolled row. */
export function hostedPrivateGateLandingProofMatches(
  scope: HostedAutonomyScopeV1,
  record: HostedAutonomyRecordV1,
  delivery: HostedDeliveryProof,
): boolean {
  if (!observesHostedPrivateGate(scope)) return true;
  const proof = delivery.privateGateLanding;
  if (proof === undefined) return false;
  const seal = landingProofs.get(proof);
  return seal?.scope === scope && seal.record === record &&
    seal.revision === delivery.revision;
}

/** Verify an already-merged enrolled pull before the launcher can book it. */
async function settleHostedPrivateGateLanding(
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
    pull.number !== pr || !pull.merged ||
    !isGitSha(base) || !isGitSha(head) || !isGitSha(mergeSha)
  ) return "unavailable";
  const ref = record.intent?.kind === "merge"
    ? privateGateMergeIntentReference(record.intent.key, pr, head)
    : null;
  if (ref !== null) {
    if (
      (isGitSha(pull.headSha) && pull.headSha !== head) ||
      (pull.mergedBy && pull.mergedBy !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR)
    ) return "without_receipt";
    if (pull.mergedBy !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR) {
      return "unavailable";
    }
  }
  if (
    pull.headSha !== head || pull.baseRef === null ||
    (ref === null &&
      (!pull.revisionOnBaseBranch || pull.baseRef !== scope.baseBranch))
  ) return "unavailable";
  const parents = pull.parents.filter(isGitSha);
  if (parents.length !== pull.parents.length || parents.length === 0) {
    return "unavailable";
  }
  try {
    const tree = await surface.readCommitTree?.(mergeSha);
    if (!isGitSha(tree)) return "unavailable";
    if (ref === null) {
      const twoParents = parents.length === 2 && parents[0] === base &&
        parents[1] === head;
      if (!twoParents && (parents.length !== 1 || parents[0] !== base)) {
        return "off_tip";
      }
      const headTree = await surface.readCommitTree?.(head);
      if (!isGitSha(headTree)) return "unavailable";
      return tree === headTree ? "without_receipt" : "off_tip";
    }
    const settled = await gate.recordLanding?.({
      reference: ref,
      workId: record.id,
      pullNumber: pr,
      base,
      head,
      mergeSha,
      tree,
    }, { baseRef: pull.baseRef, parents });
    if (!settled?.ok) return "unavailable";
    if (settled.value === "other_destination") return "without_receipt";
    return settled.value === "off_tip" ? "off_tip" : "gated";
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

/**
 * Every gate between the pull read and the external merge except the final
 * task re-read and opt-out, in order: the spent gates of a parked record; the
 * reviewed base (a moved base refuses `base_moved` unless the moved-base
 * rule is enabled, which it is not by default, and the spent Gateway record
 * passes it, which also runs the spent gates); the
 * foreign base ref; green required CI on the exact head; and, onto a moved
 * base, green complete CI on the tip itself (read once per repository per
 * pass through `tipGreen`). `spent` is true when the merge is made under the
 * spent rule, so the Gateway record is written with `advanceToDelivery`.
 */
async function preMergeGate(
  input: GateAdmission & {
    pull: HostedAutonomyPullV1;
    baseTip: string;
    tipGreen: Map<string, boolean>;
  },
  gate: PrivateGateDeliveryPortV1 | undefined,
): Promise<{ refusal: string | null; spent: boolean }> {
  const { context, scope, record, review, pull, baseTip } = input;
  // A protected-path change is merged only by its repository owner.
  if (record.ownerLanding !== undefined) {
    return { refusal: OWNER_MERGE_REQUIRED, spent: false };
  }
  const { head, base } = record.target;
  const surface = scope.surface;
  if (surface === null || head === null || base === null) {
    return { refusal: "surface_unreadable", spent: false };
  }
  const self = isHostedSelf(record.repository);
  const parked = parkedStep(record);
  const moved = baseTip !== base;
  if (gate !== undefined && moved) {
    return { refusal: "base_moved", spent: false };
  }
  if (parked || moved) {
    if (
      moved &&
      (!(context.deps.spentMovedBaseMerge ??
        HOSTED_AUTONOMY_SPENT_MOVED_BASE_MERGE) ||
        !isGatewayVpsRepository(record.repository) ||
        !spentDeliveryAdmissible(record, context.snapshot))
    ) return { refusal: "base_moved", spent: false };
    const refusal = await spentMergeRefusal(context, scope, record, review);
    if (refusal !== null) return { refusal, spent: false };
  }
  if (moved) {
    const refusal = await movedBaseRefusal(surface, pull, base, baseTip);
    if (refusal !== null) return { refusal, spent: false };
  }
  // A foreign pull must target the exact branch its repository declares as
  // the delivered base; a mismatched base ref is never merged.
  if (!self && pull.baseRef !== scope.baseBranch) {
    return { refusal: "base_mismatch", spent: false };
  }
  // Only this ordinary result can reach the launcher's merge write. The
  // protected private route must still verify a receipt before a handoff.
  if (gate === undefined && !await headIsGreen(surface, self, head, base)) {
    return { refusal: "checks_pending", spent: false };
  }
  if (moved) {
    // The tip the merge lands on must itself be complete and green, so a red
    // development is attributable to the last merge and every merge is gated
    // on the tip it actually lands on (the pass drops its cached tip at each
    // merge call, so a later candidate re-reads this CI).
    let green = input.tipGreen.get(scope.key);
    if (green === undefined) {
      green = await headIsGreen(surface, false, baseTip);
      input.tipGreen.set(scope.key, green);
    }
    if (!green) return { refusal: "base_ci_pending", spent: false };
  }
  // Last, so only a head about to merge pays for these reads: the source
  // issue's author (2026-11-17 admission), then the file listing; a head
  // that changes a CI-executable path also needs its CI rule.
  const admission = await sourceAdmissionRefusal(surface, record);
  if (admission !== null) return { refusal: admission, spent: false };
  const protectedRefusal = await protectedPathRefusal(
    surface,
    record.repository,
    pull.number,
    { head, base, baseBranch: scope.baseBranch },
  );
  if (protectedRefusal !== null) {
    return { refusal: protectedRefusal, spent: false };
  }
  return { refusal: null, spent: parked || moved };
}

/** Maintenance reads only. The runtime owns gate effects and executes the merge intent. */
async function readPrivateGateMerge(
  input: GateAdmission,
  gate: PrivateGateDeliveryPortV1,
  ordinaryPrecheck: () => Promise<string | null>,
): Promise<GateRead> {
  const { context, scope, record, review } = input;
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
    if (verified.kind !== "changed_ci") {
      const refusal = await ordinaryPrecheck();
      if (refusal != null) return { kind: "refused", reason: refusal };
    }
    if (verified.kind === "parked") {
      return { kind: "runtime", reason: "private_gate_attempts_exhausted" };
    }
    const checks = verified.kind === "changed_ci"
      ? undefined
      : await scope.surface?.privateGateChecks?.(subject.head);
    const target = checks == null
      ? null
      : privateGateTargetCheckState(record.repository, checks);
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
    if (verified.kind === "failed") {
      return { kind: "runtime", reason: "private_gate_failed" };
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
    try {
      await gate.publishVerdictComment?.(verified.receipt);
    } catch {
      // Keep the exact merge authorization independent of the comment.
    }
    return { kind: "authorized", reference };
  } catch {
    return { kind: "refused", reason: "private_gate_unavailable" };
  }
}

export async function readLauncherMergeAuthorization(
  input: Parameters<typeof preMergeGate>[0],
  eligible: (record: HostedAutonomyRecordV1) => boolean,
): Promise<
  GateRead | { kind: "ordinary"; refusal: string | null; spent: boolean }
> {
  const { context, scope, record } = input;
  // Pin the binding through admission and verification. Losing the binding
  // cannot switch a private handoff into an ordinary launcher merge.
  const gate = scope.surface?.privateGate;
  if (gate === undefined) {
    return { kind: "ordinary", ...await preMergeGate(input, gate) };
  }
  const result = await readPrivateGateMerge(
    input,
    gate,
    async () => (await preMergeGate(input, gate)).refusal,
  );
  // The protected runtime re-observes native review and provider requirements.
  // A proposed new intent must not change its election while a peer could qualify.
  if (
    result.kind === "authorized" && record.intent === null &&
    record.target.base !== null &&
    privateGateQueuePeers(context.snapshot, record, record.target.base).some(
      eligible,
    )
  ) return { kind: "runtime", reason: "private_gate_runtime_election" };
  return result;
}
