/** In-memory base-task review contract and references to existing native payloads. */
import type { GitSha } from "../contracts/brands.ts";
import type { PortResultV1 } from "../contracts/ports.ts";
import type { ReviewTaskStatementV1 } from "../contracts/review-receipt.ts";
import { expectRestrictedRef } from "../contracts/shared.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import type { ReviewResultV1 } from "./review-result-contracts.ts";

export interface BaseReviewBindingV1 {
  issueNumber: number;
  base: GitSha;
  taskDigest: string;
  admission: string;
}

export interface BaseReviewEvidenceV1 extends BaseReviewBindingV1 {
  resultComment: number;
  resultDigest: string;
  executionComment: number;
  executionDigest: string;
}

/**
 * `inspect`'s refusal when the exact base's CI is not green (failed, pending
 * or without evidence): no base review can start on that base.
 */
export const BASE_REVIEW_CI_NOT_GREEN = "base review CI is not green";

/**
 * `inspect`'s refusal instead of `BASE_REVIEW_CI_NOT_GREEN` when the issue it
 * read is a base-repair issue (`isBaseRepairIssue`) and the exact base has a
 * completed failing merge-gate check (`baseCheckState` red), decided from the
 * reads `inspect` already made. A pending base or one without checks keeps
 * `BASE_REVIEW_CI_NOT_GREEN`.
 */
export const BASE_REVIEW_BASE_REPAIR_RED =
  "base review CI is red on a base-repair issue's base";

/** No durable wrapper: each referenced payload uses an existing R80 parser. */
export interface BaseTaskReviewPortV1 {
  inspect(input: {
    record: WorkRecordV1;
    deadline: number;
    base?: GitSha;
  }): Promise<PortResultV1<ReviewTaskStatementV1>>;
  run(input: {
    record: WorkRecordV1;
    task: ReviewTaskStatementV1;
    admission: string;
    latestStartAt: number;
    settleBy: number;
  }): Promise<PortResultV1<{ ref: string; result: ReviewResultV1 }>>;
  close(input: {
    record: WorkRecordV1;
    ref: string;
    deadline: number;
  }): Promise<PortResultV1<"closed" | "already_closed">>;
}

export function baseReviewRequestId(admission: string): string {
  return `base-review-${admission}`;
}

export function baseReviewEvidenceRef(value: BaseReviewEvidenceV1): string {
  return expectRestrictedRef(
    `artifact:base-review/${value.issueNumber}/${value.base}/${value.taskDigest}/${value.admission}/${value.resultComment}/${value.resultDigest}/${value.executionComment}/${value.executionDigest}`,
    "$.ref",
  );
}

export function parseBaseReviewEvidenceRef(
  ref: string,
): BaseReviewEvidenceV1 | null {
  const match =
    /^artifact:base-review\/([1-9][0-9]*)\/([0-9a-f]{40})\/([0-9a-f]{64})\/([0-9a-f]{64})\/([1-9][0-9]*)\/([0-9a-f]{64})\/([1-9][0-9]*)\/([0-9a-f]{64})$/
      .exec(ref);
  if (!match) return null;
  const issueNumber = Number(match[1]);
  const resultComment = Number(match[5]);
  const executionComment = Number(match[7]);
  if (
    ![issueNumber, resultComment, executionComment].every(Number.isSafeInteger)
  ) return null;
  return {
    issueNumber,
    base: match[2] as GitSha,
    taskDigest: match[3],
    admission: match[4],
    resultComment,
    resultDigest: match[6],
    executionComment,
    executionDigest: match[8],
  };
}

export function baseResultSatisfied(
  result: ReviewResultV1,
  binding: Pick<BaseReviewBindingV1, "issueNumber" | "taskDigest">,
): boolean {
  const task = result.taskAcceptance;
  return result.verdict !== "unavailable" &&
    !result.findings.some((finding) => finding.priority <= 1) &&
    task?.verdict === "already_satisfied_at_base" &&
    task.issueNumber === binding.issueNumber &&
    task.taskDigest === binding.taskDigest &&
    task.evidence.length > 0;
}

/**
 * A completed review that answered that work is still needed at its exact
 * base (`not_fulfilled` or `uncertain` for the bound task). The runtime
 * returns such a record to implementation (`loop-base-satisfaction.ts`); the
 * launcher's one-time historical re-arm recovers the same verdict from the
 * digest-bound result comment (`ops/hosted-autonomy-base-review-verdicts.ts`).
 */
export function baseResultWorkNeeded(
  result: ReviewResultV1,
  binding: Pick<BaseReviewBindingV1, "issueNumber" | "taskDigest">,
): boolean {
  const task = result.taskAcceptance ?? null;
  return result.verdict !== "unavailable" && task !== null &&
    task.issueNumber === binding.issueNumber &&
    task.taskDigest === binding.taskDigest &&
    (task.verdict === "not_fulfilled" || task.verdict === "uncertain");
}
