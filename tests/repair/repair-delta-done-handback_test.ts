/**
 * A handed-back record may finish (`done`) in the same run: after its cell
 * deferred it, the trusted takeover can complete its delivery. A `done` work
 * record is immutable in the state store, so finalize's stamp drop must not
 * touch it. Dropping the stamp would be a mutation, the store refuses the
 * whole write, and every other cell's delta is lost with status
 * `state_error`. A done record is never delegated again, so its stale stamp
 * needs no removal.
 *
 * The production Git state store is the writer here: its transition guard is
 * exactly what the real finalize hit. The second repository proves the other
 * deltas still land in the same write.
 */
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  canonicalDigestV1,
  repairProjectionDigestV1,
  sealRepairDeltaV1,
} from "../../src/contracts/repair-delta.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import { applyRepairDeltas } from "../../src/repair/repair-delta-apply.ts";
import {
  repairFanoutBindingV1,
  repairFanoutCellIdV1,
  type RepairFanoutPlanV1,
} from "../../src/repair/repair-fanout-plan.ts";
import { createRepairStateStore } from "../../src/state/mod.ts";
import { makeIntegrationCtx } from "../integration/helpers.ts";
import { FakeClock } from "../repair/helpers.ts";
import { T0, workRecord } from "../state/helpers.ts";
import { captured, OLD_STAMP } from "./repository-pass-rig.ts";
import { seededState } from "./review-round-cap-rig.ts";

const DONE_REPO = { owner: "ubiquity", name: "ai.ubq.fi", installationId: 7 };
const LIVE_REPO = {
  owner: "ubiquity",
  name: "work.ubq.fi",
  installationId: 7,
};

/** A terminal record carrying the stamp its last live step settled with. */
function done(): WorkRecordV1 {
  return workRecord("issue-done", {
    repository: DONE_REPO,
    source: { kind: "issue", id: "1430", revision: "b".repeat(40) },
    related: { incidentId: null, issueNumber: 1430 },
    nextStep: "done",
    stepInputs: OLD_STAMP,
  });
}

function live(): WorkRecordV1 {
  return workRecord("issue-live", {
    repository: LIVE_REPO,
    source: { kind: "issue", id: "103", revision: "c".repeat(40) },
    related: { incidentId: null, issueNumber: 103 },
    nextStep: "work",
    stepInputs: OLD_STAMP,
  });
}

Deno.test("hand-back: a done record keeps its stamp and the other deltas still land", async () => {
  const ctx = await makeIntegrationCtx("fanout-done-handback");
  try {
    const clock = new FakeClock(T0);
    const store = createRepairStateStore({
      scratchDir: `${ctx.tmp}/repair-scratch`,
      remoteUrl: ctx.remoteUrl,
    });
    const doneRow = done();
    const liveRow = live();
    const seeded = seededState([doneRow, liveRow]);
    const written = await store.writeRepair(seeded, null);
    assert.ok(written.ok && written.value.status === "applied");
    const read = await store.readRepair();
    assert.ok(read.ok && read.value.status === "found");
    const snapshot: RepairStateSnapshotV1 = read.value.snapshot;
    const head = read.value.head as GitSha;

    const plan: RepairFanoutPlanV1 = {
      version: "v1",
      kind: "repair_fanout_plan",
      runId: 46625576294,
      runAttempt: 1,
      baseHead: head,
      cells: [
        {
          cellId: await repairFanoutCellIdV1(DONE_REPO),
          repository: DONE_REPO,
          records: [doneRow.id],
        },
        {
          cellId: await repairFanoutCellIdV1(LIVE_REPO),
          repository: LIVE_REPO,
          records: [liveRow.id],
        },
      ].sort((left, right) =>
        left.cellId < right.cellId ? -1 : left.cellId > right.cellId ? 1 : 0
      ),
    };
    const binding = await repairFanoutBindingV1(plan);
    const cellId = (repository: typeof DONE_REPO): string => {
      const cell = plan.cells.find((entry) =>
        entry.repository.owner === repository.owner &&
        entry.repository.name === repository.name
      );
      assert.ok(cell !== undefined, repository.name);
      return cell.cellId;
    };
    const afterLive: WorkRecordV1 = {
      ...liveRow,
      updatedAt: liveRow.updatedAt + 1000,
      stepInputs: { digest: "d".repeat(64), deadline: T0 + 7_200_000 },
    };
    const doneDelta = await sealRepairDeltaV1({
      version: "v1",
      kind: "repair_delta",
      repository: DONE_REPO,
      binding,
      baseHead: head,
      baseDigest: await repairProjectionDigestV1(
        snapshot,
        DONE_REPO,
        new Set(),
      ),
      transitions: [],
      deferredToTrusted: [doneRow.id],
      startedAt: T0 - 1_000,
      finishedAt: T0,
    });
    const liveDelta = await sealRepairDeltaV1({
      version: "v1",
      kind: "repair_delta",
      repository: LIVE_REPO,
      binding,
      baseHead: head,
      baseDigest: await repairProjectionDigestV1(
        snapshot,
        LIVE_REPO,
        new Set([liveRow.id]),
      ),
      transitions: [{
        before: await canonicalDigestV1(liveRow),
        after: afterLive,
      }],
      deferredToTrusted: [],
      startedAt: T0 - 1_000,
      finishedAt: T0,
    });
    const { value: result } = await captured(() =>
      applyRepairDeltas({ state: store, clock } as never, {
        plan,
        artifacts: [
          { cellId: cellId(DONE_REPO), envelope: doneDelta },
          { cellId: cellId(LIVE_REPO), envelope: liveDelta },
        ],
        deadline: clock.now() + 60_000,
      })
    );
    assert.equal(result.status, "applied", JSON.stringify(result.rejected));
    assert.equal(result.stateError, null);
    assert.deepEqual(result.rejected, []);
    assert.equal(result.handedBack, 0);
    const after = await store.readRepair();
    assert.ok(after.ok && after.value.status === "found");
    const doneAfter = after.value.snapshot.work.find((row) =>
      row.id === doneRow.id
    );
    assert.deepEqual(doneAfter, doneRow, "the done record is untouched");
    const liveAfter = after.value.snapshot.work.find((row) =>
      row.id === liveRow.id
    );
    assert.deepEqual(liveAfter, afterLive);
  } finally {
    await ctx.cleanup();
  }
});
