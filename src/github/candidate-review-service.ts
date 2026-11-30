import type { GitSha, WorkItemId } from "../contracts/brands.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import type { HostedExecutionIntentV1 } from "../contracts/hosted-supervisor.ts";
import {
  issueCandidateAttemptKey,
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewPortV1,
  type IssueCandidateReviewStoreV1,
  type IssueCandidateRunningV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import {
  type Clock,
  portError,
  portOk,
  type PortResultV1,
  type ReviewDrainReportV1,
  type ReviewDrainRequestV1,
  type StateReadView,
} from "../contracts/ports.ts";
import {
  checkReviewTaskStatement,
  reviewTaskStatementDigest,
  type ReviewTaskStatementV1,
} from "../contracts/review-task-acceptance.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import { findReservationV1 } from "../contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { FOLLOW_SCAN_RETRY } from "../host/hosted-runtime-follow-api.ts";
import {
  candidateReviewAttempt,
  isIssueCandidateHeld,
} from "../repair/issue-candidate-markers.ts";
import { completeNonPullReview } from "./base-review-native.ts";
import {
  CandidateReviewLifecycle,
  type CandidateReviewOperation,
} from "./candidate-review-lifecycle.ts";
import type { CandidateReviewOwnerCustodyV1 } from "./candidate-review-owner.ts";
import type { GitHubApiClient } from "./client.ts";
import { reviewResultDigest } from "./review-result-parser.ts";
import type {
  CodexReviewPrepareCapabilityV1,
  GitReviewSnapshotCaptureV1,
} from "./review-transport-contracts.ts";

type CandidateReviewRuntime = Pick<
  IssueCandidateReviewPortV1,
  "run" | "restore"
>;

export interface CandidateReviewServiceOptionsV1 {
  repository: RepositoryIdentityV1;
  baseBranch: string;
  controllerRevision: GitSha;
  ownerRunId: string;
  ownerExecution?: HostedExecutionIntentV1;
  clock: Clock;
  state: StateReadView;
  store: IssueCandidateReviewStoreV1;
  client: Pick<
    GitHubApiClient,
    "readIssue" | "readCommitTree" | "readPullRequest"
  >;
  snapshot: GitReviewSnapshotCaptureV1;
  reviewer: CodexReviewPrepareCapabilityV1;
  restoreCandidate(input: {
    taskId: WorkItemId;
    repository: RepositoryIdentityV1;
    base: GitSha;
    head: GitSha;
  }): Promise<PortResultV1<void>>;
  custody?: CandidateReviewOwnerCustodyV1;
  pauseBeforeRetry?: (milliseconds: number) => Promise<void>;
  acquireReviewCheckout?: () => (() => void) | null;
  readOwnerStatus?(
    running: IssueCandidateRunningV1,
    deadline: number,
  ): Promise<PortResultV1<"live" | "ended">>;
}

/** Native issue review of the exact preserved candidate before it is published. */
export class CandidateReviewService implements CandidateReviewRuntime {
  private readonly pendingReady = new Map<string, IssueCandidateReadyV1>();
  private readonly lifecycle: CandidateReviewLifecycle;

  constructor(private readonly options: CandidateReviewServiceOptionsV1) {
    this.lifecycle = new CandidateReviewLifecycle(
      options.clock,
      (input, operation) => this.runCandidate(input, operation),
      options.acquireReviewCheckout,
    );
  }

  submit(
    input: Parameters<CandidateReviewRuntime["run"]>[0],
  ): Promise<PortResultV1<"submitted" | "pending">> {
    return this.lifecycle.submit(input);
  }

  onCompletion(listener: (requestId: string) => void): () => void {
    return this.lifecycle.onCompletion(listener);
  }

  active(): boolean {
    return this.lifecycle.active();
  }

  owns(requestId: string): boolean {
    return this.lifecycle.owns(requestId);
  }

  async ownerStatus(
    running: IssueCandidateRunningV1,
    deadline: number,
  ): Promise<PortResultV1<"live" | "ended">> {
    const local = this.lifecycle.ownerStatus(running.requestId);
    if (local === "live") return portOk(local);
    if (
      local === "ended" &&
      running.execution.ownerRunId === this.options.ownerRunId
    ) {
      return portOk(local);
    }
    return await this.options.readOwnerStatus?.(running, deadline) ??
      portError("unavailable", "candidate review owner evidence unavailable");
  }

  nextCompletion(): Promise<void> | null {
    return this.lifecycle.nextCompletion();
  }

  drain(input: ReviewDrainRequestV1): Promise<ReviewDrainReportV1> {
    return this.lifecycle.drain(input);
  }

  async restore(record: WorkRecordV1): Promise<PortResultV1<void>> {
    const { base, head, candidateState } = record.target;
    if (
      head === null || head === base ||
      candidateState?.preserved?.head !== head ||
      candidateState.preserved.base !== base ||
      canonicalStringify(record.repository) !==
        canonicalStringify(this.options.repository)
    ) return portError("invalid", "candidate review preservation is unbound");
    return await this.options.restoreCandidate({
      taskId: record.id,
      repository: record.repository,
      base,
      head,
    });
  }

  private async admitted(
    record: WorkRecordV1,
    intent: IssueCandidateIntentV1,
    key: string,
  ): Promise<PortResultV1<void>> {
    const state = await this.options.state.readRepair();
    if (!state.ok) return state;
    if (state.value.status !== "found") {
      return portError("unavailable", "candidate review state unavailable");
    }
    const current = state.value.snapshot.work.find((row) =>
      row.id === record.id && canonicalStringify(row.repository) ===
        canonicalStringify(record.repository)
    );
    const reservation = findReservationV1(
      state.value.snapshot,
      intent.reservationId,
    );
    const attempt = current === undefined
      ? null
      : candidateReviewAttempt(current);
    if (
      current === undefined ||
      canonicalStringify(current) !== canonicalStringify(record) ||
      !isIssueCandidateHeld(current) || attempt?.attemptKey !== key ||
      attempt.key !== await issueCandidateKey(intent.binding) ||
      attempt.round !== intent.round || reservation === undefined ||
      reservation.purpose !== "review_request" ||
      reservation.outcome !== "reserved" ||
      reservation.taskId !== record.id ||
      reservation.head !== intent.binding.head ||
      reservation.attempt !== intent.round ||
      canonicalStringify(reservation.repository) !==
        canonicalStringify(record.repository)
    ) return portError("conflict", "candidate review admission changed");
    return portOk(undefined);
  }

  private async currentTask(
    task: ReviewTaskStatementV1,
  ): Promise<PortResultV1<void>> {
    const source = await this.options.client.readIssue(task.issueNumber);
    if (!source.ok) return source;
    const issue = source.value;
    if (
      issue === null || issue.number !== task.issueNumber ||
      issue.state !== "open" ||
      issue.labels.some((label) => label.toLowerCase() === "sentinel:skip") ||
      /^<!-- sentinel:skip -->(?:\r?\n|$)/.test(issue.body) ||
      await reviewTaskStatementDigest({
          issueNumber: issue.number,
          title: issue.title,
          body: issue.body,
        }) !== task.digest
    ) return portError("conflict", "candidate review issue changed");
    return portOk(undefined);
  }

  private async currentPull(record: WorkRecordV1): Promise<PortResultV1<void>> {
    const { pr, branch, head, candidateState } = record.target;
    if (pr === null) return portOk(undefined);
    const read = await this.options.client.readPullRequest(pr);
    if (!read.ok) return read;
    const pull = read.value;
    if (
      pull === null || pull.number !== pr || pull.state !== "open" ||
      pull.mergeSha !== null || pull.headRef !== branch ||
      pull.baseRef !== this.options.baseBranch ||
      (pull.head !== head && pull.head !== candidateState?.publishedHead)
    ) return portError("conflict", "candidate review pull request changed");
    return portOk(undefined);
  }

  async run(
    input: Parameters<CandidateReviewRuntime["run"]>[0],
  ): ReturnType<CandidateReviewRuntime["run"]> {
    if (this.options.acquireReviewCheckout !== undefined) {
      return await this.lifecycle.run(input);
    }
    try {
      return await this.runCandidate(input);
    } catch {
      return portError("unavailable", "candidate review evidence unavailable");
    }
  }

  private async runCandidate(
    { record, intent, task, latestStartAt, settleBy }: Parameters<
      CandidateReviewRuntime["run"]
    >[0],
    operation?: CandidateReviewOperation,
  ): ReturnType<CandidateReviewRuntime["run"]> {
    const { options } = this;
    const { binding, requestId } = intent;
    const key = await issueCandidateAttemptKey(intent);
    const checkedTask = await checkReviewTaskStatement(task);
    const repository = canonicalStringify(options.repository);
    const preserved = record.target.candidateState?.preserved;
    if (
      !checkedTask.ok || requestId !== `issue-review:${key}` ||
      (intent.attempt !== undefined &&
        (intent.attempt.latestStartAt !== latestStartAt ||
          intent.attempt.settleBy !== settleBy)) ||
      binding.taskId !== record.id ||
      canonicalStringify(binding.repository) !== repository ||
      canonicalStringify(record.repository) !== repository ||
      record.source.kind !== "issue" ||
      record.source.id !== String(binding.issueNumber) ||
      record.related.issueNumber !== binding.issueNumber ||
      binding.issueNumber !== task.issueNumber ||
      binding.taskDigest !== task.digest ||
      binding.controllerRevision !== options.controllerRevision ||
      binding.base !== record.target.base ||
      binding.head !== record.target.head ||
      binding.base === binding.head ||
      preserved?.head !== binding.head || preserved.base !== binding.base ||
      !isIssueCandidateHeld(record)
    ) return portError("invalid", "candidate review input binding mismatch");

    const claimed = await options.store.read(options.repository, key, "intent");
    if (!claimed.ok) return claimed;
    if (canonicalStringify(claimed.value) !== canonicalStringify(intent)) {
      return portError("invalid", "candidate review intent is not durable");
    }
    if (operation !== undefined) operation.phase = "intent";
    const prior = await options.store.read(options.repository, key, "ready");
    if (!prior.ok) return prior;
    if (prior.value !== null) return await this.reuse(prior.value, intent);
    const terminal = await options.store.read(options.repository, key, "dead");
    if (!terminal.ok) return terminal;
    if (terminal.value !== null) {
      return portError("conflict", "candidate review attempt has ended");
    }
    const started = await options.store.read(
      options.repository,
      key,
      "running",
    );
    if (!started.ok) return started;
    if (started.value !== null) {
      if (started.value.phase === "running") {
        const recovered = await this.recover({
          running: started.value,
          deadline: settleBy,
        });
        if (!recovered.ok) return recovered;
        if (recovered.value !== null) return portOk(recovered.value);
      }
      return portError(
        "unavailable",
        "candidate review start may already have occurred",
      );
    }
    if (
      !Number.isSafeInteger(latestStartAt) || !Number.isSafeInteger(settleBy) ||
      settleBy <= latestStartAt || options.clock.now() >= latestStartAt
    ) {
      return portError(
        "unavailable",
        "candidate review start deadline reached",
      );
    }
    const admitted = await this.admitted(record, intent, key);
    if (!admitted.ok) return admitted;
    const source = await this.currentTask(checkedTask.statement);
    if (!source.ok) return source;
    if (operation !== undefined && !operation.admitsStart()) {
      return portError("unavailable", "candidate review admission is closed");
    }
    const restored = await this.restore(record);
    if (!restored.ok) return restored;
    const observedTree = await options.client.readCommitTree(binding.head);
    if (!observedTree.ok) return observedTree;
    if (observedTree.value !== binding.tree) {
      return portError("conflict", "candidate review tree changed");
    }
    const captured = await options.snapshot.capture({
      base: binding.base,
      head: binding.head,
    });
    if (!captured.ok) return captured;
    const snapshot = captured.value;
    if (
      snapshot.base !== binding.base || snapshot.head !== binding.head ||
      snapshot.mergeBase !== binding.base || snapshot.files.length === 0
    ) return portError("invalid", "candidate review snapshot binding mismatch");
    await options.custody?.registerCandidateReview({
      intent,
      ownerRunId: options.ownerRunId,
    });
    const completed = await completeNonPullReview({
      label: "candidate review",
      clock: options.clock,
      reviewer: operation?.wrap(options.reviewer) ?? options.reviewer,
      snapshot,
      task: checkedTask.statement,
      requestId,
      invocationId: requestId,
      ownerRunId: options.ownerRunId,
      latestStartAt,
      settleBy,
      beforeStart: async (execution) => {
        if (operation !== undefined && !operation.admitsStart()) {
          return portError(
            "unavailable",
            "candidate review admission is closed",
          );
        }
        const freshSource = await this.currentTask(checkedTask.statement);
        if (!freshSource.ok) return freshSource;
        const freshPull = await this.currentPull(record);
        if (!freshPull.ok) return freshPull;
        const freshAdmission = await this.admitted(record, intent, key);
        if (!freshAdmission.ok) return freshAdmission;
        if (options.clock.now() >= latestStartAt) {
          return portError(
            "unavailable",
            "candidate review start deadline reached",
          );
        }
        const running: IssueCandidateRunningV1 = {
          ...intent,
          phase: "running",
          execution,
          ...(intent.version === "v2" && options.ownerExecution
            ? { ownerExecution: options.ownerExecution }
            : {}),
        };
        const saved = await options.store.append(running);
        if (!saved.ok) return saved;
        if (saved.value !== "applied") {
          return portError(
            "unavailable",
            "candidate review start claim was not granted",
          );
        }
        const read = await options.store.read(
          options.repository,
          key,
          "running",
        );
        if (!read.ok) return read;
        if (canonicalStringify(read.value) !== canonicalStringify(running)) {
          return portError(
            "unavailable",
            "candidate review start claim is not durable",
          );
        }
        if (operation !== undefined) {
          operation.phase = "running";
          if (!operation.admitsStart()) {
            return portError(
              "unavailable",
              "candidate review admission is closed",
            );
          }
        }
        await options.custody?.armCandidateReview({ requestId, execution });
        return portOk(undefined);
      },
    });
    if (!completed.ok) return completed;
    const { result, execution } = completed.value;
    const ready: IssueCandidateReadyV1 = {
      ...intent,
      phase: "ready",
      result,
      execution,
      resultDigest: await reviewResultDigest(result),
      completedAt: options.clock.now(),
    };
    const verified = await this.reuse(ready, intent);
    if (!verified.ok) return verified;
    if (operation !== undefined) operation.resultCompleted = true;
    this.pendingReady.set(key, ready);
    return await this.flushReady(key, ready, settleBy);
  }

  /** Only this owner's already completed native evidence can be flushed here. */
  async recover(input: {
    running: IssueCandidateRunningV1;
    deadline: number;
  }): Promise<PortResultV1<IssueCandidateReadyV1 | null>> {
    const { running, deadline } = input;
    try {
      const key = await issueCandidateAttemptKey(running);
      const ready = this.pendingReady.get(key);
      if (ready === undefined) return portOk(null);
      const { turnId, resultId, actual } = ready.execution;
      const { ownerExecution: _ownerExecution, ...runningIdentity } = running;
      const expected: IssueCandidateReadyV1 = {
        ...runningIdentity,
        phase: "ready",
        execution: { ...running.execution, turnId, resultId, actual },
        result: ready.result,
        resultDigest: ready.resultDigest,
        completedAt: ready.completedAt,
      };
      if (canonicalStringify(ready) !== canonicalStringify(expected)) {
        return portError(
          "conflict",
          "candidate review recovery binding changed",
        );
      }
      return await this.flushReady(key, ready, deadline);
    } catch {
      return portError("unavailable", "candidate review recovery unavailable");
    }
  }

  private async flushReady(
    key: string,
    ready: IssueCandidateReadyV1,
    deadline: number,
  ): Promise<PortResultV1<IssueCandidateReadyV1>> {
    const { options } = this;
    const unavailable = portError(
      "unavailable",
      "candidate review result is not durable",
    );
    if (!Number.isSafeInteger(deadline)) return unavailable;
    const wallDeadline = performance.now() + deadline - options.clock.now();
    const remaining = () =>
      Math.min(
        deadline - options.clock.now(),
        wallDeadline - performance.now(),
      );
    for (let attempt = 1; remaining() > 0; attempt++) {
      const saved = await options.store.append(ready).catch(() => unavailable);
      const read = await options.store.read(options.repository, key, "ready")
        .catch(() => unavailable);
      if (read.ok && read.value !== null) {
        if (canonicalStringify(read.value) !== canonicalStringify(ready)) {
          return portError("conflict", "candidate review result changed");
        }
        // Native close already proved settlement. The exact standing result
        // survives even if the broker acknowledgment is lost.
        if (this.pendingReady.delete(key)) {
          try {
            await options.custody?.settledCandidateReview({
              requestId: ready.requestId,
            });
          } catch { /* The exact result has already been read back. */ }
        }
        this.lifecycle.recordDurableReady(ready.requestId);
        return portOk(ready);
      }
      for (const result of [saved, read]) {
        if (
          !result.ok && result.error.kind !== "unavailable" &&
          result.error.kind !== "conflict"
        ) {
          return result;
        }
      }
      const delay = FOLLOW_SCAN_RETRY.backoffMs(attempt);
      if (delay >= remaining()) break;
      await (options.pauseBeforeRetry ?? pause)(delay);
    }
    return unavailable;
  }

  private async reuse(
    value: unknown,
    intent: IssueCandidateIntentV1,
  ): Promise<PortResultV1<IssueCandidateReadyV1>> {
    const parsed = parseIssueCandidateReviewRowV1(value);
    if (parsed.phase !== "ready") {
      return portError("invalid", "candidate review ready phase mismatch");
    }
    const { result, resultDigest, execution, completedAt, ...common } = parsed;
    if (
      canonicalStringify({ ...common, phase: "intent" }) !==
        canonicalStringify(intent) ||
      completedAt < intent.requestedAt ||
      execution.invocationId !== intent.requestId ||
      execution.actual.terminalOrigin !== "runtime" ||
      execution.actual.observedTerminalStatus !== "completed" ||
      execution.nativeReview?.mode !== "review/start" ||
      result.verdict === "unavailable" ||
      result.taskAcceptance?.issueNumber !== intent.binding.issueNumber ||
      result.taskAcceptance.taskDigest !== intent.binding.taskDigest ||
      await reviewResultDigest(result) !== resultDigest
    ) return portError("invalid", "candidate review result binding mismatch");
    return portOk(parsed);
  }
}

function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
