import assert from "node:assert/strict";
import { sourceReadRetryVerdict } from "../../ops/hosted-autonomy-source-read-retry.ts";
import { runHostedRetryPass } from "../../ops/hosted-autonomy-retry-pass.ts";
import { isWrittenRetryAction } from "../../ops/hosted-autonomy-retry-actions.ts";
import { createHostedAutonomyScopes } from "../../ops/hosted-autonomy-scopes.ts";
import type { HostedAutonomyDepsV1 } from "../../ops/hosted-autonomy-types.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { hostedIssueKey } from "../../ops/hosted-autonomy-policy.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  ingestMatrixResults,
  planMatrixWave,
  runMatrixCell,
} from "../../src/host/matrix.ts";
import {
  ACTUAL,
  freshIssue,
  makeRig,
  type RigV1,
  RUN,
  seedSnapshot,
  snapshot,
  WAVE,
} from "./matrix-runtime-fixtures.ts";
import { releaseSnapshot } from "./hosted-autonomy-rig.ts";

const UNAVAILABLE = "source issue read is unavailable";
const MINUTE = 60_000;
const EXHAUSTED =
  "source issue read is unavailable; automatic retries exhausted (2 retries)";

async function start(
  rig: RigV1,
  source: "unavailable" | "absent" | "eligible" | "model_unavailable",
) {
  const planned = await planMatrixWave(rig.deps, rig.planOptions());
  assert.equal(planned.prepared, 1, JSON.stringify(planned));
  const cell = planned.plan.cells[0]!;
  const ctx = await rig.claimCell(cell);
  const github = ctx.deps.github;
  const result = await runMatrixCell(
    {
      ...ctx.deps,
      model: source === "model_unavailable"
        ? {
          runModel: () =>
            Promise.resolve(
              portError("unavailable", "synthetic model failure"),
            ),
        }
        : ctx.deps.model,
      github: {
        readIssue: source === "eligible" || source === "model_unavailable"
          ? github.readIssue.bind(github)
          : () =>
            Promise.resolve(
              source === "unavailable"
                ? portError("unavailable", "synthetic issue read failure")
                : portOk(null),
            ),
      },
    },
    { waveId: WAVE, run: RUN, cell },
    ACTUAL,
    rig.clock.now(),
  );
  await rig.transfer([result], [ctx]);
  const ingest = () =>
    ingestMatrixResults(
      rig.deps,
      planned.plan,
      [result],
      rig.ingestOptions(),
    );
  const report = await ingest();
  assert.equal(report.ingested, 1, JSON.stringify(report.entries));
  return { result, ingest };
}

async function retries(rig: RigV1, closedIssues = new Set<string>()) {
  const read = await rig.store.readRepair();
  assert.ok(read.ok && read.value.status === "found");
  const { head, snapshot } = read.value;
  const release = releaseSnapshot([], rig.deps.controllerSha);
  const deps: HostedAutonomyDepsV1 = {
    ciMinutes: INACTIVE_CI_MINUTES,
    clock: rig.clock,
    state: {
      readRepair: rig.store.readRepair.bind(rig.store),
      writeRepair: rig.store.writeRepair.bind(rig.store),
      readRelease: () =>
        Promise.resolve(portOk({
          status: "found",
          snapshot: release,
          head: rig.deps.controllerSha,
          ref: null,
        })),
    },
    githubFor: () => null,
  };
  const actions: string[] = [];
  const result = await runHostedRetryPass({
    deps,
    actions,
    revisions: [],
    snapshot,
    observedHead: head,
    initialHead: head,
    releaseSnapshot: release,
    closedIssues,
    foreignMerged: new Map(),
    dedicatedReservations: new Set(),
    ...createHostedAutonomyScopes(deps),
  }, rig.deps.controllerSha);
  return { wrote: result?.status === "applied", actions, result };
}

