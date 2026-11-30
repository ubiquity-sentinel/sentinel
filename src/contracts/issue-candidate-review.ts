/** Immutable phases of one native review of a preserved issue candidate. */
import { type GitSha, isWorkItemId, type WorkItemId } from "./brands.ts";
import { canonicalStringifySha256 } from "./canonical.ts";
import type { PortResultV1 } from "./ports.ts";
import type {
  ReviewReceiptV1,
  ReviewTaskStatementV1,
} from "./review-receipt.ts";
import {
  parseRepositoryIdentity,
  type RepositoryIdentityV1,
} from "./shared.ts";
import type { WorkRecordV1 } from "./work-record.ts";
import {
  expectEnum,
  expectExactKeys,
  expectGitSha,
  expectNonEmptyString,
  expectPositiveInt,
  expectRecord,
  expectSha256Hex,
  expectTimestamp,
  expectVersion,
  fail,
  MaxText,
} from "./validation.ts";
import {
  parseExecution,
  parseReadyExecution,
  type ReviewJournalExecutionV1,
  type ReviewJournalReadyExecutionV1,
} from "../github/journal-metadata.ts";
import type { ReviewResultV1 } from "../github/review-result-contracts.ts";
import { parseReviewResultV1 } from "../github/review-result-parser.ts";

export interface IssueCandidateBindingV1 {
  repository: RepositoryIdentityV1;
  taskId: WorkItemId;
  issueNumber: number;
  taskDigest: string;
  base: GitSha;
  head: GitSha;
  tree: GitSha;
  controllerRevision: GitSha;
}

export interface IssueCandidateIntentV1 {
  version: "v1";
  kind: "issue_candidate_review";
  phase: "intent";
  binding: IssueCandidateBindingV1;
  reservationId: string;
  requestId: string;
  round: number;
  requestedAt: number;
}

type CandidateIdentity = Omit<IssueCandidateIntentV1, "phase">;

export interface IssueCandidateRunningV1 extends CandidateIdentity {
  phase: "running";
  execution: ReviewJournalExecutionV1;
}

export interface IssueCandidateReadyV1 extends CandidateIdentity {
  phase: "ready";
  execution: ReviewJournalReadyExecutionV1;
  result: ReviewResultV1;
  resultDigest: string;
  completedAt: number;
}

/** Created only after an authenticated exact-head COMMENT is read back. */
export interface IssueCandidateBoundV1 extends CandidateIdentity {
  phase: "bound";
  readyDigest: string;
  pullRequestNumber: number;
  reviewId: number;
  boundAt: number;
}

export type IssueCandidateReviewRowV1 =
  | IssueCandidateIntentV1
  | IssueCandidateRunningV1
  | IssueCandidateReadyV1
  | IssueCandidateBoundV1;
export type IssueCandidatePhaseV1 = IssueCandidateReviewRowV1["phase"];

/** The address includes the concrete Git tree even where a caller already knows the commit. */
export function issueCandidateKey(
  binding: IssueCandidateBindingV1,
): Promise<string> {
  return canonicalStringifySha256(parseIssueCandidateBindingV1(binding));
}

export function parseIssueCandidateBindingV1(
  input: unknown,
): IssueCandidateBindingV1 {
  const row = expectRecord(input, "$.binding");
  expectExactKeys(row, [
    "repository",
    "taskId",
    "issueNumber",
    "taskDigest",
    "base",
    "head",
    "tree",
    "controllerRevision",
  ], "$.binding");
  const taskId = expectNonEmptyString(
    row.taskId,
    "$.binding.taskId",
    MaxText.recordId,
  );
  if (!isWorkItemId(taskId)) {
    fail("$.binding.taskId", "invalid_pattern", "invalid work item id");
  }
  return {
    repository: parseRepositoryIdentity(row.repository, "$.binding.repository"),
    taskId,
    issueNumber: expectPositiveInt(row.issueNumber, "$.binding.issueNumber"),
    taskDigest: expectSha256Hex(row.taskDigest, "$.binding.taskDigest"),
    base: expectGitSha(row.base, "$.binding.base"),
    head: expectGitSha(row.head, "$.binding.head"),
    tree: expectGitSha(row.tree, "$.binding.tree"),
    controllerRevision: expectGitSha(
      row.controllerRevision,
      "$.binding.controllerRevision",
    ),
  };
}

const PHASE_FIELDS = {
  intent: [],
  running: ["execution"],
  ready: ["execution", "result", "resultDigest", "completedAt"],
  bound: ["readyDigest", "pullRequestNumber", "reviewId", "boundAt"],
} as const;

