/**
 * The finalize line's historical shape is four keys. A `state_error` appends
 * one closed reason code (no record content); every other status keeps the
 * exact earlier bytes, so existing parsers of the line keep working.
 */
import assert from "node:assert/strict";
import { repairFanoutFinalizeLine } from "../../src/host/repair-fanout-finalize-host.ts";

Deno.test("finalize line: non-error statuses keep the historical four-key bytes", () => {
  for (const status of ["applied", "none", "unavailable"]) {
    assert.equal(
      repairFanoutFinalizeLine({ runId: 46625576294, attempt: 1, status }),
      `{"kind":"sentinel_repair_fanout_finalize","runId":46625576294,"attempt":1,"status":"${status}"}`,
    );
    assert.equal(
      repairFanoutFinalizeLine({
        runId: 46625576294,
        attempt: 1,
        status,
        reason: "write_refused",
      }),
      `{"kind":"sentinel_repair_fanout_finalize","runId":46625576294,"attempt":1,"status":"${status}"}`,
      "a reason is printed only for state_error",
    );
  }
});

Deno.test("finalize line: state_error appends its closed reason code", () => {
  assert.equal(
    repairFanoutFinalizeLine({
      runId: 46625576294,
      attempt: 1,
      status: "state_error",
      reason: "done_record_immutable",
    }),
    `{"kind":"sentinel_repair_fanout_finalize","runId":46625576294,"attempt":1,"status":"state_error","reason":"done_record_immutable"}`,
  );
  assert.equal(
    repairFanoutFinalizeLine({
      runId: 46625576294,
      attempt: 1,
      status: "state_error",
      reason: null,
    }),
    `{"kind":"sentinel_repair_fanout_finalize","runId":46625576294,"attempt":1,"status":"state_error"}`,
  );
});