Deno.test("matrix source read retries through maintenance after backoff and can recover on the same base and runtime", async () => {
  const rig = await makeRig([990391], 1);
  try {
    const issue = freshIssue(990391, rig.base);
    const write = await rig.store.writeRepair(seedSnapshot([issue]), null);
    assert.ok(write.ok && write.value.status === "applied");
    const { result } = await start(rig, "unavailable");
    assert.equal(result.status, "not_started");
    assert.equal(result.detail, UNAVAILABLE);
    const failed = await snapshot(rig);
    assert.equal(failed.work[0]!.blocker?.message, UNAVAILABLE);
    assert.equal(failed.reservations[0]!.outcome, "ambiguous");
    assert.equal(rig.model.requests.length, 0);
    rig.clock.advance(5 * MINUTE - 1);
    assert.equal((await retries(rig)).wrote, false);
    rig.clock.advance(1);
    const closed = new Set([hostedIssueKey(issue.repository, 990391)]);
    assert.equal((await retries(rig, closed)).wrote, false);
    assert.equal((await retries(rig)).wrote, true);
    const retried = await snapshot(rig);
    assert.equal(retried.work[0]!.nextStep, "work");
    assert.deepEqual(retried.work[0]!.counters, failed.work[0]!.counters);
    assert.deepEqual(retried.reservations, failed.reservations);
    const recovered = await start(rig, "eligible");
    assert.equal(recovered.result.status, "completed");
    assert.equal(rig.model.requests.length, 1);
    assert.equal((await snapshot(rig)).reservations.length, 2);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix source read retries exhaust with a terminal reason and retain every settlement", async () => {
  const rig = await makeRig([990392], 1);
  try {
    const write = await rig.store.writeRepair(
      seedSnapshot([freshIssue(990392, rig.base)]),
      null,
    );
    assert.ok(write.ok && write.value.status === "applied");
    for (const delay of [5, 10, 0]) {
      const { result, ingest } = await start(rig, "unavailable");
      assert.equal(result.detail, UNAVAILABLE);
      const replay = await ingest();
      assert.equal(replay.entries[0]!.disposition, "duplicate");
      if (delay > 0) {
        rig.clock.advance(delay * MINUTE - 1);
        assert.equal((await retries(rig)).wrote, false);
        rig.clock.advance(1);
      }
      const outcome = await retries(rig);
      assert.equal(outcome.wrote, true, JSON.stringify(outcome));
      if (delay === 0) {
        assert.ok(
          outcome.actions.some((action) =>
            action.includes(":parked:source_read:") &&
            isWrittenRetryAction(action)
          ),
        );
        const terminalReplay = await ingest();
        assert.equal(terminalReplay.entries[0]!.disposition, "duplicate");
      }
    }
    const exhausted = await snapshot(rig);
    assert.equal(exhausted.work[0]!.blocker?.message, EXHAUSTED);
    assert.equal(exhausted.work[0]!.nextStep, "blocked");
    assert.equal(exhausted.reservations.length, 3);
    assert.ok(
      exhausted.reservations.every((row) => row.outcome === "ambiguous"),
    );
    assert.equal(rig.model.requests.length, 0);
    rig.clock.advance(24 * 60 * MINUTE);
    assert.equal((await retries(rig)).wrote, false);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix source read retry does not re-arm a source that is no longer eligible", async () => {
  const rig = await makeRig([990393], 1);
  try {
    const write = await rig.store.writeRepair(
      seedSnapshot([freshIssue(990393, rig.base)]),
      null,
    );
    assert.ok(write.ok && write.value.status === "applied");
    const { result } = await start(rig, "absent");
    assert.equal(result.detail, "source issue is no longer eligible");
    rig.clock.advance(60 * MINUTE);
    assert.equal((await retries(rig)).wrote, false);
    assert.equal(rig.model.requests.length, 0);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix source read retries retain their bound across an intervening model failure", async () => {
  const rig = await makeRig([990394], 1);
  try {
    const write = await rig.store.writeRepair(
      seedSnapshot([freshIssue(990394, rig.base)]),
      null,
    );
    assert.ok(write.ok && write.value.status === "applied");
    assert.equal((await start(rig, "unavailable")).result.detail, UNAVAILABLE);
    rig.clock.advance(5 * MINUTE);
    assert.equal((await retries(rig)).wrote, true);
    assert.equal(
      (await start(rig, "model_unavailable")).result.detail,
      "model run failed (unavailable)",
    );
    rig.clock.advance(MINUTE);
    assert.equal((await retries(rig)).wrote, true);
    assert.equal((await start(rig, "unavailable")).result.detail, UNAVAILABLE);
    rig.clock.advance(10 * MINUTE - 1);
    assert.equal(
      (await retries(rig)).wrote,
      false,
      "second source-read retry waits ten minutes",
    );
    rig.clock.advance(1);
    assert.equal((await retries(rig)).wrote, true);
    assert.equal((await start(rig, "unavailable")).result.detail, UNAVAILABLE);
    assert.equal((await retries(rig)).wrote, true);
    const final = await snapshot(rig);
    assert.equal(final.work[0]!.blocker?.message, EXHAUSTED);
    assert.deepEqual(
      final.reservations.map((row) => row.outcome),
      Array(4).fill("ambiguous"),
    );
    rig.clock.advance(24 * 60 * MINUTE);
    assert.equal((await retries(rig)).wrote, false);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix source read retries keep a legacy refusal without attempt memory after its charge is archived", async () => {
  const rig = await makeRig([990395], 1);
  try {
    const write = await rig.store.writeRepair(
      seedSnapshot([freshIssue(990395, rig.base)]),
      null,
    );
    assert.ok(write.ok && write.value.status === "applied");
    for (let occurrence = 1; occurrence <= 3; occurrence++) {
      assert.equal(
        (await start(rig, "unavailable")).result.detail,
        UNAVAILABLE,
      );
      const state = await snapshot(rig);
      // Reconstruct an older first settlement that has only its charged row.
      const memory = state.attemptMemory[0]!;
      const entry = memory.entries[0]!;
      state.attemptMemory = occurrence === 1 ? [] : [{
        ...memory,
        entries: [{ ...entry, count: occurrence - 1 }],
      }];
      state.reservationArchive = [state.reservations.shift()!];
      const row = state.work[0]!;
      const verdict = (delay: number) =>
        sourceReadRetryVerdict(state, row, rig.clock.now() + delay);
      if (occurrence === 3) {
        assert.equal(verdict(0), "exhausted");
      } else {
        const delay = occurrence * 5 * MINUTE;
        assert.equal(verdict(delay - 1), "backoff");
        assert.equal(verdict(delay), "ready");
        rig.clock.advance(delay);
        assert.equal((await retries(rig)).wrote, true);
      }
    }
  } finally {
    await rig.cleanup();
  }
});
