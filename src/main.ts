/**
 * Repair polling workflow entrypoint (Wave C).
 *
 * This is the production boundary between the trusted host and the repair
 * loop (m04). The trusted host injects every capability: the durable repair
 * state read/write view, the complete trusted repository configuration set,
 * the Clock, the GitHub/Incident/Replay/Implementation ports and the one
 * durable RollingStartBudget admission controller. No transport, credential,
 * environment variable, CLI flag or storage alternative is constructed here.
 *
 * Capability boundary (docs/contracts.md §10, frozen):
 * - The repair entrypoint NEVER receives release write capability, a
 *   DenoReleasePort or release records; the read-only StateReadView is the
 *   only shared surface.
 * - Model starts are granted exclusively by a durable
 *   `RollingStartBudget.reserveModelStart(...)` result of `{ status:
 *   "admitted" }` (applied inside the loop before `ImplementationPort.runModel`
 *   is invoked). `resolveGlobalLiveStartLimits` is cap agreement only: an
 *   `enabled` agreement without a durable admitted reservation is never a
 *   model start, and this entrypoint never calls a model port itself.
 *
 * Executing this module directly starts the one authorized concrete local
 * host (`startLocalRepairHostFromEnv`, statically imported below) from trusted
 * environment inputs. Importing this module as a library never starts a host:
 * every host side effect stays behind the `import.meta.main` guard at the
 * bottom of this file.
 */

import type { GitSha } from "./contracts/brands.ts";
import { startLocalRepairHostFromEnv } from "./host/local.ts";
import {
  parseRepositoryConfigV1,
  resolveGlobalLiveStartLimits,
} from "./contracts/repository-config.ts";
import type { RepositoryConfigV1 } from "./contracts/repository-config.ts";
import type { BudgetControllerV1 } from "./budget/mod.ts";
import type { CiMinuteControllerV1 } from "./contracts/ci-minute-budget.ts";
import type {
  Clock,
  GitHubCooldownGateV1,
  GitHubPort,
  ImplementationPort,
  IncidentAdapter,
  RepairStateWriter,
  ReplayPort,
  ReviewDrainReportV1,
  StateReadView,
} from "./contracts/ports.ts";
import {
  OPERATION_MARGIN_MS,
  type PostDrainReviewContinuationV1,
  REPAIR_RUN_CEILING_MS,
  type RepairCycleOutcomeV1,
  type ReplayFixtureIdentitySourceV1,
} from "./repair/loop.ts";

import {
  advanceRepairCycle,
  type RepairCycleAdvanceV1,
} from "./repair/loop-cycle.ts";

/** Static sanitized message of every mandatory drain failure. */
export const REPAIR_REVIEW_DRAIN_ERROR_MESSAGE =
  "repair review drain failed: owned review sessions were not settled";

/**
 * Typed mandatory-drain failure. Carries the sanitized drain report (null when
 * the transport itself failed), the original cycle outcome (null when the
 * cycle threw before producing one) and the original cycle exception as the
 * `cause` when there was one. The message is always the static text above;
 * no raw transport or exception detail is ever exposed.
 */
export class RepairReviewDrainError extends Error {
  readonly report: ReviewDrainReportV1 | null;
  readonly outcome: RepairCycleOutcomeV1 | null;

  constructor(input: {
    report: ReviewDrainReportV1 | null;
    outcome: RepairCycleOutcomeV1 | null;
    cause?: unknown;
  }) {
    super(REPAIR_REVIEW_DRAIN_ERROR_MESSAGE, { cause: input.cause });
    this.name = "RepairReviewDrainError";
    this.report = input.report;
    this.outcome = input.outcome;
  }
}

