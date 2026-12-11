import assert from "node:assert/strict";
import { planMatrixWave } from "../../src/host/matrix-planner.ts";
import {
  freshIssue,
  makeRig,
  seedSnapshot,
  snapshot,
} from "./matrix-runtime-fixtures.ts";
import { SHA2 } from "../state/helpers.ts";

Deno.test("matrix record fault: a thrown admission after the CAS preserves its charge and sibling cells", async () => {
  const numbers = [201, 202, 203];
  const rig = await makeRig(numbers, 1);
  try {
    const written = await rig.store.writeRepair(
      seedSnapshot(numbers.map((n) => freshIssue(n, rig.base))),
      null,
    );
    assert.ok(written.ok && written.value.status === "applied");
    const budget = rig.deps.budget;
    const admitted: string[] = [];
    const report = await planMatrixWave({
      ...rig.deps,
      budget: {
        settleModelStart: budget.settleModelStart.bind(budget),
        reserveModelStart: async (input) => {
          const result = await budget.reserveModelStart(input);
          assert.equal(result.status, "admitted");
          admitted.push(input.taskId);
          if (input.taskId === "issue-202") {
            throw new Error("synthetic uncertain reservation response");
          }
          return result;
        },
      },
    }, rig.planOptions());
    assert.deepEqual(admitted, ["issue-201", "issue-202", "issue-203"]);
    assert.deepEqual(report.plan.cells.map((c) => c.taskId), [
      "issue-201",
      "issue-203",
    ]);
    const state = await snapshot(rig);
    assert.deepEqual(
      state.reservations.map((r) => [r.taskId, r.outcome]).sort(),
      [
        ["issue-201", "reserved"],
        ["issue-202", "reserved"],
        ["issue-203", "reserved"],
      ],
    );
    assert.equal(
      state.work.find((r) => r.id === "issue-202")?.intent?.kind,
      "implementation",
    );
    assert.equal(report.deferredRecords?.[0].taskId, "issue-202");
    assert.deepEqual(report.deferredByReason, { record_step_failed: 1 });
    assert.equal(rig.model.requests.length, 0);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix record fault: a synchronous port lookup cannot release a parked takeover or grant a failed publication", async () => {
  const rig = await makeRig([211, 212, 213], 1);
  try {
    const parked = freshIssue(211, rig.base);
    parked.nextStep = "blocked";
    parked.blocker = {
      kind: "other",
      message: "existing PR hold: ambiguous",
      since: rig.clock.now(),
    };
    const published = freshIssue(212, rig.base);
    published.target = {
      ...published.target,
      pr: 22,
      head: SHA2,
      candidateState: { preserved: null, publishedHead: SHA2 },
    };
    const healthy = freshIssue(213, rig.base);
    const config = rig.deps.configs[0];
    const other = { ...config.repository, name: "unreadable" };
    parked.repository = published.repository = other;
    const written = await rig.store.writeRepair(
      seedSnapshot([parked, published, healthy]),
      null,
    );
    assert.ok(written.ok && written.value.status === "applied");
    let failures = 0;
    const report = await planMatrixWave({
      ...rig.deps,
      configs: [...rig.deps.configs, { ...config, repository: other }],
    }, {
      ...rig.planOptions(),
      githubForRepository: (repository) => {
        if (repository.name === "unreadable") {
          failures++;
          throw new Error("synthetic unavailable port");
        }
        return rig.github;
      },
    });
    assert.equal(failures, 2);
    assert.deepEqual(report.plan.cells.map((c) => c.taskId), ["issue-213"]);
    assert.deepEqual(report.deferredRecords?.map((r) => [r.taskId, r.reason]), [
      ["issue-211", "record_step_failed"],
      ["issue-212", "record_step_failed"],
    ]);
    const state = await snapshot(rig);
    assert.deepEqual(state.work.find((r) => r.id === parked.id), parked);
    assert.deepEqual(state.work.find((r) => r.id === published.id), published);
    assert.deepEqual(state.reservations.map((r) => r.taskId), ["issue-213"]);
  } finally {
    await rig.cleanup();
  }
});
