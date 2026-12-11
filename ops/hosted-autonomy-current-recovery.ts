import type { ClosedCWaveBindingV1 } from "../src/host/modern-matrix-recovery.ts";
import { queueRecordProtected } from "./hosted-autonomy-queue-context.ts";
import {
  HOSTED_RUNTIME_ID,
  type HostedExecutionIntentV1,
  isHostedReleaseTerminal,
} from "../src/contracts/hosted-supervisor.ts";
import { canonicalStringify } from "../src/contracts/canonical.ts";
import {
  resolvedConflictCandidate,
  type ResolvedConflictCandidateV1,
} from "../src/host/matrix-conflict-candidate.ts";
import type { GitSha } from "../src/contracts/brands.ts";
import type { ReleaseHistoryViewV1 } from "../src/contracts/ports.ts";
import {
  CurrentMatrixRecoveryIntegrityFailure,
  recoverHostedMatrixProducer,
} from "./hosted-autonomy-producer-recovery.ts";
import {
  CURRENT_MATRIX_HISTORY_DEADLINE_MESSAGE,
  isDeferredCurrentMatrixHistoryBudget,
} from "./hosted-autonomy-policy.ts";
import type {
  HostedAutonomyDepsV1,
  HostedAutonomyResultV1,
} from "./hosted-autonomy-types.ts";
import { HISTORICAL_C63 } from "./hosted-autonomy-matrix-bindings.ts";
import { beginMaintenanceProgress } from "./hosted-autonomy-state.ts";
import { CurrentMatrixScan } from "./hosted-autonomy-current-scan.ts";
import {
  blockedRecoveryBinding,
  blockedRecoveryMatchesProducer,
  isMatrixRecoveryPending,
} from "../src/host/matrix-blocked-candidate.ts";
import {
  type HostedProducerRecoveryV1,
  type HostedProducerScopeV1,
  producerPointerConsistent,
  producerWanted,
} from "./hosted-autonomy-producer-requests.ts";

/**
 * The whole walk's bound: the history traversals and every producer pass.
 * Each parked producer's pass runs to its recovery even when it settles
 * nothing, and the in-flight walk then passes over every newer producer, so
 * one minute could not reach every parked group and the in-flight producer
 * behind them. Five minutes still leaves the 15-minute maintenance job most of
 * its time.
 */
const CURRENT_MATRIX_WALK_BUDGET_MS = 300_000;

/**
 * The traversal that finds parked candidates' producers stops reading
 * history back once only this much of the walk budget is left, whether or not
 * in-flight work is pending: the producers it found still get their passes,
 * and a lost group past it never holds a newer one back. It bounds only how
 * far back that traversal reads, never how long a producer pass may take.
 */
const BLOCKER_WALK_RESERVE_MS = 30_000;

/**
 * The same traversal's reserve while in-flight work is pending: half the walk
 * budget stays for the ordinary walk, whose newest producer's recovery
 * (artifact, receipt and custody proofs for every cell) needs far more than
 * 30 s. Live 2026-10-24 (run 40097996543): two parked rows naming a producer
 * whose plan had expired 1031 history steps back consumed the walk on every
 * pass, and the 26-cell wave behind them was never recovered.
 */
const BLOCKER_WALK_INFLIGHT_RESERVE_MS = CURRENT_MATRIX_WALK_BUDGET_MS / 2;

/**
 * The ordinary walk has no reserve: its only bound is the deadline checked
 * between yielded producers. Reading the verified producer prefix serially
 * re-paid about 125 ms for every cached producer on every run, so 2,489
 * producers consumed the whole budget before older history was reached. A
 * bounded window keeps those independent read-only history reads concurrent
 * while producer validation, effects and yields stay serial and newest-first.
 */
const ORDINARY_PRODUCER_READ_AHEAD = 4;

/** Reservations owned by the fixed historical passes, never by this walk. */
export function dedicatedMatrixReservations(
  deps: HostedAutonomyDepsV1,
  binding: ClosedCWaveBindingV1,
): Set<string> {
  return new Set<string>([
    ...binding.cells.map((row) => row.reservationId),
    ...(deps.historicalMatrix
      ? HISTORICAL_C63.rows.map((row) => row.reservation)
      : []),
    ...(deps.historicalMatrix?.historicalReleaseWitnesses?.flatMap((row) =>
      row.reservationIds
    ) ?? []),
  ]);
}

