import assert from "node:assert/strict";
import { planMatrixWave } from "../../src/host/matrix-planner.ts";
import { prepareMatrixIntakeV1 } from "../../src/repair/loop-intake.ts";
import { planRepairFanoutV1 } from "../../src/repair/repair-fanout-plan.ts";
import { OLD_STAMP } from "./repository-pass-rig.ts";
import { parseStepLine } from "../../src/repair/step-line.ts";
import { SHA1, SHA2, workRecord } from "../state/helpers.ts";
import { existingPrLifecycleRig } from "./existing-pr-lifecycle-fixtures.ts";
import {
  issueRecord,
  RelationsFakeGithub,
  seededSnapshot,
} from "./loop-rig.ts";

function mixedIntake(id: string, assigned = false) {
  const rig = existingPrLifecycleRig(undefined, false);
  rig.takeoverControls.activated = false;
  const work = [id, "issue-2"].map((key, index) =>
    workRecord(key, {
      stepInputs: OLD_STAMP,
      related: { incidentId: null, issueNumber: index + 1 },
      source: { kind: "issue", id: String(index + 1), revision: SHA1 },
    })
  );
  if (assigned) work[0].target.branch = "sentinel/repair/issue-1";
  rig.state.repair = seededSnapshot(work);
  rig.state.repairHead = SHA1;
  assert.ok(rig.github instanceof RelationsFakeGithub);
  rig.github.listed = [1, 2].map((number) =>
    issueRecord(number, { relations: { subIssueCount: 0, openBlockers: [] } })
  );
  for (const issue of rig.github.listed) {
    rig.github.latest.set(issue.number, issue);
  }
  return { rig, work };
}

for (const cause of ["branch assignment", "takeover observation"] as const) {
  Deno.test(`matrix intake defers a throwing ${cause} and plans its sibling`, async () => {
    const { rig, work } = mixedIntake(
      cause === "branch assignment" ? "a".repeat(256) : "issue-1",
      cause === "takeover observation",
    );
    if (cause === "takeover observation") {
      let first = true;
      Object.defineProperty(rig.takeover, "coordinationActivated", {
        get() {
          if (first) {
            first = false;
            throw new Error("synthetic untrusted detail");
          }
          return false;
        },
      });
    }
    const lines: string[] = [];
    const log = console.log;
    try {
      console.log = (line) => lines.push(String(line));
      const recordStepFailures = new Set<string>();
      const result = await prepareMatrixIntakeV1(
        rig.deps,
        rig.options,
        recordStepFailures,
      );
      assert.deepEqual([...recordStepFailures], [work[0].id]);
      assert.equal(result.status, "idle", JSON.stringify(result));
      const after = await rig.snapshot();
      assert.deepEqual(after.work.find((r) => r.id === work[0].id), work[0]);
      assert.ok(after.work.find((r) => r.id === work[1].id)?.target.branch);
      const fanout = await planRepairFanoutV1({
        snapshot: after,
        head: rig.state.repairHead!,
        configs: rig.deps.configs,
        runId: 1,
        runAttempt: 1,
        excludeRecords: recordStepFailures,
      });
      assert.deepEqual(fanout.cells.flatMap((cell) => cell.records), [
        work[1].id,
      ]);
      const wave = await planMatrixWave(rig.deps, {
        waveId: "row-intake",
        recordStepFailures,
        run: { runId: 1, runAttempt: 1, launcherSha: SHA1 },
        generation: 1,
        runtimeSha: SHA1,
        deadline: rig.options.deadline,
        plannedAt: rig.clock.now(),
      });
      assert.deepEqual(wave.plan.cells.map((c) => c.taskId), [work[1].id]);
      assert.deepEqual(
        (await rig.snapshot()).reservations.map((r) => r.taskId),
        [work[1].id],
      );
      assert.ok(
        lines.map((line) => parseStepLine(JSON.parse(line))).some((line) =>
          line?.recordId === work[0].id &&
          line.reason === "record_step_failed" && line.outcome === "deferred"
        ),
      );
      assert.ok(
        lines.every((line) => !line.includes("synthetic untrusted detail")),
      );
    } finally {
      console.log = log;
    }
  });
}

Deno.test("matrix intake refuses a conflicting authoritative state after a throwing takeover", async () => {
  const { rig, work } = mixedIntake("issue-1");
  Object.defineProperty(rig.takeover, "coordinationActivated", {
    get() {
      rig.state.repair = seededSnapshot([work[0]]);
      rig.state.repairHead = SHA2;
      throw new Error("uncertain operation");
    },
  });
  const result = await prepareMatrixIntakeV1(rig.deps, rig.options);
  assert.equal(result.status, "state_error");
  assert.deepEqual(rig.state.repair?.work, [work[0]]);
});