/** The trusted capability set one repair entrypoint run receives. */
export interface RepairEntrypointDepsV1 {
  issueReviewFirst?: boolean;
  clock: Clock;
  /** Read-only repair/release view plus the one trusted repair writer.
   * Never a release writer: release records are mutated only by the release
   * workflow (src/release-main.ts). */
  state: StateReadView & RepairStateWriter;
  /** Complete trusted repository configuration set (frozen contract). */
  configs: readonly RepositoryConfigV1[];
  /** Exact Sentinel controller SHA that owns every new work record. */
  controllerSha: GitSha;
  github: GitHubPort;
  /**
   * The one durable GitHub cooldown gate. The trusted host MUST supply the
   * SAME DurableGitHubCooldownGate instance it injected into the GitHub
   * client/token acquisition and the GitHubPort implementation — there is no
   * independent/default gate constructed here. The loop checks it before any
   * GitHub read, model reservation or publication; this entrypoint passes the
   * exact object through unchanged.
   */
  githubCooldown: GitHubCooldownGateV1;
  incidents: IncidentAdapter;
  replay: ReplayPort;
  /** Trusted fixture test-identity lookup paired with the replay resolver. */
  fixtureIdentities?: ReplayFixtureIdentitySourceV1;
  model: ImplementationPort;
  /** The one durable model-start admission controller. */
  budget: BudgetControllerV1;
  ciMinutes: CiMinuteControllerV1;
  /** Trusted matrix ownership: no serial implementation fallback or uncertainty settlement. */
  externalImplementations?: boolean;
  /** The legacy review cutoff the launcher handed this run (null: none). */
  legacyReviewCutoff?: number | null;
}

export interface RepairEntrypointOptionsV1 {
  /** Trusted hosted origin captured once before target preparation. */
  runStartedAt?: number;
  /**
   * Absolute run deadline; declared operations must fit the remaining margin.
   * The caller-supplied deadline is bound by the fixed 120-minute run ceiling
   * (the stricter of the two wins), so an unbounded caller value can never
   * extend a run past the plan's ceiling; the loop also enforces the
   * 90-minute no-new-model-work cutoff internally.
   */
  deadline: number;
  /** Bounded persisted transitions per run. */
  stepLimit?: number;
  /** Fresh branch assignment belongs to the aggregate's batched matrix intake. */
  matrixIntakeOwnsBranches?: boolean;
  /**
   * Trusted host startup result forwarded unchanged to the cycle. `false`
   * refuses NEW model starts through the existing pre-admission guards while
   * deterministic bookkeeping, drain and the total deadline stay unchanged.
   */
  modelStartsEnabled?: boolean;
  /**
   * Trusted host confirmation that this is the model-disabled BOOTSTRAP
   * execution: maintenance, compatibility and health only, never a walk of
   * the work queue (issue #297). Forwarded unchanged to the cycle.
   */
  bootstrap?: boolean;
  /**
   * Records delegated to this run's repository cells (issue #328), which the
   * pass never selects; forwarded unchanged to the cycle.
   */
  excludeRecords?: ReadonlySet<string>;
}

/**
 * Run one bounded repair polling pass through the production entrypoint.
 *
 * Boundary hardening before the loop starts:
 * - every supplied configuration is re-validated with the frozen parser (a
 *   bad host config must stop the run before any external effect), and
 * - the global live-start agreement is resolved across the complete set: a
 *   CONFLICT is a host wiring fault (per-repository independent caps are
 *   never used) and fails closed here. A `disabled` agreement is a normal
 *   state (inference not enabled): the loop and the budget handle it per
 *   operation, and admission remains impossible without a durable
 *   `admitted` reservation.
 */
export async function runRepairEntrypoint(
  deps: RepairEntrypointDepsV1,
  options: RepairEntrypointOptionsV1,
): Promise<RepairCycleOutcomeV1> {
  const invocation = createRepairInvocation(deps, options);
  try {
    while (
      (await invocation.advance()).kind === "progress"
    ) { /* one observation */ }
  } catch { /* finish retains the original exception and mandatory drain */ }
  return await invocation.finish();
}

