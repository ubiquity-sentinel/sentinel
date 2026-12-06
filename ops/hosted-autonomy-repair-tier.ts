/**
 * The maintenance pass's bounded hot/cold repair-tier step (#324).
 *
 * Runs after the matrix maintenance pre-passes (so every dedicated matrix
 * reservation is known) and before the ordinary phases and the later repair
 * job's intake. Protected from demotion: queue custody records, closed-wave
 * cell tasks and every reservation a dedicated matrix recovery owns. The
 * step never fails the pass; one closed-vocabulary JSON line carries its
 * counts for the throughput metrics collector.
 */

import type { GitSha } from "../src/contracts/brands.ts";
import { portError, portOk } from "../src/contracts/ports.ts";
import { HOSTED_RUNTIME_ID } from "../src/contracts/hosted-supervisor.ts";
import { releasePathDisabled } from "../src/repair/vps-delivery.ts";
import { CLOSED_C_WAVE } from "../src/host/modern-matrix-recovery.ts";
import { tierSummaryAction } from "../src/host/tier-counts-output.ts";
import {
  type RepairTierMaintenanceResultV1,
  runRepairTierMaintenance,
} from "../src/host/repair-tier-maintenance.ts";
import type { RepairStateSnapshotV1 } from "../src/contracts/state-snapshots.ts";
import {
  HOSTED_AUTONOMY_PASS_DEADLINE_MS,
  HOSTED_AUTONOMY_PHASE_RESERVE_MS,
} from "./hosted-autonomy-continuation.ts";
import { dedicatedMatrixReservations } from "./hosted-autonomy-current-recovery.ts";
import { queueRecordProtected } from "./hosted-autonomy-queue-context.ts";
import type {
  HostedAutonomyDepsV1,
  HostedAutonomyResultV1,
} from "./hosted-autonomy-types.ts";

/**
 * Rows one pass may demote. A full 731-record surface (about 3,200 cold
 * rows) drains in a handful of passes while each tier write stays a small
 * bounded tree move.
 */
export const HOSTED_REPAIR_TIER_BUDGET = 1_200;

/** The single summary line kind the metrics collector reads. */
export const REPAIR_TIER_SUMMARY_KIND = "sentinel_repair_tier";

export interface HostedRepairTierStepV1 {
  /** An applied tier write, absorbed into the pass like any other write. */
  write: HostedAutonomyResultV1 | null;
  /** The hot snapshot the write started from (the pass baseline). */
  before: RepairStateSnapshotV1 | null;
  outcome: RepairTierMaintenanceResultV1 | null;
}

