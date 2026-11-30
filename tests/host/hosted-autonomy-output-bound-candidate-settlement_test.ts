import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { issueCandidateKey } from "../../src/contracts/issue-candidate-review.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { candidateCorrectionAnchor } from "../../src/repair/issue-candidate-markers.ts";
import { createRunBounds } from "../../src/repair/loop-bounds.ts";
import { advanceCandidateReview } from "../../src/repair/loop-candidate-review.ts";
import { loadRepairContext } from "../../src/repair/loop-state.ts";
import { reviewFirstRig } from "../repair/review-first-rig.ts";
import { SHA1 } from "../state/helpers.ts";

Deno.test("output bound: candidate settlement refuses matrix charges and recovers its retained verdict", async (t) => {
  const rig = await reviewFirstRig("output-bound-candidate-settlement", {
    verdict: "p0",
  });
  try {
    const settle = rig.budget.settleModelStart.bind(rig.budget);
    const settlements: Parameters<typeof settle>[0][] = [];
    rig.budget.settleModelStart = (request) => {
      settlements.push(request);
      return Promise.resolve({
        status: "unavailable",
        detail: "fixture lost the first settlement",
      });
    };
    const incomplete = await rig.run();
    assert.equal(incomplete.status, "state_error");
    assert.equal(rig.starts.length, 1);
    const binding = rig.starts[0].binding;
    const ready = await rig.readyRow(binding);
    assert(ready.ok && ready.value?.phase === "ready");
    assert.equal(ready.value.result.findings[0]?.priority, 0);
    const reservationId = ready.value.reservationId;
    const submitted = {
      id: reservationId,
      outcome: "submitted",
      proofRef: null,
    };
    assert.deepEqual(settlements.splice(0), [submitted]);

    const before = await rig.snapshot();
    const charge = before.reservations.find((row) => row.id === reservationId);
    assert(
      charge?.purpose === "review_request" && charge.outcome === "reserved",
    );
    const held = before.work.find((row) => row.id === rig.taskId);
    assert(
      held && held.target.head === binding.head && held.target.pr === null,
    );
    assert.equal(candidateCorrectionAnchor(held), null);

    const read = rig.store.readRepair.bind(rig.store);
    const journal = rig.store.issueCandidateReviews;
    assert(journal);
    const readJournal = journal.read.bind(journal);
    let exposeReady = true;
    let otherPurpose: "implementation" | "retry" | undefined;
    journal.read = (repository, key, phase) =>
      !exposeReady && phase === "ready"
        ? Promise.resolve(portOk(null))
        : readJournal(repository, key, phase);
    rig.store.readRepair = async () => {
      const loaded = await read();
      const purpose = otherPurpose;
      if (
        !loaded.ok || loaded.value.status !== "found" || purpose === undefined
      ) {
        return loaded;
      }
      const { snapshot } = loaded.value;
      return portOk({
        ...loaded.value,
        snapshot: {
          ...snapshot,
          reservations: snapshot.reservations.map((row) =>
            row.id === reservationId ? { ...row, purpose } : row
          ),
        },
      });
    };
    const deps = {
      ...rig,
      state: rig.store,
      controllerSha: SHA1,
      ciMinutes: INACTIVE_CI_MINUTES,
      issueReviewFirst: true,
    };
    const bounds = createRunBounds(deps, {
      deadline: rig.clock.now() + 60 * 60_000,
    });
    const resume = async () => {
      const context = await loadRepairContext(deps, bounds);
      assert(context);
      const work = context.snapshot.work.find((row) => row.id === rig.taskId);
      assert(work);
      return await advanceCandidateReview(deps, context, work, rig.configs[0]);
    };

    for (const phase of ["running", "ready"] as const) {
      await t.step(
        `${phase} review refuses otherwise matching matrix charges`,
        async () => {
          exposeReady = phase === "ready";
          for (const purpose of ["implementation", "retry"] as const) {
            otherPurpose = purpose;
            assert.deepEqual(await resume(), {
              kind: "state_error",
              detail: "candidate review reservation mismatch",
            });
            assert.deepEqual(settlements, []);
          }
          otherPurpose = undefined;
          assert.deepEqual(await rig.snapshot(), before);
        },
      );
    }

    rig.budget.settleModelStart = (request) => {
      settlements.push(request);
      return settle(request);
    };
    exposeReady = false;
    assert.equal((await resume()).kind, "progress");
    const uncertain = await rig.snapshot();
    assert.equal(
      uncertain.reservations.find((row) => row.id === reservationId)?.outcome,
      "ambiguous",
    );
    exposeReady = true;
    assert.equal((await resume()).kind, "progress");
    assert.deepEqual(settlements, [
      { id: reservationId, outcome: "ambiguous", proofRef: null },
      submitted,
    ]);
    const recovered = await rig.snapshot();
    assert.equal(
      recovered.reservations.find((row) => row.id === reservationId)?.outcome,
      "submitted",
    );
    assert.deepEqual(
      recovered.reservations.filter((row) => row.id !== reservationId),
      before.reservations.filter((row) => row.id !== reservationId),
    );
    const correction = recovered.work.find((row) => row.id === held.id);
    assert(correction);
    assert.deepEqual(correction.target, held.target);
    assert.equal(correction.counters.reviewRounds, ready.value.round);
    assert.equal(
      candidateCorrectionAnchor(correction)?.key,
      await issueCandidateKey(binding),
    );
    assert.deepEqual(await rig.readyRow(binding), ready);
    assert.equal(rig.starts.length, 1);
    assert.equal(rig.github.candidatePullRequests.size, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});
