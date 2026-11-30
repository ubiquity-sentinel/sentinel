import assert from "node:assert/strict";
import { deriveReservationId } from "../../src/budget/mod.ts";
import { asGitSha } from "../../src/contracts/brands.ts";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import { matrixCellIdV1, matrixDigestV1 } from "../../src/contracts/matrix.ts";
import {
  createGitBundleExporter,
  createGitBundleImporter,
} from "../../src/host/matrix-git.ts";
import {
  ingestMatrixResults,
  planMatrixWave,
  runMatrixCell,
} from "../../src/host/matrix.ts";
import {
  isIssueCandidateHeld,
  markCandidateCorrection,
} from "../../src/repair/issue-candidate-markers.ts";
import {
  candidatePreservationRef,
  implementationIntentKey,
} from "../../src/repair/keys.ts";
import { createRunBounds, loadRepairContext } from "../../src/repair/loop.ts";
import { STALE_IMPLEMENTATION_INTENT_TTL_MS } from "../../src/repair/loop-eligibility.ts";
import { settleFailedImplementation } from "../../src/repair/loop-implementation-result.ts";
import { gitRun, reservation } from "../state/helpers.ts";
import {
  activeIntent,
  ACTUAL,
  DEADLINE,
  issueRow,
  LAUNCHER,
  makeRig,
  type RigV1,
  RUN,
  seedSnapshot,
  snapshot,
  WAVE,
} from "./matrix-runtime-fixtures.ts";

