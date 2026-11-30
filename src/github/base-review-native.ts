import { canonicalStringify } from "../contracts/canonical.ts";
import {
  type Clock,
  portError,
  portOk,
  type PortResultV1,
} from "../contracts/ports.ts";
import type { ReviewTaskStatementV1 } from "../contracts/review-task-acceptance.ts";
import { finalizeReviewCompletion } from "./codex-reviewer.ts";
import {
  parseExecution,
  parseReadyExecution,
  type ReviewJournalExecutionV1,
  type ReviewJournalReadyExecutionV1,
} from "./journal-metadata.ts";
import type { ReviewResultV1 } from "./review-result-contracts.ts";
import { parseReviewResultV1 } from "./review-result-parser.ts";
import type { CodexReviewPrepareCapabilityV1 } from "./review-transport-contracts.ts";
import type { ReviewSnapshotV1 } from "./snapshot-manifest.ts";

/** The issue lanes share native preparation, start, settlement and result proof. */
export async function completeNonPullReview(input: {
  label: "base review" | "candidate review";
  clock: Clock;
  reviewer: CodexReviewPrepareCapabilityV1;
  snapshot: ReviewSnapshotV1;
  task: ReviewTaskStatementV1;
  requestId: string;
  invocationId: string;
  ownerRunId: string;
  latestStartAt: number;
  settleBy: number;
  beforeStart(execution: ReviewJournalExecutionV1): Promise<PortResultV1<void>>;
  onSettled?(): Promise<void>;
}): Promise<
  PortResultV1<{
    result: ReviewResultV1;
    execution: ReviewJournalReadyExecutionV1;
  }>
> {
  const {
    label,
    clock,
    requestId,
    invocationId,
    ownerRunId,
    latestStartAt,
    settleBy,
  } = input;
  try {
    const prepared = await input.reviewer.prepare({
      snapshot: input.snapshot,
      task: input.task,
      requestId,
      invocationId,
      ownerRunId,
      latestStartAt,
      settleBy,
    });
    if (!prepared.ok) return prepared;
    let started, closed, execution;
    try {
      execution = parseExecution(prepared.value.execution, "$.execution");
      if (
        execution.invocationId !== invocationId ||
        execution.ownerRunId !== ownerRunId ||
        execution.nativeReview?.mode !== "review/start"
      ) return portError("unavailable", `${label} prepared identity mismatch`);
      const authorized = await input.beforeStart(execution);
      if (!authorized.ok) return authorized;
      if (clock.now() >= latestStartAt) {
        return portError("unavailable", `${label} start deadline reached`);
      }
      started = await prepared.value.start();
    } finally {
      closed = await prepared.value.close();
    }
    if (!closed.settled || closed.failure !== null || closed.timedOut) {
      return portError("unavailable", `${label} native session did not settle`);
    }
    await input.onSettled?.();
    const completed = finalizeReviewCompletion(started, closed);
    if (!completed.ok) return completed;
    const outcome = completed.value;
    if (
      outcome.status === "unavailable" || outcome.result === null ||
      outcome.execution === null || outcome.actual === null
    ) return portError("unavailable", `${label} native result unavailable`);
    const result = parseReviewResultV1(outcome.result);
    const ready = parseReadyExecution(outcome.execution, "$.execution");
    const { turnId, resultId, actual, ...preparedIdentity } = ready;
    if (
      canonicalStringify(preparedIdentity) !== canonicalStringify(execution) ||
      turnId !== actual.turnId || resultId !== outcome.resultId ||
      actual.terminalOrigin !== "runtime" ||
      actual.observedTerminalStatus !== "completed" ||
      canonicalStringify(actual) !== canonicalStringify(outcome.actual)
    ) return portError("unavailable", `${label} native binding unavailable`);
    if (clock.now() >= settleBy) {
      return portError("unavailable", `${label} settlement deadline reached`);
    }
    return portOk({ result, execution: ready });
  } catch {
    return portError("unavailable", `${label} native evidence unavailable`);
  }
}