export async function runHostedRepairTierStep(
  deps: HostedAutonomyDepsV1,
  startedAt: number,
  actions: string[],
  dedicated: ReadonlySet<string>,
): Promise<HostedRepairTierStepV1> {
  const tiers = deps.repairTiers;
  if (tiers === undefined) return { write: null, before: null, outcome: null };
  const reservationIds = new Set<string>([
    ...dedicated,
    ...dedicatedMatrixReservations(deps, CLOSED_C_WAVE),
  ]);
  const closedWaveTasks = CLOSED_C_WAVE.cells.map((cell) =>
    String(cell.taskId)
  );
  const outcome = await runRepairTierMaintenance({
    store: {
      readRepair: () => deps.state.readRepair(),
      tierRepair: (input) => tiers.store.tierRepair(input),
      readRepairTiered: () => tiers.store.readRepairTiered(),
    },
    configuredRepositories: tiers.configuredRepositories,
    listOpenIssueNumbers: (repository) =>
      tiers.listOpenIssueNumbers(repository),
    // #325: the release path from the positively read release ref.
    releasePath: async () => {
      const read = await deps.state.readRelease();
      if (!read.ok) return read;
      if (read.value.status !== "found") {
        return portError("unavailable", "release state absent");
      }
      return portOk(
        releasePathDisabled(read.value.snapshot) ? "disabled" : "enabled",
      );
    },
    // The installed runtime generation: one retired-pull cold scan each.
    runtimeGeneration: async () => {
      const read = await deps.state.readRelease();
      if (!read.ok) return read;
      if (read.value.status !== "found") {
        return portError("unavailable", "release state absent");
      }
      const runtime = read.value.snapshot.hostedRuntimes.find((row) =>
        row.id === HOSTED_RUNTIME_ID
      );
      return runtime === undefined
        ? portError("unavailable", "runtime generation absent")
        : portOk(runtime.generation);
    },
    // #325: the target tip from the default-branch ref read.
    readTargetTip: async (repository) => {
      const surface = deps.githubFor(repository);
      if (surface === null) return portOk(null);
      const branch = await surface.readDefaultBranch();
      if (branch === null) return portOk(null);
      const tip = await surface.readBaseTip(branch);
      return portOk(
        tip !== null && /^[0-9a-f]{40}$/.test(tip) ? tip as GitSha : null,
      );
    },
    clock: deps.clock,
    // The same point after which no continued phase may start.
    deadlineAt: startedAt + HOSTED_AUTONOMY_PASS_DEADLINE_MS -
      HOSTED_AUTONOMY_PHASE_RESERVE_MS,
    // Rows the private-target gate hid (2026-11-18) are never moved either.
    protect: (snapshot) => {
      const hidden = deps.privateTargets?.hiddenIds();
      return {
        workIds: new Set([
          ...closedWaveTasks,
          ...snapshot.work.filter((row) =>
            queueRecordProtected(row, deps.queueCustody)
          ).map((row) => row.id),
          ...(hidden?.workIds ?? []),
        ]),
        reservationIds: new Set([
          ...reservationIds,
          ...(hidden?.reservationIds ?? []),
        ]),
      };
    },
    demotionBudget: tiers.demotionBudget ?? HOSTED_REPAIR_TIER_BUDGET,
  });
  actions.push(outcome.action);
  // #338: the closed counts finalize reads through the `tierCounts` output.
  const tierSummary = tierSummaryAction(outcome);
  if (tierSummary !== null) actions.push(tierSummary);
  console.log(JSON.stringify({
    kind: REPAIR_TIER_SUMMARY_KIND,
    version: "v1",
    status: outcome.status,
    reason: outcome.reason,
    recordsRead: outcome.recordsRead,
    demoted: outcome.demoted,
    promoted: outcome.promoted,
    deferred: outcome.deferred,
    releaseRequestsMovedToCold: outcome.releaseRequestsMovedToCold,
    releaseRequestsSuperseded: outcome.releaseRequestsSuperseded,
  }));
  // An in-process collector, when one is injected (#338). The hosted path
  // carries every count to finalize through the `tier-summary:` action.
  try {
    if (outcome.recordsRead !== null) {
      deps.metrics?.addCount("recordsRead", outcome.recordsRead);
      // The same observation the `tier-summary:` action carries.
      deps.metrics?.addCount("recordsDemoted", outcome.demoted);
      deps.metrics?.addCount("recordsPromoted", outcome.promoted);
    }
    if (outcome.releaseRequestsSuperseded !== null) {
      deps.metrics?.addCount(
        "releaseRequestsSuperseded",
        outcome.releaseRequestsSuperseded,
      );
    }
    if (outcome.releaseRequestsMovedToCold !== null) {
      deps.metrics?.addCount(
        "releaseRequestsMovedToCold",
        outcome.releaseRequestsMovedToCold,
      );
    }
  } catch {
    // Advisory metrics never change the pass.
  }
  if (
    outcome.status !== "applied" || outcome.beforeHead === null ||
    outcome.appliedHead === null
  ) {
    return { write: null, before: null, outcome };
  }
  return {
    write: {
      kind: "hosted_autonomy",
      status: "applied",
      reason: "applied",
      beforeHead: outcome.beforeHead,
      appliedHead: outcome.appliedHead,
      actions,
      revisions: [],
    },
    before: outcome.before,
    outcome,
  };
}