Deno.test("an unpublished matrix correction is rooted in the original preserved head", async () => {
  const issue = issueRow(98207);
  const rig = await makeRig([issue.number], 1);
  const git = async (cwd: string, ...args: string[]) => {
    const result = await gitRun(cwd, args, rig.env);
    assert.ok(result.ok, result.stderr);
    return result.stdout.trim();
  };
  const commitFile = async (cwd: string, file: string) => {
    await Deno.writeTextFile(`${cwd}/${file}`, "fixture\n");
    await git(cwd, "add", file);
    await git(cwd, "commit", "-qm", file);
    return asGitSha(await git(cwd, "rev-parse", "HEAD"));
  };
  try {
    const oldKey = implementationIntentKey("a".repeat(64));
    const initial = activeIntent(issue.number, "a".repeat(64), rig.base);
    const oldRef = await candidatePreservationRef(
      initial.repository,
      initial.id,
      oldKey,
    );
    const predecessor = await commitFile(rig.mirrorRepo, "first-candidate.txt");
    await git(rig.mirrorRepo, "update-ref", oldRef, predecessor);
    await git(rig.mirrorRepo, "checkout", "-q", "--detach", rig.base);
    const reservationId = await deriveReservationId({
      repository: initial.repository,
      taskId: initial.id,
      head: rig.base,
      attempt: 2,
      purpose: "retry",
    });
    const admitted = activeIntent(issue.number, reservationId, rig.base);
    const findings = [{
      severity: "P0",
      path: "first-candidate.txt",
      message: "Fix the fixture failure.",
    }];
    const work = markCandidateCorrection({
      ...admitted,
      target: {
        ...admitted.target,
        head: predecessor,
        candidateState: {
          publishedHead: null,
          preserved: {
            base: rig.base,
            head: predecessor,
            operationKey: oldKey,
            ref: oldRef,
          },
        },
      },
      counters: { ...admitted.counters, attempts: 2, reviewRounds: 1 },
    }, {
      key: "d".repeat(64),
      base: rig.base,
      head: predecessor,
      feedbackDigest: await canonicalStringifySha256(findings),
    }, rig.clock.now());
    const seeded = await rig.store.writeRepair({
      ...seedSnapshot([work]),
      reservations: [reservation(reservationId, {
        repository: work.repository,
        taskId: work.id,
        head: rig.base,
        attempt: 2,
        purpose: "retry",
      })],
    }, null);
    assert.ok(seeded.ok && seeded.value.status === "applied");
    const request = {
      taskId: work.id,
      repository: work.repository,
      base: rig.base,
      checkoutBase: predecessor,
      issue: { number: issue.number, title: issue.title, body: issue.body },
      evidence: work.evidence,
      reviewFindings: findings,
      model: rig.model.modelId,
      reasoning: "max" as const,
      maxDurationMs: 240_000,
      maxOutputChars: 200_000,
    };
    const cell = {
      cellId: await matrixCellIdV1(WAVE, work.id, reservationId),
      taskId: work.id,
      repository: work.repository,
      reservationId,
      intentKey: implementationIntentKey(reservationId),
      expectedBase: rig.base,
      runtimeSha: LAUNCHER,
      generation: 1,
      requestDigest: await matrixDigestV1(request),
      request,
    };
    const grant = { waveId: WAVE, run: RUN, cell };
    const plan = {
      version: "v1" as const,
      kind: "matrix_plan" as const,
      waveId: WAVE,
      run: RUN,
      cells: [cell],
      plannedAt: rig.clock.now(),
    };
    const runner = await rig.claimCell(cell);
    const tampered = {
      ...request,
      reviewFindings: [{ ...findings[0]!, message: "Wrong verdict." }],
    };
    const refused = await runMatrixCell(
      runner.deps,
      {
        ...grant,
        cell: {
          ...cell,
          request: tampered,
          requestDigest: await matrixDigestV1(tampered),
        },
      },
      ACTUAL,
      rig.clock.now(),
    );
    assert.equal(refused.status, "not_started");
    assert.equal(rig.model.requests.length, 0);

    const result = await runMatrixCell(
      {
        ...runner.deps,
        model: {
          modelId: rig.model.modelId,
          async runModel(request, options) {
            assert.equal(request.checkoutBase, predecessor);
            assert.equal(options?.exactCheckoutBase, true);
            await git(
              runner.repositoryDir,
              "checkout",
              "-q",
              "--detach",
              predecessor,
            );
            return await rig.model.runModel(request);
          },
        },
      },
      grant,
      ACTUAL,
      rig.clock.now(),
    );
    assert.ok(result.receipt?.candidate && result.bundle);
    const corrected = result.bundle.head;
    await git(
      runner.repositoryDir,
      "merge-base",
      "--is-ancestor",
      predecessor,
      corrected,
    );

    await git(runner.repositoryDir, "checkout", "-q", "--detach", rig.base);
    const sibling = await commitFile(runner.repositoryDir, "sibling.txt");
    const siblingDir = `${rig.tmp}/sibling-bundle`;
    const siblingBundle = await createGitBundleExporter({
      repositoryDir: runner.repositoryDir,
      outputDir: siblingDir,
    }).create({
      base: rig.base,
      head: sibling,
      checkpointSha: null,
      file: result.bundle.file,
    });
    assert.ok(siblingBundle);
    const wrong = await ingestMatrixResults(rig.deps, plan, [{
      ...result,
      receipt: {
        ...result.receipt,
        candidate: { ...result.receipt.candidate, head: sibling },
      },
      bundle: { ...result.bundle, ...siblingBundle, head: sibling },
    }], {
      ...rig.ingestOptions(),
      bundleImporter: createGitBundleImporter({
        repositoryDir: rig.mirrorRepo,
        bundlesDir: siblingDir,
      }),
    });
    assert.equal(wrong.entries[0]?.disposition, "candidate_unavailable");
    assert.equal((await snapshot(rig)).reservations[0]?.outcome, "reserved");

    await rig.transfer([result], [runner]);
    assert.equal(
      (await ingestMatrixResults(rig.deps, plan, [result], rig.ingestOptions()))
        .ingested,
      1,
    );
    const saved = await snapshot(rig);
    const pending = saved.work[0]!;
    assert.equal(saved.reservations[0]?.outcome, "submitted");
    assert.equal(pending.target.head, corrected);
    assert.equal(pending.target.pr, null);
    assert.equal(pending.target.candidateState?.publishedHead, null);
    assert.ok(isIssueCandidateHeld(pending));
    assert.equal(pending.intent?.kind, "candidate_preservation");
    assert.equal(
      pending.intent?.branch,
      await candidatePreservationRef(
        work.repository,
        work.id,
        cell.intentKey,
      ),
    );
    assert.notEqual(pending.intent?.branch, oldRef);
    assert.equal(await git(rig.mirrorRepo, "rev-parse", oldRef), predecessor);

    const fresh = `${rig.tmp}/fresh-mirror`;
    await git(rig.tmp, "init", "-q", "--bare", fresh);
    await git(fresh, "fetch", "--no-tags", rig.mirrorRepo, rig.base);
    assert.equal(
      (await gitRun(fresh, ["cat-file", "-e", corrected], rig.env)).ok,
      false,
    );
    const resumed = await ingestMatrixResults(rig.deps, plan, [result], {
      ...rig.ingestOptions(),
      bundleImporter: createGitBundleImporter({
        repositoryDir: fresh,
        bundlesDir: rig.mirrorBundles,
      }),
    });
    assert.equal(resumed.entries[0]?.disposition, "duplicate");
    await git(fresh, "merge-base", "--is-ancestor", predecessor, corrected);
    assert.deepEqual(await snapshot(rig), saved);
  } finally {
    await rig.cleanup();
  }
});

