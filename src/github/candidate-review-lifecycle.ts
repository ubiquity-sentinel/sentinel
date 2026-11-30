import { canonicalStringify } from "../contracts/canonical.ts";
import {
  issueCandidateAttemptKey,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewCheckoutV1,
  type IssueCandidateReviewPortV1,
} from "../contracts/issue-candidate-review.ts";
import {
  type Clock,
  portError,
  portOk,
  type PortResultV1,
  type ReviewDrainOperationV1,
  type ReviewDrainReportV1,
  type ReviewDrainRequestV1,
} from "../contracts/ports.ts";
import {
  CLOSE_BOUND_MS,
  type PreparedStructuredReviewV1,
  type StructuredReviewCloseV1,
} from "./codex-reviewer.ts";
import type { CodexReviewPrepareCapabilityV1 } from "./review-transport-contracts.ts";
import { waitUntil } from "./review-transport-policy.ts";
import { PREPARE_UNSETTLED_DETAIL } from "./reviewer-policy.ts";

type ReviewInput = Parameters<IssueCandidateReviewPortV1["run"]>[0];
type Ready = PortResultV1<IssueCandidateReadyV1>;
type Submission = PortResultV1<"submitted" | "pending">;
type CheckoutLease = () => (() => void) | null;

const STOPPED = "candidate review admission is closed";
const UNSETTLED = "candidate review owner did not settle";
const CLOSE_UNPROVED = "candidate review process close is unproved";
const READY_UNPROVED = "candidate review ready save is unproved";

/** Owns the checkout and native process from preparation through close. */
export class CandidateReviewOperation {
  readonly submission = Promise.withResolvers<Submission>();
  completion: Promise<void> | null = null;
  finished = false;
  attempted = false;
  processSettled = true;
  resultCompleted = false;
  phase: ReviewDrainOperationV1["phase"] = "none";
  fault: string | null = null;
  private prepared: PreparedStructuredReviewV1 | undefined;
  private closing: Promise<StructuredReviewCloseV1> | undefined;
  private release: (() => void) | null;

  constructor(
    readonly requestId: string,
    readonly intent: string,
    release: () => void,
    readonly admitsStart: () => boolean,
  ) {
    this.release = release;
  }

  private releaseCheckout(): void {
    const released = this.release;
    this.release = null;
    try {
      released?.();
    } catch {
      this.fault = "candidate review checkout release is unproved";
    }
  }

  wrap(
    reviewer: CodexReviewPrepareCapabilityV1,
  ): CodexReviewPrepareCapabilityV1 {
    return {
      prepare: async (input) => {
        if (!this.admitsStart()) return portError("unavailable", STOPPED);
        this.processSettled = false;
        const prepared = await reviewer.prepare(input);
        if (!prepared.ok) {
          this.processSettled =
            prepared.error.detail !== PREPARE_UNSETTLED_DETAIL;
          return prepared;
        }
        const owned = prepared.value;
        this.prepared = owned;
        return portOk({
          execution: owned.execution,
          threadId: owned.threadId,
          invocationId: owned.invocationId,
          requestId: owned.requestId,
          ownerRunId: owned.ownerRunId,
          latestStartAt: owned.latestStartAt,
          settleBy: owned.settleBy,
          startAttempted: () => owned.startAttempted(),
          start: () => {
            if (!this.admitsStart() || this.closing !== undefined) {
              return Promise.resolve(portError("unavailable", STOPPED));
            }
            this.attempted = true;
            const started = owned.start();
            this.submission.resolve(portOk("submitted"));
            return started;
          },
          close: () => this.close(),
        });
      },
    };
  }

  hasHandle(): boolean {
    return this.prepared !== undefined && !this.processSettled;
  }

