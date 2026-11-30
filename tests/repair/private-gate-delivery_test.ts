import assert from "node:assert/strict";
import { CHECK_POLL_MS } from "../../src/repair/loop-bounds.ts";
import { SHA1, SHA3 } from "../state/helpers.ts";
import { check, ciFirstRig, taskRecord } from "./ci-first-rig.ts";

Deno.test("enrolled delivery cannot merge on green native CI without a verified gate", async () => {
  const { rig, writes } = await ciFirstRig("enrolled-gate-awaiting", {
    nextStep: "delivery",
    reviewed: true,
    reviewRounds: 1,
    checks: {
      [SHA1]: [check("validate", SHA1, "success")],
      [SHA3]: [check("validate", SHA3, "success")],
    },
  });
  let gateCalls = 0;
  Object.assign(rig.github, {
    privateGate: {
      evaluate: () => {
        gateCalls++;
        return Promise.resolve({ kind: "waiting", reason: "gate pending" });
      },
    },
  });
  try {
    const outcome = await rig.entry();
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    assert.equal(gateCalls, 1);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.equal(rig.github.candidatePullRequests.get(7)?.state, "open");
    assert.ok(writes.every((state) => taskRecord(state).intent === null));
    const waiting = taskRecord(await rig.snapshot());
    assert.equal(waiting.wait?.reason, "ci_pending");
    assert.equal(waiting.wait?.until, rig.clock.now() + CHECK_POLL_MS);
  } finally {
    await rig.ctx.cleanup();
  }
});
