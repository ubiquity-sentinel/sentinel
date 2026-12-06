import assert from "node:assert/strict";
import type { ImplementationPort } from "../../src/contracts/ports.ts";
import {
  ingestMatrixResults,
  planMatrixWave,
  runMatrixCell,
} from "../../src/host/matrix.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import {
  CodexImplementationPort,
  createRequestRuntimeReceiptVerifier,
  LocalCandidateCommitter,
  LocalCheckoutResolver,
} from "../../src/repair/model-port.ts";
import {
  assertConventionalCommit,
  LEGACY_CANDIDATE_SUBJECT,
} from "../repair/commit-message-helpers.ts";
import { check } from "../repair/ci-first-rig.ts";
import { FakeCodexSession } from "../repair/model-port-helpers.ts";
import { reviewFirstRig } from "../repair/review-first-rig.ts";
import { gitRun, T0 } from "../state/helpers.ts";
import {
  ACTUAL,
  freshIssue,
  makeRig,
  PROVIDER,
  RUN,
  seedSnapshot,
  snapshot,
  WAVE,
} from "./matrix-runtime-fixtures.ts";

/** Only the session is fake: production code commits and resolves the edits. */
function editingModel(checkout: string): ImplementationPort {
  return {
    modelId: "gpt-reserve",
    async runModel(request) {
      await Deno.writeTextFile(`${checkout}/repair.txt`, "repair\n");
      const committer = new LocalCandidateCommitter(checkout);
      return await new CodexImplementationPort({
        openSession: () => Promise.resolve(new FakeCodexSession()),
        checkoutDir: checkout,
        checkout: new LocalCheckoutResolver(checkout, request.base),
        commitCandidate: {
          commit: () => committer.commit(request.checkoutBase ?? request.base),
        },
        modelProvider: PROVIDER,
        receiptVerifier: createRequestRuntimeReceiptVerifier(PROVIDER),
      }).runModel(request);
    },
  };
}

for (const path of ["serial", "matrix"] as const) {
  Deno.test(`repair commit message: issue candidate on the ${path} path`, async () => {
    const rig = await makeRig([443], 1);
    try {
      const written = await rig.store.writeRepair(
        seedSnapshot([freshIssue(443, rig.base)]),
        null,
      );
      assert.ok(written.ok && written.value.status === "applied");
      let checkout = rig.mirrorRepo;
      if (path === "serial") {
        const result = await runRepairCycle({
          ...rig.deps,
          model: editingModel(checkout),
        }, { deadline: rig.clock.now() + 60 * 60_000, stepLimit: 16 });
        assert.notEqual(result.status, "state_error", JSON.stringify(result));
      } else {
        const { plan } = await planMatrixWave(rig.deps, rig.planOptions());
        assert.equal(plan.cells.length, 1);
        const cell = plan.cells[0];
        const ctx = await rig.claimCell(cell);
        checkout = ctx.repositoryDir;
        const result = await runMatrixCell(
          {
            ...ctx.deps,
            model: editingModel(checkout),
          },
          { waveId: WAVE, run: RUN, cell },
          ACTUAL,
          T0,
        );
        assert.equal(result.status, "completed", JSON.stringify(result));
        assert.ok(result.bundle && result.receipt?.candidate);
        await rig.transfer([result], [ctx]);
        const report = await ingestMatrixResults(
          rig.deps,
          plan,
          [result],
          rig.ingestOptions(),
        );
        assert.equal(report.ingested, 1);
      }
      const record = (await snapshot(rig)).work[0];
      assert.ok(record.target.head);
      const head = record.target.head;
      assert.notEqual(head, rig.base);
      const message = await gitRun(checkout, [
        "show",
        "-s",
        "--format=%B",
        head,
      ], rig.env);
      assert.ok(message.ok, message.stderr);
      assertConventionalCommit(message.stdout);
    } finally {
      await rig.cleanup();
    }
  });
}

Deno.test("repair commit message: a preserved legacy candidate is reviewed, published and delivered unchanged", async () => {
  const rig = await reviewFirstRig("legacy-commit-message", {
    candidateMessage: LEGACY_CANDIDATE_SUBJECT,
  });
  try {
    rig.checks.set(rig.head, [check("validate", rig.head, "success")]);
    await rig.runPass();
    const released = (await rig.snapshot()).releaseRequests;
    assert.equal(released.length, 1);
    assert.equal(released[0].revision, rig.head);
    await rig.acceptRelease(released[0].id);
    for (
      let pass = 0;
      pass < 3 &&
      (await rig.snapshot()).work.find((row) => row.id === rig.taskId)
          ?.nextStep !== "done";
      pass++
    ) {
      await rig.elapsed();
    }
    const record = (await rig.snapshot()).work.find((row) =>
      row.id === rig.taskId
    )!;
    assert.equal(record.target.head, rig.head);
    assert.equal(record.nextStep, "done", JSON.stringify(record));
    assert.deepEqual(rig.github.pushes.map(({ sha }) => sha), [rig.head]);
    assert.equal(rig.model.requests.length, 0, "no rewrite or correction");
    assert.equal(rig.starts[0].binding.head, rig.head);
    const pr = [...rig.github.candidatePullRequests.values()][0];
    assert.equal(pr.head, rig.head);
    assert.equal(pr.state, "merged");
    assert.equal(record.target.candidateState?.preserved?.head, rig.head);
    assert.equal(record.counters.attempts, 1);
    assert.equal(record.counters.retries, 0);
    assert.equal(pr.title, `Sentinel repair: issue ${rig.issueNumber}`);
    assert.equal(pr.body, `Resolves #${rig.issueNumber}`);
    const message = await gitRun(`${rig.ctx.tmp}/target`, [
      "show",
      "-s",
      "--format=%s",
      rig.head,
    ], rig.ctx.env);
    assert.ok(message.ok, message.stderr);
    assert.equal(message.stdout.trim(), LEGACY_CANDIDATE_SUBJECT);
  } finally {
    await rig.ctx.cleanup();
  }
});