  close(): Promise<StructuredReviewCloseV1> {
    this.closing ??= Promise.resolve().then(async () => {
      try {
        const closed = await this.prepared!.close();
        this.processSettled = closed.settled && !closed.timedOut;
        if (this.processSettled) this.releaseCheckout();
        return closed;
      } catch {
        return { settled: false, timedOut: false, failure: CLOSE_UNPROVED };
      }
    });
    return this.closing;
  }

  finish(result: Ready): void {
    if (result.ok) this.phase = "ready";
    this.finished = true;
    if (this.processSettled) this.releaseCheckout();
    this.submission.resolve(result.ok ? portOk("pending") : result);
  }

  report(): ReviewDrainOperationV1 {
    const durable = this.phase === "ready";
    const fault = this.fault ?? (!this.finished ? UNSETTLED : null) ??
      (!this.processSettled ? CLOSE_UNPROVED : null) ??
      (this.resultCompleted && !durable ? READY_UNPROVED : null);
    return {
      operationKey: this.requestId,
      outcome: fault !== null ? "faulted" : durable ? "recoverable" : "settled",
      processSettled: this.processSettled,
      durable,
      phase: this.phase,
      fault,
    };
  }
}

/** Owner-scoped lifecycle for the hosted issue candidate route. */
export class CandidateReviewLifecycle {
  private readonly operations = new Map<string, CandidateReviewOperation>();
  private readonly completionListeners = new Set<(requestId: string) => void>();
  private draining = false;

  constructor(
    private readonly clock: Clock,
    private readonly work: (
      input: ReviewInput,
      op: CandidateReviewOperation,
    ) => Promise<Ready>,
    private readonly acquireReviewCheckout?: CheckoutLease,
  ) {}

  acquireCheckout(): PortResultV1<IssueCandidateReviewCheckoutV1> {
    const acquired = this.takeCheckout();
    if (!acquired.ok) return acquired;
    let held: (() => void) | null = acquired.value;
    return portOk({
      submit: async (input) => {
        const release = held;
        held = null;
        if (release === null) {
          return portError(
            "invalid",
            "candidate review checkout lease expired",
          );
        }
        const launched = await this.launch(input, release);
        if (!launched.ok) return launched;
        const { op, result } = launched.value;
        return result === null
          ? portOk("pending")
          : await op.submission.promise;
      },
      [Symbol.dispose]() {
        const unused = held;
        held = null;
        unused?.();
      },
    });
  }

  private takeCheckout(): PortResultV1<() => void> {
    if (this.draining) return portError("unavailable", STOPPED);
    if (this.acquireReviewCheckout === undefined) {
      return portError(
        "unavailable",
        "candidate review checkout authority unavailable",
      );
    }
    try {
      const release = this.acquireReviewCheckout();
      return release === null
        ? portError("unavailable", "review checkout is in use")
        : portOk(release);
    } catch {
      return portError("unavailable", "candidate review checkout unavailable");
    }
  }

  async run(input: ReviewInput): Promise<Ready> {
    const acquired = this.takeCheckout();
    if (!acquired.ok) return acquired;
    const launched = await this.launch(input, acquired.value);
    if (!launched.ok) return launched;
    const { result } = launched.value;
    return result === null
      ? portError("unavailable", "candidate review is already owned")
      : await result;
  }

