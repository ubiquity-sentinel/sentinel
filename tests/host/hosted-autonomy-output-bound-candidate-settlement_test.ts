import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { issueCandidateKey } from "../../src/contracts/issue-candidate-review.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { accountRetiredCandidateAttempt } from "../../src/repair/candidate-review-attempt.ts";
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
    const verdict = ready.value;
    assert.equal(verdict.result.findings[0]?.priority, 0);
    const reservationId = verdict.reservationId;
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
    journal.read = (repository, key, phase, pullRequestNumber) =>
      !exposeReady && phase === "ready"
        ? Promise.resolve(portOk(null))
        : readJournal(repository, key, phase, pullRequestNumber);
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
    const resume = async (retired = false) => {
      const context = await loadRepairContext(deps, bounds);
      assert(context);
      const work = context.snapshot.work.find((row) => row.id === rig.taskId);
      assert(work);
      return retired
        ? await accountRetiredCandidateAttempt(
          deps,
          context,
          work,
          verdict,
          "submitted",
        )
        : await advanceCandidateReview(deps, context, work, rig.configs[0]);
    };

    await t.step(
      "an unexpired running attempt keeps its reserved charge",
      async () => {
        exposeReady = false;
        try {
          assert.deepEqual(await resume(), {
            kind: "deferred",
            detail: "candidate native review awaits its settle deadline",
          });
          assert.deepEqual(settlements, []);
          assert.deepEqual(await rig.snapshot(), before);
        } finally {
          exposeReady = true;
        }
      },
    );

    for (const path of ["ready", "retired"] as const) {
      await t.step(
        `${path} review accounting refuses otherwise matching matrix charges`,
        async () => {
          try {
            for (const purpose of ["implementation", "retry"] as const) {
              otherPurpose = purpose;
              assert.deepEqual(await resume(path === "retired"), {
                kind: "deferred",
                detail: "candidate review reservation mismatch",
              });
              assert.deepEqual(settlements, []);
            }
          } finally {
            otherPurpose = undefined;
            settlements.length = 0;
          }
          assert.deepEqual(await rig.snapshot(), before);
        },
      );
    }

    rig.budget.settleModelStart = (request) => {
      settlements.push(request);
      return settle(request);
    };
    assert.equal((await resume())?.kind, "progress");
    assert.deepEqual(settlements, [submitted]);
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
    assert.equal(correction.counters.reviewRounds, verdict.round);
    const anchor = candidateCorrectionAnchor(correction);
    assert.equal(anchor?.key, await issueCandidateKey(binding));
    assert.equal(anchor?.attemptKey, verdict.attempt?.key);
    assert.deepEqual(await rig.readyRow(binding), ready);
    assert.equal(rig.starts.length, 1);
    assert.equal(rig.github.candidatePullRequests.size, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});