export async function recoverHostedCurrentMatrix(
  deps: HostedAutonomyDepsV1,
  binding: ClosedCWaveBindingV1,
  onDeferred: () => void,
  onUnrecoverable: (kind: "expired" | "unlisted") => void = () => {},
): Promise<HostedAutonomyResultV1 | null> {
  if (!deps.closedMatrix) return null;
  const deadlineAt = deps.clock.now() + CURRENT_MATRIX_WALK_BUDGET_MS;
  const dedicated = dedicatedMatrixReservations(deps, binding);
  const [repair, release] = await Promise.all([
    deps.state.readRepair(),
    deps.state.readRelease(),
  ]);
  // Missing or temporarily unavailable custody defers recovery.
  if (
    !repair.ok || repair.value.status !== "found" || !release.ok ||
    release.value.status !== "found"
  ) {
    onDeferred();
    return null;
  }
  const resolved = new Map<string, ResolvedConflictCandidateV1>();
  const requestIds = new Map<string, string>();
  for (const row of repair.value.snapshot.work) {
    if (deps.clock.now() >= deadlineAt) {
      onDeferred();
      return null;
    }
    const binding = await resolvedConflictCandidate(
      row,
      repair.value.snapshot.reservations,
    );
    if (deps.clock.now() >= deadlineAt) {
      onDeferred();
      return null;
    }
    if (binding !== null) resolved.set(row.id, binding);
    const requestId = binding?.reservationId ?? row.intent?.requestId;
    if (requestId) requestIds.set(row.id, requestId);
  }
  if (
    !repair.value.snapshot.work.some((row) =>
      !queueRecordProtected(row, deps.queueCustody) &&
      isMatrixRecoveryPending(row, resolved.get(row.id)) &&
      !dedicated.has(requestIds.get(row.id) ?? "")
    )
  ) return null;
  const current = release.value;
  const beforeHead = repair.value.head;
  const integrityFailure = (message: string) =>
    new CurrentMatrixRecoveryIntegrityFailure(message, beforeHead, null, null);
  const runtime = current.snapshot.hostedRuntimes.find((row) =>
    row.id === HOSTED_RUNTIME_ID
  );
  if (!runtime) {
    onDeferred();
    return null;
  }
  // An active execution or a nonterminal release defers current-matrix
  // recovery; the existing maintenance guard owns that disposition and the
  // pass must never fail here. Return no recovery so active promotion stays
  // a deferred condition.
  if (
    runtime.execution !== null ||
    current.snapshot.hostedReleases.some((row) =>
      !isHostedReleaseTerminal(row.phase)
    )
  ) {
    onDeferred();
    return null;
  }
  const covered = new Set<string>();
  // Reservations of a newer producer whose plan evidence is gone: no older
  // wave may settle them in this walk.
  const protectedIds = new Set(
    repair.value.snapshot.work.filter((row) =>
      queueRecordProtected(row, deps.queueCustody)
    ).map((row) => row.id),
  );
  const excluded = new Set<string>(
    repair.value.snapshot.reservations.filter((row) =>
      protectedIds.has(row.taskId)
    ).map((row) => row.id),
  );
  const pending = repair.value.snapshot.work.filter((row) =>
    !queueRecordProtected(row, deps.queueCustody) &&
    isMatrixRecoveryPending(row, resolved.get(row.id)) &&
    !dedicated.has(requestIds.get(row.id) ?? "")
  );
  // Bounded diagnostic counters only: integers, never record content.
  const progress = {
    steps: 0,
    producers: 0,
    // Calls through the walk's logical source/proof reader, including cached
    // history-view checks; this is not a count of Git or network requests.
    sourceChecks: 0,
    membershipHits: 0,
    membershipSkips: 0,
    sequence: current.snapshot.sequence,
  };
  let ordinaryWalkExhausted = false;
  let ordinaryRequestsCovered = false;
  let deferredReported = false;
  const report = (
    outcome: "completed" | "deferred_budget" | "deferred_producer",
  ) => {
    if (outcome !== "completed") deferredReported = true;
    console.log(JSON.stringify({
      kind: "sentinel_current_matrix_walk",
      outcome,
      ...progress,
    }));
  };
  // One complete release fetch serves the whole walk; when the bounded view
  // is unavailable the walk keeps its exact per-step history reads. Either
  // reader's result passes the same head, sequence and cycle refusals below.
  const history: {
    view: ReleaseHistoryViewV1 | null | undefined;
    opening: Promise<ReleaseHistoryViewV1 | null> | null;
  } = { view: undefined, opening: null };
  const readParent = async (commit: GitSha) => {
    progress.sourceChecks++;
    if (history.view === undefined) {
      // Read-ahead may start several history reads together; they must share
      // the one complete fetch instead of racing the lazy open.
      history.opening ??= (async () => {
        try {
          const opened = await deps.state.openReleaseHistory?.({
            expectedHead: current.head,
          });
          return opened?.ok ? opened.value : null;
        } catch {
          return null;
        }
      })();
      history.view = await history.opening;
    }
    return history.view !== null
      ? await history.view.readAt(commit)
      : await deps.state.readReleaseAt!({
        commit,
        expectedHead: current.head,
      });
  };
  const discovery: { value: CurrentMatrixScan | null } = { value: null };
  let indexOpened = false;
  /** Original complete walk remains the fallback for absent/untrusted metadata. */
  const fullHistory = async function* (step: () => boolean) {
    let producer = current;
    const snapshots = new Set<string>();
    while (true) {
      if (snapshots.has(producer.head)) {
        throw integrityFailure("current matrix history cycle");
      }
      snapshots.add(producer.head);
      yield producer;
      const parent = producer.snapshot.stateHead;
      if (parent === null) {
        if (producer.snapshot.sequence !== 1) {
          throw integrityFailure("current matrix history root unavailable");
        }
        return;
      }
      if (!step()) return;
      if (snapshots.has(parent) || !deps.state.readReleaseAt) {
        throw integrityFailure("current matrix history unavailable");
      }
      const prior = await readParent(parent);
      if (
        !prior.ok || prior.value.status !== "found" ||
        prior.value.head !== parent ||
        prior.value.snapshot.sequence !== producer.snapshot.sequence - 1
      ) {
        throw integrityFailure("current matrix history ancestry unavailable");
      }
      producer = prior.value;
    }
  };
  /**
   * One newest-to-oldest traversal under every history refusal. `visit`
   * sees each ordinary producer once, at the newest snapshot holding its
   * proof, and returns true to stop; `step` bounds how far it reads back.
   */
  const traverse = async (
    visit: (
      producer: typeof current,
      execution: HostedExecutionIntentV1,
    ) => Promise<boolean>,
    step: () => boolean,
    readAhead: number | (() => number) = 1,
  ): Promise<boolean> => {
    if (!indexOpened) {
      indexOpened = true;
      if (deps.currentMatrixIndex && deps.state.readReleaseAt) {
        discovery.value = await CurrentMatrixScan.open({
          port: deps.currentMatrixIndex,
          current,
          readParent,
          fault: integrityFailure,
        });
      }
    }
    const snapshots = new Set<string>();
    const proofs = new Map<string, string>();
    for await (
      const producer of discovery.value?.walk(step, readAhead) ??
        fullHistory(step)
    ) {
      if (deps.clock.now() >= deadlineAt) {
        throw new Error(CURRENT_MATRIX_HISTORY_DEADLINE_MESSAGE);
      }
      if (snapshots.has(producer.head)) {
        throw integrityFailure("current matrix history cycle");
      }
      snapshots.add(producer.head);
      progress.steps++;
      progress.sequence = producer.snapshot.sequence;
      const producerRuntime = producer.snapshot.hostedRuntimes.find((row) =>
        row.id === HOSTED_RUNTIME_ID
      );
      const saved = producerRuntime?.lastExecutionProof;
      // An owner install moves the active pointer to a later generation and
      // keeps the previous ordinary proof. That snapshot is not the proof's
      // custody snapshot: read past it to the older snapshot of the same
      // execution instead of failing every later maintenance on it. Any other
      // pointer mismatch still reaches the producer's integrity refusal.
      const ownerInstall = producerRuntime !== undefined && !!saved &&
        saved.outcome !== "not_started" &&
        saved.execution.releaseId === null &&
        producerRuntime.generation > saved.execution.generation;
      if (
        producerRuntime?.execution === null && saved && !ownerInstall &&
        saved.outcome !== "not_started" &&
        saved.execution.purpose === "ordinary"
      ) {
        const deferred = (saved.execution.runId === binding.run.runId &&
          saved.execution.runAttempt === binding.run.runAttempt &&
          saved.execution.launcherSha === binding.run.launcherSha &&
          saved.execution.revision === binding.runtimeSha &&
          saved.execution.generation === binding.generation) ||
          saved.execution.id === HISTORICAL_C63.executionId ||
          deps.historicalMatrix?.historicalReleaseWitnesses?.some((row) =>
            row.executionId === saved.execution.id
          );
        if (!deferred) {
          const identity = canonicalStringify(saved.execution);
          const proof = canonicalStringify({ ...saved, observedAt: 0 });
          const prior = proofs.get(identity);
          if (prior !== undefined && prior !== proof) {
            throw integrityFailure("current matrix historical proof conflicts");
          }
          if (prior === undefined) {
            proofs.set(identity, proof);
            // Every producer snapshot must hold its own proof's pointer, the
            // same refusal the producer pass applies, before any skip below.
            if (!producerPointerConsistent(producerRuntime, saved.execution)) {
              throw integrityFailure(
                "current matrix producer custody unavailable",
              );
            }
            if (await visit(producer, saved.execution)) return false;
          }
        }
      }
    }
    return true;
  };
  const recover = async (
    producer: typeof current,
    scope: HostedProducerScopeV1,
  ) => {
    progress.producers++;
    const recovered = await recoverHostedMatrixProducer(
      deps,
      current,
      producer,
      deadlineAt,
      covered,
      new Set([...dedicated, ...excluded]),
      onDeferred,
      readParent,
      scope,
    );
    if (recovered.plan !== undefined) {
      await discovery.value?.rememberPlan(producer, recovered.plan);
    }
    return recovered;
  };
  // The requests each lost plan was already reported withholding.
  const reported = new Map<string, Set<string>>();
  const unrecoverable = (
    execution: HostedExecutionIntentV1,
    lost: NonNullable<HostedProducerRecoveryV1["unrecoverable"]>,
  ) => {
    for (const id of lost.reservations) covered.add(id);
    // A producer both walks reach is one lost plan, one unrecoverable action.
    // The ordinary walk's revisit still logs the requests it newly withholds
    // (the in-flight work bound there), never the ones already logged.
    const identity = canonicalStringify(execution);
    const seen = reported.get(identity);
    const fresh = lost.reservations.filter((id) => !seen?.has(id));
    if (seen === undefined) {
      reported.set(identity, new Set(fresh));
      onUnrecoverable(lost.kind);
    } else if (fresh.length === 0) {
      return;
    } else {
      for (const id of fresh) seen.add(id);
    }
    console.log(JSON.stringify({
      kind: "sentinel_current_matrix_producer_unrecoverable",
      runId: execution.runId,
      runAttempt: execution.runAttempt,
      artifact: lost.kind,
      requests: fresh.length,
    }));
  };
  const scan = async (): Promise<HostedAutonomyResultV1 | null> => {
    const walked: { result: HostedAutonomyResultV1 | null } = { result: null };
    // A runtime-mismatch candidate binds to exactly the producer its blocker
    // names (run, attempt and runtime): no other producer, newer or older, can
    // request or settle it, so no newer producer's outcome can withhold it.
    // Those producers are recovered first, under the same refusals, requesting
    // only those candidates: their plan artifacts expire, and newer producers
    // that only in-flight work binds to may otherwise spend every budget.
    const parked = new Set(
      pending.filter((row) => blockedRecoveryBinding(row) !== null),
    );
    // In-flight work keeps the newest-first walk below.
    const inFlight = parked.size < pending.length;
    if (parked.size > 0) {
      // History is read newest first, so the traversal only records each
      // parked candidate's producer and stops once every one is found, or at
      // its reserve: a parked row whose producer lies further back waits for
      // a later run and is reported as a budget deferral.
      const found: {
        producer: typeof current;
        execution: HostedExecutionIntentV1;
      }[] = [];
      let reserved = false;
      await traverse(
        (producer, execution) => {
          const bound = [...parked].filter((row) =>
            blockedRecoveryMatchesProducer(row, execution)
          );
          if (bound.length > 0) {
            for (const row of bound) parked.delete(row);
            found.push({ producer, execution });
          }
          return Promise.resolve(parked.size === 0);
        },
        () => {
          reserved = deps.clock.now() >=
            deadlineAt -
              (inFlight
                ? BLOCKER_WALK_INFLIGHT_RESERVE_MS
                : BLOCKER_WALK_RESERVE_MS);
          return !reserved;
        },
      );
      if (reserved) report("deferred_budget");
      // Oldest producer first: its plan artifact expires first, and a stalled
      // newer producer must not starve it. One run still runs at most one
      // pass that may have written.
      for (const { producer, execution } of found.reverse()) {
        const produced = await recover(producer, "blocked");
        if (produced.result?.status === "applied") return produced.result;
        if (produced.deferred) report("deferred_producer");
        else if (produced.unrecoverable) {
          // These candidates stay requestable by their own producer in the
          // walk below, which repeats this classification for every request
          // it binds there.
          unrecoverable(execution, produced.unrecoverable);
        }
        // A deferral or typed skip that may follow a write ends this walk.
        // One that never invoked a writer settled nothing, so the next parked
        // producer and the in-flight walk still run; the in-flight walk stops
        // at this producer again if it reaches it, as before this pass
        // existed.
        if (
          (produced.deferred || produced.unrecoverable) &&
          produced.mayHaveWritten
        ) return null;
      }
      // Without in-flight work every pending record is parked, and each found
      // producer was just tried: the walk below would only repeat those passes.
      if (!inFlight) return null;
    }
    ordinaryWalkExhausted = await traverse(
      async (producer, execution) => {
        // A producer no pending record can bind to costs no custody, target or
        // artifact read: nothing could be recovered from it.
        if (!producerWanted(pending, execution, excluded, requestIds)) {
          return false;
        }
        const requests = pending.flatMap((row) => {
          const id = requestIds.get(row.id);
          return id && !excluded.has(id) ? [id] : [];
        });
        const membership = await discovery.value?.planMembership(
          producer,
          requests,
        );
        if (membership === "matching" || membership === "disjoint") {
          progress.membershipHits++;
        }
        if (membership === "disjoint") {
          progress.membershipSkips++;
          return false;
        }
        const produced = await recover(producer, "all");
        // An unresolved newer producer stops older-history recovery: an older
        // wave must never settle a reservation whose newer producer outcome is
        // still unavailable.
        if (produced.deferred) {
          report("deferred_producer");
          return true;
        }
        if (produced.result?.status === "applied") {
          walked.result = produced.result;
          return true;
        }
        const lost = produced.unrecoverable;
        if (lost) {
          for (const id of lost.reservations) excluded.add(id);
          unrecoverable(execution, lost);
        }
        ordinaryRequestsCovered = pending.every((row) =>
          requestIds.has(row.id) && covered.has(requestIds.get(row.id)!)
        );
        return ordinaryRequestsCovered;
      },
      () => true,
      // Fallback history reads each perform their own complete fetch, so they
      // keep the serial walk until the one shared view is proven available.
      () =>
        history.view === null || history.view === undefined
          ? 1
          : ORDINARY_PRODUCER_READ_AHEAD,
    );
    return walked.result;
  };
  const finishScan = beginMaintenanceProgress("current_matrix_scan");
  try {
    const result = await scan();
    await discovery.value?.save();
    if (
      !deferredReported &&
      (ordinaryWalkExhausted || ordinaryRequestsCovered)
    ) report("completed");
    return result;
  } catch (error) {
    if (isDeferredCurrentMatrixHistoryBudget(error)) {
      await discovery.value?.save();
      report("deferred_budget");
    }
    throw error;
  } finally {
    finishScan();
    const finishClose = beginMaintenanceProgress(
      "current_matrix_history_close",
    );
    try {
      await history.view?.close();
    } finally {
      finishClose();
    }
  }
}