  private async launch(input: ReviewInput, lease: () => void): Promise<
    PortResultV1<{
      op: CandidateReviewOperation;
      result: Promise<Ready> | null;
    }>
  > {
    let release: (() => void) | null = lease;
    try {
      const key = await issueCandidateAttemptKey(input.intent);
      if (this.draining) return portError("unavailable", STOPPED);
      const requestId = `issue-review:${key}`;
      if (requestId !== input.intent.requestId) {
        return portError(
          "invalid",
          "candidate review request identity changed",
        );
      }
      const identity = canonicalStringify(input.intent);
      const prior = this.operations.get(key);
      if (prior !== undefined) {
        if (prior.intent !== identity) {
          return portError("conflict", "candidate review intent changed");
        }
        if (
          !prior.finished || !prior.processSettled || prior.attempted ||
          prior.phase === "ready" || prior.phase === "running"
        ) {
          return portOk({ op: prior, result: null });
        }
      }
      const op = new CandidateReviewOperation(
        requestId,
        identity,
        release,
        () => !this.draining,
      );
      this.operations.set(key, op);
      release = null;
      const result = Promise.resolve().then(() => this.work(input, op)).catch(
        () => portError("unavailable", "candidate review evidence unavailable"),
      ).then((result) => {
        op.finish(result);
        if (op.attempted || result.ok) {
          for (const listener of this.completionListeners) {
            try {
              listener(op.requestId);
            } catch { /* Completion notification is advisory. */ }
          }
        }
        return result;
      });
      op.completion = result.then(() => {});
      return portOk({ op, result });
    } catch {
      return portError(
        "unavailable",
        "candidate review submission unavailable",
      );
    } finally {
      release?.();
    }
  }

  active(): boolean {
    return [...this.operations.values()].some((op) =>
      !op.finished || !op.processSettled
    );
  }

  owns(requestId: string): boolean {
    return this.ownerStatus(requestId) === "live";
  }

  ownerStatus(requestId: string): "live" | "ended" | null {
    const op = this.operations.get(requestId.slice("issue-review:".length));
    if (op === undefined || op.requestId !== requestId) return null;
    if (!op.finished || !op.processSettled) return "live";
    // An attempt that only observed somebody else's durable row did not
    // acquire that running claim and cannot prove its owner's process closed.
    return op.phase === "running" || op.phase === "ready" ? "ended" : null;
  }

  recordDurableReady(requestId: string): void {
    const op = this.operations.get(requestId.slice("issue-review:".length));
    if (op?.requestId === requestId) op.phase = "ready";
  }

  nextCompletion(): Promise<void> | null {
    const completions = [...this.operations.values()].flatMap((op) =>
      op.finished || op.completion === null ? [] : [op.completion]
    );
    return completions.length === 0 ? null : Promise.race(completions);
  }

  onCompletion(listener: (requestId: string) => void): () => void {
    this.completionListeners.add(listener);
    for (const op of this.operations.values()) {
      if (op.finished && op.processSettled && op.phase === "ready") {
        try {
          listener(op.requestId);
        } catch { /* Completion notification is advisory. */ }
      }
    }
    return () => this.completionListeners.delete(listener);
  }

  async drain(input: ReviewDrainRequestV1): Promise<ReviewDrainReportV1> {
    this.draining = true;
    const now = () => this.clock.now();
    const deadline = Number.isSafeInteger(input.deadline)
      ? input.deadline
      : now();
    const workDeadline = Math.max(now(), deadline - CLOSE_BOUND_MS);
    const owned = [...this.operations.values()];
    const completion = Promise.all(owned.map((op) => op.completion)).then(
      () => {},
    );
    await waitUntil(completion, workDeadline, now);

    let interrupted = false;
    const closing: Promise<StructuredReviewCloseV1>[] = [];
    for (const op of owned) {
      if (
        now() < deadline && op.hasHandle() && (!op.attempted || input.interrupt)
      ) {
        interrupted ||= op.attempted;
        closing.push(op.close());
      }
    }
    // Reserve close time for every handle before waiting on any one result.
    // A journal write for an older operation must not starve a later close.
    const settled = Promise.all([completion, ...closing]).then(() => {});
    if (await waitUntil(settled, deadline, now) === "timeout") {
      for (const op of owned) {
        if (!op.finished || !op.processSettled) op.fault = UNSETTLED;
      }
    }
    const operations = owned.map((op) => op.report());
    return {
      ok: operations.every((op) => op.outcome !== "faulted"),
      operations,
      faults: operations.flatMap((op) => op.fault === null ? [] : [op.fault]),
      deadline,
      interrupted,
      completedAt: now(),
    };
  }
}
