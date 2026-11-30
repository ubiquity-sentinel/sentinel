import { canonicalStringify } from "../contracts/canonical.ts";
import {
  type IssueCandidateBindingV1,
  issueCandidateKey,
  type IssueCandidatePhaseV1,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewPortV1,
  type IssueCandidateReviewRowV1,
  type IssueCandidateReviewStoreV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import type { ReviewTaskStatementV1 } from "../contracts/review-task-acceptance.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { reviewResultDigest } from "../github/review-result-parser.ts";
import { candidatePreservationRef } from "./keys.ts";
import { checkGithubCooldown } from "./loop-bounds.ts";
import { readReviewTaskStatement } from "./loop-task-context.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
  StepResultV1,
} from "./loop-types.ts";
import { decideReviewDisposition } from "./review-disposition.ts";

export interface CandidateReviewInput {
  binding: IssueCandidateBindingV1;
  key: string;
  task: ReviewTaskStatementV1;
  store: IssueCandidateReviewStoreV1;
  port: IssueCandidateReviewPortV1;
}

export function candidateReviewDeferred(detail: string): StepResultV1 {
  return { kind: "deferred", detail };
}

export async function readCandidateReviewInput(
  deps: RepairCycleDepsV1,
  context: LoopContextV1,
  record: WorkRecordV1,
): Promise<CandidateReviewInput | StepResultV1> {
  const store = deps.state.issueCandidateReviews;
  const port = deps.github.issueCandidateReview;
  const readTree = deps.github.readCommitTree?.bind(deps.github);
  if (!store || !port || !readTree) {
    return {
      kind: "state_error",
      detail: "candidate review capability unavailable",
    };
  }
  const { head, base, candidateState } = record.target;
  const preserved = candidateState?.preserved;
  const issueNumber = record.related.issueNumber;
  if (
    record.source.kind !== "issue" || head === null || head === base ||
    issueNumber === null || !preserved || preserved.head !== head ||
    preserved.base !== base ||
    preserved.ref !== await candidatePreservationRef(
        record.repository,
        record.id,
        preserved.operationKey,
      )
  ) {
    return candidateReviewDeferred(
      "candidate review preservation identity unavailable",
    );
  }
  const cooling = await checkGithubCooldown(
    deps,
    record.repository,
    context.bounds,
  );
  if (cooling.kind !== "ok") return cooling;
  const task = await readReviewTaskStatement(deps, record);
  if (
    task === null || typeof task === "string" ||
    task.issueNumber !== issueNumber
  ) {
    return candidateReviewDeferred(
      "candidate review task statement unavailable",
    );
  }
  const ref = await deps.github.readRef(preserved.ref);
  if (!ref.ok || ref.value?.sha !== head) {
    return candidateReviewDeferred(
      "candidate review preservation ref unavailable",
    );
  }
  const tree = await readTree(head);
  if (!tree.ok || tree.value === null) {
    return candidateReviewDeferred("candidate review tree unavailable");
  }
  // The reservation's base is the review base. The ordinary base refresh runs
  // only after the accepted candidate has a real pull request.
  const binding: IssueCandidateBindingV1 = {
    repository: record.repository,
    taskId: record.id,
    issueNumber,
    taskDigest: task.digest,
    base,
    head,
    tree: tree.value,
    controllerRevision: deps.controllerSha,
  };
  return { binding, task, key: await issueCandidateKey(binding), store, port };
}

export async function readCandidateReviewPhase<P extends IssueCandidatePhaseV1>(
  input: CandidateReviewInput,
  phase: P,
): Promise<
  Extract<IssueCandidateReviewRowV1, { phase: P }> | null | StepResultV1
> {
  const read = await input.store.read(
    input.binding.repository,
    input.key,
    phase,
  );
  if (!read.ok) {
    return candidateReviewDeferred("candidate review journal unavailable");
  }
  if (read.value === null) return null;
  let row: IssueCandidateReviewRowV1;
  try {
    row = parseIssueCandidateReviewRowV1(read.value);
  } catch {
    return {
      kind: "state_error",
      detail: "candidate review journal is invalid",
    };
  }
  if (
    row.phase !== phase || row.requestId !== `issue-review:${input.key}` ||
    canonicalStringify(row.binding) !== canonicalStringify(input.binding)
  ) {
    return {
      kind: "state_error",
      detail: "candidate review journal identity mismatch",
    };
  }
  return row as Extract<IssueCandidateReviewRowV1, { phase: P }>;
}

export async function nativeCandidateCompletion(
  ready: IssueCandidateReadyV1,
): Promise<boolean> {
  const execution = ready.execution;
  const actual = execution.actual;
  const native = actual.nativeReview;
  return execution.invocationId === ready.requestId &&
    execution.nativeReview?.mode === "review/start" &&
    actual.evidenceKind === "native-review" &&
    actual.terminalOrigin === "runtime" &&
    actual.observedTerminalStatus === "completed" &&
    actual.threadId === execution.threadId &&
    actual.turnId === execution.turnId &&
    native !== undefined &&
    native.reviewThreadId === execution.threadId &&
    native.targetDigest === execution.nativeReview.targetDigest &&
    native.enteredItemId !== null && native.exitedItemId !== null &&
    ready.resultDigest === await reviewResultDigest(ready.result);
}

export function candidateReviewDisposition(
  ready: IssueCandidateReadyV1,
  task: Pick<ReviewTaskStatementV1, "issueNumber" | "digest">,
) {
  return decideReviewDisposition({
    outcome: ready.result.verdict === "unavailable"
      ? "unavailable"
      : "completed",
    findingsUncounted: 0,
    unresolvedSeverities: ready.result.findings.map((finding) =>
      `P${finding.priority}` as const
    ),
  }, {
    issueNumber: ready.binding.issueNumber,
    task,
    acceptance: ready.result.taskAcceptance,
  });
}