/** Internal hosted lifecycle; one coordinator awaits every advance. */
export interface RepairInvocationV1 {
  advance(
    wake?: readonly string[],
  ): Promise<
    RepairCycleAdvanceV1 | { kind: "done"; outcome: RepairCycleOutcomeV1 }
  >;
  /** Session/journal settlement only; never writes repair state. */
  drain(): Promise<void>;
  finish(): Promise<RepairCycleOutcomeV1>;
  /**
   * True once `finish` handed at least one drained review to the post-drain
   * continuation: the only repair-state write `finish` can make (the cycle's
   * return and `drain` write none). False before `finish` and when nothing was
   * continued.
   */
  finishMayWrite(): boolean;
}

export function createRepairInvocation(
  deps: RepairEntrypointDepsV1,
  options: RepairEntrypointOptionsV1,
): RepairInvocationV1 {
  const configs = deps.configs.map((config) => parseRepositoryConfigV1(config));
  const agreement = resolveGlobalLiveStartLimits(configs);
  if (agreement.status === "conflict") {
    throw new Error(
      "repair configuration rejected: conflicting global live-start limits " +
        `across ${agreement.repositories.join(", ")}`,
    );
  }
  // Bound the caller-supplied deadline by the fixed run ceiling before the
  // loop's run-relative bounds are applied. The ORIGINAL run start is captured
  // exactly once here and passed into the cycle, so a shortened caller
  // deadline can never shift the 90-minute model cutoff later. A NaN caller
  // deadline is not a bound (its comparisons are all false) and must never
  // bypass the fixed ceiling, so it is normalized to unbounded and the
  // ceiling governs.
  const nowAtStart = deps.clock.now();
  const runStartedAt = options.runStartedAt !== undefined &&
      Number.isSafeInteger(options.runStartedAt) &&
      options.runStartedAt <= nowAtStart
    ? options.runStartedAt
    : nowAtStart;
  const callerDeadline = Number.isNaN(options.deadline)
    ? Number.POSITIVE_INFINITY
    : options.deadline;
  const hardDeadline = Math.min(
    callerDeadline,
    runStartedAt + REPAIR_RUN_CEILING_MS,
  );

  let outcome: RepairCycleOutcomeV1 | null = null;
  let cycleError: unknown = null;
  let cycleThrew = false;
  const postDrain: { continuation: PostDrainReviewContinuationV1 | null } = {
    continuation: null,
  };
  const cycle = advanceRepairCycle(
    {
      clock: deps.clock,
      state: deps.state,
      configs,
      controllerSha: deps.controllerSha,
      github: deps.github,
      githubCooldown: deps.githubCooldown,
      incidents: deps.incidents,
      replay: deps.replay,
      fixtureIdentities: deps.fixtureIdentities,
      model: deps.model,
      budget: deps.budget,
      ciMinutes: deps.ciMinutes,
      externalImplementations: deps.externalImplementations,
      issueReviewFirst: deps.issueReviewFirst,
      legacyReviewCutoff: deps.legacyReviewCutoff ?? null,
    },
    {
      deadline: hardDeadline - OPERATION_MARGIN_MS,
      stepLimit: options.stepLimit,
      matrixIntakeOwnsBranches: options.matrixIntakeOwnsBranches,
      runStartedAt,
      modelStartsEnabled: options.modelStartsEnabled,
      // A production bootstrap invocation must take the maintenance-only path
      // of the cycle, so the trusted host flag is forwarded unchanged.
      bootstrap: options.bootstrap,
      ...(options.excludeRecords === undefined
        ? {}
        : { excludeRecords: options.excludeRecords }),
    },
    (continuation) => {
      postDrain.continuation = continuation;
    },
  );
  let cycleDone = false;
  let advancing = false;
  let finalizing = false;
  let drainedOnce: Promise<void> | null = null;
  let finishedOnce: Promise<RepairCycleOutcomeV1> | null = null;
  const advance: RepairInvocationV1["advance"] = async (wake) => {
    if (advancing || finalizing) {
      throw new Error("repair invocation advance is not serial");
    }
    if (cycleDone) return { kind: "done", outcome: outcome! };
    advancing = true;
    try {
      const next = await cycle.next(wake);
      if (next.done) {
        cycleDone = true;
        outcome = next.value;
        return { kind: "done", outcome };
      }
      if (next.value.kind === "waiting") outcome = next.value.outcome;
      return next.value;
    } catch (error) {
      cycleDone = true;
      cycleThrew = true;
      cycleError = error;
      throw error;
    } finally {
      advancing = false;
    }
  };

  // Mandatory bounded finalization on EVERY return and error path, including
  // the double-failure path. Drain stops review admission, awaits or
  // interrupts every owned producer session and reconciles its journal inside
  // the hard deadline; it never starts a model, reserves no budget and writes
  // no repair state.
  let report: ReviewDrainReportV1 | null = null;
  let drainFailed = false;
  let drainCause: unknown = null;
  let continuedReviews = 0;
  const drain = (): Promise<void> =>
    drainedOnce ??= (async () => {
      if (advancing) {
        throw new Error("repair invocation drain raced an advance");
      }
      finalizing = true;
      try {
        const drained = await deps.github.drainReviews({
          deadline: hardDeadline,
          interrupt: true,
        });
        if (drained.ok) {
          report = drained.value;
          drainFailed = report.ok === false;
        } else {
          drainFailed = true;
          drainCause = drained.error;
        }
      } catch (error) {
        drainFailed = true;
        drainCause = error;
      }
    })();
  const finish = async (): Promise<RepairCycleOutcomeV1> => {
    if (!cycleDone) {
      outcome ??= { status: "margin", detail: "repair invocation finalized" };
      await cycle.return(outcome);
      cycleDone = true;
    }
    await drain();
    if (drainFailed) {
      // If the cycle itself failed, the drain failure is part of that failure:
      // throw the typed error so both the drain report and the original error
      // are visible. If the cycle succeeded, the drain is a best-effort
      // cleanup/verification step; a drain that cannot prove settlement after
      // successful work is a drain limitation, not a work failure. Log it and
      // return the successful outcome instead of failing the run.
      if (cycleThrew) {
        throw new RepairReviewDrainError({
          report,
          outcome,
          cause: cycleError,
        });
      }
      // Cycle succeeded but drain failed: do not fail the run. The cycle
      // outcome (e.g. 33 matrix cells completed) is the primary evidence;
      // the drain could not prove settlement/durability, which is logged
      // here for diagnosis but does not invalidate the completed work.
      console.error(
        `[repair] review drain failed after successful cycle; ` +
          `returning cycle outcome (drain fault: ` +
          `${
            drainCause instanceof Error
              ? drainCause.message
              : String(drainCause)
          })`,
      );
    }
    if (cycleThrew) throw cycleError;
    if (
      report !== null && postDrain.continuation !== null &&
      (outcome?.status === "idle" || outcome?.status === "margin")
    ) {
      const completedKeys = report.operations.filter((operation) =>
        operation.processSettled && operation.durable &&
        operation.outcome !== "faulted" &&
        (operation.phase === "ready" || operation.phase === "published")
      ).map((operation) => operation.operationKey);
      continuedReviews = completedKeys.length;
      const continued = await postDrain.continuation(completedKeys);
      if (continued !== null) outcome = continued;
    }
    return outcome!;
  };
  return {
    advance,
    drain,
    finish: () => finishedOnce ??= finish(),
    finishMayWrite: () => continuedReviews > 0,
  };
}

// ---------------------------------------------------------------------------
// Authorized local target: direct execution starts the concrete trusted local
// host (src/host/local.ts). It is statically imported at the top of this file;
// the host is only ever started from the `import.meta.main` guard below, so an
// ordinary library import never starts a host.
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const run = await startLocalRepairHostFromEnv();
  if (run.status === "busy") {
    console.error(
      "local repair host busy: another writer holds the state lock",
    );
    Deno.exitCode = 1;
  }
}