async function seedHeldCorrection(rig: RigV1, issueNumber: number) {
  const retry = "b".repeat(64);
  const admitted = activeIntent(issueNumber, retry, rig.base);
  const rejected = asGitSha("2".repeat(40));
  const oldKey = implementationIntentKey("a".repeat(64));
  const work = markCandidateCorrection({
    ...admitted,
    target: {
      ...admitted.target,
      head: rejected,
      candidateState: {
        publishedHead: null,
        preserved: {
          base: rig.base,
          head: rejected,
          operationKey: oldKey,
          ref: await candidatePreservationRef(
            admitted.repository,
            admitted.id,
            oldKey,
          ),
        },
      },
    },
    counters: { ...admitted.counters, attempts: 2, reviewRounds: 1 },
  }, {
    key: "d".repeat(64),
    base: rig.base,
    head: rejected,
    feedbackDigest: "e".repeat(64),
  }, rig.clock.now());
  const charge = reservation(retry, {
    repository: work.repository,
    taskId: work.id,
    head: rig.base,
    attempt: 2,
    purpose: "retry",
  });
  const seeded = await rig.store.writeRepair({
    ...seedSnapshot([work]),
    reservations: [charge],
  }, null);
  assert.ok(seeded.ok && seeded.value.status === "applied");
  return { work, charge };
}

Deno.test("a failed unpublished correction leaves its rejected head held", async () => {
  const issueNumber = 98208;
  const rig = await makeRig([issueNumber], 1);
  try {
    const { work, charge } = await seedHeldCorrection(rig, issueNumber);
    const bounds = createRunBounds(rig.deps, { deadline: DEADLINE });
    const context = await loadRepairContext(rig.deps, bounds);
    assert.ok(context);
    const failed = await settleFailedImplementation(
      rig.deps,
      context,
      work,
      charge.id,
      "model run failed (unavailable)",
    );
    assert.deepEqual(failed, { kind: "progress", yield: true });
    const after = await snapshot(rig);
    const held = after.work[0]!;
    assert.ok(isIssueCandidateHeld(held));
    assert.equal(held.intent, null);
    assert.deepEqual(held.evidence, work.evidence);
    assert.deepEqual(held.target, work.target);
    assert.deepEqual(held.counters, work.counters);
    assert.equal(after.reservations[0]?.outcome, "ambiguous");
    assert.equal(
      after.attemptMemory[0]?.entries[0]?.detail,
      "model run failed (unavailable)",
    );
  } finally {
    await rig.cleanup();
  }
});

Deno.test("a stale unpublished correction grant is retired without losing its held rejection", async () => {
  const issueNumber = 98209;
  const rig = await makeRig([issueNumber], 1);
  try {
    const { work, charge } = await seedHeldCorrection(rig, issueNumber);
    rig.clock.advance(STALE_IMPLEMENTATION_INTENT_TTL_MS - 1);
    const plan = () =>
      planMatrixWave(rig.deps, {
        ...rig.planOptions(),
        runStartedAt: rig.clock.now(),
        plannedAt: rig.clock.now(),
        deadline: rig.clock.now() + 60 * 60_000,
      });
    assert.equal((await plan()).prepared, 0);
    let observed = await snapshot(rig);
    assert.deepEqual(observed.work[0]?.intent, work.intent);

    rig.clock.advance(1);
    assert.equal((await plan()).prepared, 0);
    observed = await snapshot(rig);
    const held = observed.work[0]!;
    assert.equal(held.intent, null);
    assert.ok(isIssueCandidateHeld(held));
    assert.deepEqual(held.target, work.target);
    assert.deepEqual(held.evidence, work.evidence);
    assert.deepEqual(held.counters, work.counters);
    assert.deepEqual(observed.reservations, [charge]);
    assert.equal(rig.model.requests.length, 0);
  } finally {
    await rig.cleanup();
  }
});
