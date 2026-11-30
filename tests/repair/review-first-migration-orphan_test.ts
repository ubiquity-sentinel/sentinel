import assert from "node:assert/strict";
import { portOk } from "../../src/contracts/ports.ts";
import { runRepairCycle } from "../../src/repair/loop-cycle.ts";
import { isReviewFirstMigrated } from "../../src/repair/loop-review-first-migration.ts";
import { classifyReviewFirstMigration } from "../../src/repair/review-first-migration-classification.ts";
import { reservation, SHA3, T0 } from "../state/helpers.ts";
import {
  intentFor,
  PR,
  pull,
  setup,
  TASK,
  UNAVAILABLE,
} from "./review-first-migration-fixture.ts";

const FUTURE_WAIT = { ...UNAVAILABLE, until: T0 + 500_000 };
const CYCLE = { stepLimit: 1, deadline: T0 + 7_000_000 };

Deno.test("migration-selected orphan waits for publication retry and refuses unauthenticated PRs", async (t) => {
  for (
    const [name, candidate] of [
      ["foreign author with exact body", pull({ author: "other[bot]" })],
      ["current App with extra body text", pull({ body: "Resolves #1\n" })],
      [
        "prior publisher without a recorded PR",
        pull({ author: "github-actions[bot]" }),
      ],
    ] as const
  ) {
    await t.step(name, async () => {
      const rig = await setup({
        pr: null,
        pull: candidate,
        intent: intentFor("pull_request"),
        wait: FUTURE_WAIT,
      });
      assert.equal(
        classifyReviewFirstMigration(rig.current()).decision,
        "migrate",
      );
      assert.equal(await rig.migrate(), null);

      const waiting = await runRepairCycle(rig.deps, CYCLE);
      assert.equal(rig.current().target.pr, null, JSON.stringify(waiting));
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(
        rig.github.calls.some((call) => call.startsWith("findPr:")),
        false,
      );

      rig.clock.advance(FUTURE_WAIT.until - rig.clock.now());
      const due = await runRepairCycle(rig.deps, CYCLE);
      assert.equal(rig.current().target.pr, null, JSON.stringify(due));
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(rig.github.calls.includes(`readPr:${PR}`), true);
      assert.equal(rig.github.calls.includes("createPr"), false);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
    });
  }
});

Deno.test("ranked reconciliation of a migration-selected orphan authenticates the exact numbered readback", async () => {
  const rig = await setup({
    pr: null,
    pull: pull(),
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
    reservations: [reservation("legacy-review", {
      purpose: "review_request",
      taskId: TASK,
      head: SHA3,
      outcome: "submitted",
      settledAt: T0 + 1,
    })],
  });
  assert.equal(classifyReviewFirstMigration(rig.current()).decision, "migrate");
  assert.equal(await rig.migrate(), null);
  let exactReads = 0;
  rig.github.readPullRequest = () => {
    exactReads++;
    return Promise.resolve(portOk(pull({ body: "Resolves #2" })));
  };

  const stepped: string[] = [];
  const outcome = await runRepairCycle(rig.deps, {
    ...CYCLE,
    onStep: (id) => stepped.push(id),
  });
  assert.equal(rig.current().target.pr, null, JSON.stringify(outcome));
  assert.deepEqual(stepped, [TASK]);
  assert.equal(exactReads, 1);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.github.calls.includes("createPr"), false);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});

Deno.test("migration associates an exact current App PR when its publication retry becomes due", async () => {
  const rig = await setup({
    pr: null,
    pull: pull(),
    intent: intentFor("pull_request"),
    wait: FUTURE_WAIT,
  });
  await runRepairCycle(rig.deps, CYCLE);
  assert.deepEqual(rig.current(), rig.record);

  rig.clock.advance(FUTURE_WAIT.until - rig.clock.now());
  const due = await runRepairCycle(rig.deps, CYCLE);
  assert.equal(rig.current().target.pr, PR, JSON.stringify(due));
  assert.equal(isReviewFirstMigrated(rig.current()), true);
  assert.equal(rig.github.calls.includes(`readPr:${PR}`), true);
  assert.equal(rig.github.calls.includes("createPr"), false);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});
