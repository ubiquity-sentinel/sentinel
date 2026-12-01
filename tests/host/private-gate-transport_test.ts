import assert from "node:assert/strict";
import {
  assertGateDispatchCleanup,
  withHostedGateTransportFixture,
} from "../fixtures/private-gate-liveness-transport.ts";

const SCENARIOS = [
  { fault: "staged-ref", reason: "ref_mismatch", issued: 0 },
  { fault: "pull", reason: "pull_changed", issued: 0 },
  {
    fault: "admission",
    reason: "private gate source issue is no longer admitted",
    issued: 0,
  },
  { fault: "default-tip", reason: "default_tip_changed", issued: 0 },
  {
    fault: "cooldown",
    reason: "private gate GitHub request deferred",
    issued: 0,
  },
  {
    fault: "cooldown-read-error",
    reason: "private gate GitHub request deferred",
    issued: 0,
  },
  {
    fault: "deadline",
    reason: "private gate write deadline elapsed",
    issued: 0,
  },
  { fault: "lost-reply", reason: "github_unavailable", issued: 1 },
  { fault: "cooldown-write-error", reason: "github_unavailable", issued: 1 },
] as const;

Deno.test("host private gate clears unissued send intents in the active pass", async (t) => {
  await withHostedGateTransportFixture(async (run) => {
    for (const fault of ["ambiguous-intent", "recovery-deadline"] as const) {
      await t.step(
        fault,
        async () => assertGateDispatchCleanup(await run(fault), fault),
      );
    }
  });
});

Deno.test("host private gate records local dispatch refusals without spending a send", async (t) => {
  await withHostedGateTransportFixture(async (run) => {
    for (const scenario of SCENARIOS) {
      await t.step(scenario.fault, async () => {
        const result = await run(scenario.fault);
        if (
          scenario.fault.startsWith("cooldown") || scenario.fault === "deadline"
        ) {
          assert(
            result.finalGuard,
            "the installation guard runs after the final provider read",
          );
        }
        assert.equal(
          result.state.sends.length,
          scenario.issued,
          JSON.stringify(result.decision),
        );
        if (scenario.issued === 1) {
          assert.equal(result.state.sends[0].runId, null);
        } else {
          assert.deepEqual(result.state.abandoned, { passId: result.passId });
        }
        assert.deepEqual(
          result.postRefs,
          scenario.issued === 0 ? [] : [result.stagedRef],
        );
        assert.equal(
          result.recordedLimit,
          scenario.fault === "cooldown-write-error",
        );
        assert.deepEqual(result.decision, {
          kind: "waiting",
          reason: scenario.reason,
        });
      });
    }
  });
});
