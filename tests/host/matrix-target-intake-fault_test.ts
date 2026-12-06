import assert from "node:assert/strict";
import { runActionsMatrixHost } from "../../src/host/matrix-native-host.ts";
import { captureConsoleLog } from "./local-test-helpers.ts";
import { rig } from "./matrix-actions-fixtures.ts";

Deno.test("matrix intake skips a throwing first target and grants the next target", async () => {
  const r = await rig();
  const log = captureConsoleLog();
  try {
    const self = r.github.get("ubiquity-sentinel/sentinel")!;
    self.listOpenIssues = () => {
      throw new TypeError("private source text");
    };
    const job = await r.job("target-intake-fault", "matrix_plan");
    const planned = await runActionsMatrixHost(job);
    assert.ok("plan" in planned);
    assert.deepEqual(planned.plan.cells.map((cell) => cell.taskId), [
      "issue-ubiquity-ai.ubq.fi-1",
    ]);
    const state = await r.store.readRepair();
    assert.ok(state.ok && state.value.status === "found");
    assert.deepEqual(
      state.value.snapshot.reservations.map((row) => row.taskId),
      [
        "issue-ubiquity-ai.ubq.fi-1",
      ],
    );
    assert.ok(
      log.lines.some((line) =>
        line.includes('"intakeFailure":"step_exception"') &&
        line.includes('"repository":"ubiquity-sentinel/sentinel"')
      ),
    );
    assert.ok(!log.lines.some((line) => line.includes("private source text")));
    assert.ok((await Deno.readTextFile(job.env.GITHUB_OUTPUT)).includes(
      "planDigest=" + planned.planDigest + "\n",
    ));
  } finally {
    log.restore();
    await r.cleanup();
  }
});

Deno.test("a failed matrix intake still spends the shared operation margin", async () => {
  const r = await rig();
  const log = captureConsoleLog();
  try {
    r.github.get("ubiquity-sentinel/sentinel")!.listOpenIssues = () => {
      // The job has 110 minutes. Its last five are reserved.
      r.clock.advance(108 * 60_000);
      throw new Error("source unavailable");
    };
    const job = await r.job("intake-margin", "matrix_plan");
    await assert.rejects(
      () => runActionsMatrixHost(job),
      /addressed no configured target/,
    );
    assert.ok(
      !r.github.get("ubiquity/ai.ubq.fi")!.calls.includes("listOpenIssues"),
    );
    const state = await r.store.readRepair();
    assert.ok(state.ok && state.value.status === "found");
    assert.deepEqual(state.value.snapshot.reservations, []);
  } finally {
    log.restore();
    await r.cleanup();
  }
});
