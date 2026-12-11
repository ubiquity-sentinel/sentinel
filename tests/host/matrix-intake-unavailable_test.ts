import assert from "node:assert/strict";
import { portError } from "../../src/contracts/ports.ts";
import { resolveMatrixLauncherResult } from "../../src/host/hosted-runtime-matrix.ts";
import { runActionsMatrixHost } from "../../src/host/matrix-native-host.ts";
import { exited } from "./hosted-runtime-fixture.ts";
import { captureConsoleLog } from "./local-test-helpers.ts";
import { rig } from "./matrix-actions-fixtures.ts";

for (const failure of ["throw", "source_error"] as const) {
  Deno.test(`matrix intake: every target ${failure} publishes an unavailable empty plan`, async () => {
    const r = await rig();
    const log = captureConsoleLog();
    try {
      for (const github of r.github.values()) {
        github.listOpenIssues = () => {
          if (failure === "throw") throw new Error("private source text");
          return Promise.resolve(
            portError("unavailable", "private source text"),
          );
        };
      }
      const job = await r.job("intake-unavailable-" + failure, "matrix_plan");
      const planned = await runActionsMatrixHost(job);
      assert.ok("plan" in planned);
      assert.deepEqual(planned.plan.cells, []);
      const output = await Deno.readTextFile(job.env.GITHUB_OUTPUT);
      assert.ok(output.includes('matrix={"include":[]}\n'));
      assert.ok(output.includes("planDigest=" + planned.planDigest + "\n"));
      assert.ok(output.includes("hasCells=false\n"));
      assert.ok(output.includes('repairMatrix={"include":[]}\n'));
      assert.ok(output.includes("hasRepairCells=false\n"));
      const state = await r.store.readRepair();
      assert.ok(state.ok && state.value.status === "found");
      assert.deepEqual(state.value.snapshot.reservations, []);
      assert.ok(
        log.lines.some((line) =>
          line.includes('"cause":"targets_unavailable"')
        ),
      );
      assert.ok(
        !log.lines.some((line) => line.includes("private source text")),
      );
      // The native launcher must accept the real producer's zero-grant carrier.
      const release = await r.release.readRelease();
      assert.ok(release.ok && release.value.status === "found");
      const execution = release.value.snapshot.hostedRuntimes[0].execution;
      assert.ok(execution);
      const accepted = resolveMatrixLauncherResult(
        exited(log.lines.join("\n") + "\n"),
        execution,
        "matrix_plan",
        undefined,
      );
      assert.equal(accepted.status, "healthy");
      assert.equal(accepted.matrixCarrier?.planDigest, planned.planDigest);
      assert.equal(accepted.matrixCarrier?.prepared, 0);
    } finally {
      log.restore();
      await r.cleanup();
    }
  });
}

Deno.test("matrix intake: an authoritative state failure still aborts the plan", async () => {
  const r = await rig();
  const log = captureConsoleLog();
  try {
    const job = await r.job("intake-state-error", "matrix_plan");
    let refused = false;
    await assert.rejects(
      () =>
        runActionsMatrixHost({
          ...job,
          state: {
            readRepair: () => r.store.readRepair(),
            readRelease: () => r.release.readRelease(),
            writeRepair: (next, head) => {
              if (!refused && next.work.length > 0) {
                refused = true;
                return Promise.resolve(
                  portError("unavailable", "state write failed"),
                );
              }
              return r.store.writeRepair(next, head);
            },
          },
        }),
      /matrix intake authoritative state failed/,
    );
    assert.equal(refused, true);
    assert.ok(
      !log.lines.some((line) => line.includes('"kind":"sentinel_matrix_plan"')),
    );
  } finally {
    log.restore();
    await r.cleanup();
  }
});