export function parseIssueCandidateReviewRowV1(
  input: unknown,
): IssueCandidateReviewRowV1 {
  const obj = expectRecord(input, "$");
  const phase = expectEnum(
    obj.phase,
    ["intent", "running", "ready", "bound"],
    "$.phase",
  );
  expectExactKeys(obj, [
    "version",
    "kind",
    "phase",
    "binding",
    "reservationId",
    "requestId",
    "round",
    "requestedAt",
    ...PHASE_FIELDS[phase],
  ], "$");
  const identity: CandidateIdentity = {
    version: expectVersion(obj.version, "$.version"),
    kind: expectEnum(obj.kind, ["issue_candidate_review"], "$.kind"),
    binding: parseIssueCandidateBindingV1(obj.binding),
    reservationId: expectSha256Hex(obj.reservationId, "$.reservationId"),
    requestId: expectNonEmptyString(
      obj.requestId,
      "$.requestId",
      MaxText.recordId,
    ),
    round: expectPositiveInt(obj.round, "$.round"),
    requestedAt: expectTimestamp(obj.requestedAt, "$.requestedAt"),
  };
  if (!/^issue-review:[0-9a-f]{64}$/.test(identity.requestId)) {
    fail(
      "$.requestId",
      "invalid_pattern",
      "expected a candidate review request identity",
    );
  }
  if (phase === "intent") return { ...identity, phase };
  if (phase === "bound") {
    const boundAt = expectTimestamp(obj.boundAt, "$.boundAt");
    if (boundAt < identity.requestedAt) {
      fail("$.boundAt", "invalid_lifecycle", "binding predates its request");
    }
    return {
      ...identity,
      phase,
      boundAt,
      pullRequestNumber: expectPositiveInt(
        obj.pullRequestNumber,
        "$.pullRequestNumber",
      ),
      reviewId: expectPositiveInt(obj.reviewId, "$.reviewId"),
      readyDigest: expectSha256Hex(obj.readyDigest, "$.readyDigest"),
    };
  }
  if (phase === "running") {
    const execution = parseExecution(obj.execution, "$.execution");
    requireNativeExecution(execution, identity);
    return { ...identity, phase, execution };
  }
  const execution = parseReadyExecution(obj.execution, "$.execution");
  requireNativeExecution(execution, identity);
  const actual = execution.actual;
  if (
    actual.terminalOrigin !== "runtime" ||
    actual.observedTerminalStatus !== "completed" ||
    actual.evidenceKind !== "native-review" ||
    !actual.nativeReview?.enteredItemId ||
    actual.nativeReview.exitedItemId !== execution.resultId
  ) {
    fail(
      "$.execution",
      "invalid_lifecycle",
      "completed native review lifecycle is missing",
    );
  }
  const result = parseReviewResultV1(obj.result);
  const acceptance = result.taskAcceptance;
  if (
    result.verdict === "unavailable" || (acceptance != null &&
      (acceptance.taskDigest !== identity.binding.taskDigest ||
        acceptance.issueNumber !== identity.binding.issueNumber))
  ) {
    fail(
      "$.result",
      "invalid_lifecycle",
      "result is unavailable or identifies a different task",
    );
  }
  const completedAt = expectTimestamp(obj.completedAt, "$.completedAt");
  if (completedAt < identity.requestedAt) {
    fail(
      "$.completedAt",
      "invalid_lifecycle",
      "completion predates its request",
    );
  }
  return {
    ...identity,
    phase,
    execution,
    result,
    completedAt,
    resultDigest: expectSha256Hex(obj.resultDigest, "$.resultDigest"),
  };
}

function requireNativeExecution(
  execution: ReviewJournalExecutionV1,
  identity: CandidateIdentity,
) {
  if (
    execution.invocationId !== identity.requestId ||
    execution.nativeReview?.mode !== "review/start"
  ) {
    fail(
      "$.execution",
      "invalid_lifecycle",
      "candidate execution does not bind its native request",
    );
  }
}

export interface IssueCandidateReviewStoreV1 {
  read(
    repository: RepositoryIdentityV1,
    key: string,
    phase: IssueCandidatePhaseV1,
  ): Promise<PortResultV1<IssueCandidateReviewRowV1 | null>>;
  append(
    row: IssueCandidateReviewRowV1,
  ): Promise<PortResultV1<"applied" | "duplicate" | "conflict" | "ambiguous">>;
}

export interface IssueCandidateReviewPortV1 {
  /** Hosted starts return through the verified owner's existing completion and drain lifecycle. */
  submit?(
    input: Parameters<IssueCandidateReviewPortV1["run"]>[0],
  ): Promise<PortResultV1<"submitted" | "pending">>;
  nextCompletion?(): Promise<void> | null;
  owns?(requestId: string): boolean;
  /** Persist a terminal result retained by the original owner; never starts a review. */
  recover?(
    input: { running: IssueCandidateRunningV1; deadline: number },
  ): Promise<PortResultV1<IssueCandidateReadyV1 | null>>;
  run(input: {
    record: WorkRecordV1;
    intent: IssueCandidateIntentV1;
    task: ReviewTaskStatementV1;
    latestStartAt: number;
    settleBy: number;
  }): Promise<PortResultV1<IssueCandidateReadyV1>>;
  publish(
    input: {
      record: WorkRecordV1;
      ready: IssueCandidateReadyV1;
      task: ReviewTaskStatementV1;
      operationKey: string;
      deadline?: number;
    },
  ): Promise<PortResultV1<{ reviewId: number; receipt: ReviewReceiptV1 }>>;
  restore(record: WorkRecordV1): Promise<PortResultV1<void>>;
}
