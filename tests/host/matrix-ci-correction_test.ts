/**
 * The trusted matrix planner grants a CI correction only after re-deriving the
 * attribution from live check runs: the snapshot carries no CI evidence (the
 * generation-76 rollback contract), so a reviewed head back at `work` is only
 * ELIGIBLE, and anything but a live candidate-caused failure returns it to the
 * delivery gate uncharged. The route is open in-process and, from generation
 * 78, in hosted runs (`HOSTED_CI_CORRECTIONS`): the rollback target R77
 * isolates the cell (matrix-ci-correction-gen77), while generation 76 refused
 * it (matrix-ci-correction-rollback).
 */
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { type GitHubCheckV1, portOk } from "../../src/contracts/ports.ts";
import { parseRepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import {
  type PrivateGateBaseDecisionV1,
  type PrivateGateBindingV1,
  privateGateKey,
  privateGateRef,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-receipt.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import {
  planMatrixWave,
  runMatrixPlanEntrypoint,
} from "../../src/host/matrix.ts";
import {
  HOSTED_CI_CORRECTIONS,
  isCiCorrectionFinding,
} from "../../src/repair/ci-rejection.ts";
import { reviewOperationKey, reviewReceiptId } from "../../src/repair/keys.ts";
import { applyObservedReview } from "../../src/repair/loop-review-result.ts";
import { loadRepairContext } from "../../src/repair/loop-state.ts";
import { advanceToCorrection } from "../../src/repair/transitions.ts";
import { SHA2, T0, workRecord } from "../state/helpers.ts";
import { exactOpenPr } from "../repair/loop-candidate-fixtures.ts";
import { completedReceipt } from "../repair/loop-review-fixtures.ts";
import { assertGeneration76Shapes } from "../repair/ci-correction-rig.ts";
import {
  issueRow,
  makeRig,
  seedSnapshot,
  snapshot,
} from "./matrix-runtime-fixtures.ts";

function check(
  name: string,
  head: GitSha,
  conclusion: GitHubCheckV1["conclusion"],
): GitHubCheckV1 {
  return {
    name,
    status: "completed",
    conclusion,
    head,
    startedAt: T0,
    completedAt: T0 + 1,
  };
}

/** Use the receipt the real numbered review path writes before CI correction. */
async function persistMatrixGateReview(
  rig: Awaited<ReturnType<typeof makeRig>>,
  record: WorkRecordV1,
  taskDigest: string,
) {
  const deadline = T0 + 60 * 60_000;
  const context = await loadRepairContext(rig.deps, {
    runDeadline: deadline,
    modelCutoff: deadline,
  });
  assert.ok(context);
  const operationKey = reviewOperationKey(
    7,
    SHA2,
    record.counters.reviewRounds,
  );
  const applied = await applyObservedReview(rig.deps, context, record, {
    status: "completed",
    requestId: `review-${operationKey}`,
    reviewer: rig.github.reviewerIdentity,
    resultId: "fixture-current-review-result",
    completedAt: T0,
    observedHead: SHA2,
    observedBase: rig.base,
    findings: [],
    summary: null,
    receivedAt: T0,
    taskAcceptance: {
      issueNumber: 401,
      taskDigest,
      verdict: "fulfilled",
      evidence: ["exact reviewed change"],
    },
  }, operationKey);
  assert.equal(applied.kind, "progress", JSON.stringify(applied));
  const read = await rig.store.readRepair();
  assert.ok(read.ok && read.value.status === "found");
  const { snapshot, head } = read.value;
  assert.equal(
    snapshot.reviews[0]?.id,
    await reviewReceiptId(operationKey, SHA2),
  );
  assert.equal(snapshot.work[0]?.nextStep, "delivery");
  const queued = await rig.store.writeRepair({
    ...snapshot,
    sequence: snapshot.sequence + 1,
    stateHead: head,
    work: [advanceToCorrection(snapshot.work[0]!, T0)],
  }, head);
  assert.ok(queued.ok && queued.value.status === "applied");
}

async function reviewedRig(
  baseConclusion: GitHubCheckV1["conclusion"],
  taskDigest?: string,
) {
  const rig = await makeRig([401], 1);
  const record = workRecord("issue-401", {
    source: { kind: "issue", id: "401", revision: rig.base },
    related: { incidentId: null, issueNumber: 401 },
    target: {
      base: rig.base,
      branch: "sentinel/repair/issue-401",
      checkpoint: null,
      head: SHA2,
      pr: 7,
    },
    nextStep: taskDigest === undefined ? "work" : "review",
    counters: { attempts: 1, retries: 0, reviewRounds: 1 },
    firstSeenAt: T0 - 60_000,
  });
  const seeded = parseRepairStateSnapshotV1({
    ...seedSnapshot([record]),
    reviews: taskDigest === undefined
      ? [completedReceipt(7, SHA2, rig.base)]
      : [],
  });
  const written = await rig.store.writeRepair(seeded, null);
  assert.ok(written.ok && written.value.status === "applied");
  if (taskDigest !== undefined) {
    await persistMatrixGateReview(rig, record, taskDigest);
  }
  const checks: Record<string, GitHubCheckV1[]> = {
    [SHA2]: [check("validate", SHA2, "failure")],
    [rig.base]: [check("validate", rig.base, baseConclusion)],
  };
  rig.github.readChecks = (head: GitSha) =>
    Promise.resolve(portOk({ head, checks: checks[head] ?? [] }));
  return rig;
}

Deno.test("matrix planner: a live candidate-caused CI failure is granted as a correction from the reviewed head", async () => {
  const rig = await reviewedRig("success");
  try {
    const report = await planMatrixWave(rig.deps, rig.planOptions());
    assert.equal(report.plan.cells.length, 1, JSON.stringify(report));
    const request = report.plan.cells[0].request;
    assert.equal(request.checkoutBase, SHA2, "the correction continues SHA2");
    assert.equal(request.base, rig.base, "on its reviewed base");
    assert.ok(isCiCorrectionFinding(request.reviewFindings![0]));
    assert.match(request.reviewFindings![0].message, /validate \(failure\)/);
    const after = await snapshot(rig);
    assert.equal(after.work[0].intent?.kind, "implementation");
    assert.equal(after.reservations.length, 1, "one charged correction");
    assert.equal(after.reservations[0].purpose, "retry");
    assertGeneration76Shapes([after]);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix planner: a reviewed head whose base turned red is returned to its delivery gate uncharged", async () => {
  const rig = await reviewedRig("failure");
  try {
    const report = await planMatrixWave(rig.deps, rig.planOptions());
    assert.equal(report.plan.cells.length, 0, "no correction cell");
    const after = await snapshot(rig);
    assert.equal(after.work[0].nextStep, "delivery");
    assert.equal(after.work[0].intent, null);
    assert.equal(after.work[0].counters.attempts, 1);
    assert.deepEqual(after.reservations, [], "nothing charged");
    assertGeneration76Shapes([after]);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("matrix planner: a hosted run grants the CI correction cell its rollback target isolates", async () => {
  // Generation 77, the rollback target of 78, isolates this cell as an
  // authenticated runtime mismatch (matrix-ci-correction-gen77).
  assert.equal(HOSTED_CI_CORRECTIONS, true);
  const rig = await reviewedRig("success");
  try {
    const report = await planMatrixWave(
      { ...rig.deps, externalImplementations: true },
      rig.planOptions(),
    );
    assert.equal(report.plan.cells.length, 1, JSON.stringify(report));
    const request = report.plan.cells[0].request;
    assert.equal(request.checkoutBase, SHA2);
    assert.equal(request.base, rig.base);
    assert.ok(isCiCorrectionFinding(request.reviewFindings![0]));
    const after = await snapshot(rig);
    assert.equal(after.work[0].intent?.kind, "implementation");
    assert.equal(after.reservations.length, 1, "one charged correction");
    assert.equal(after.reservations[0].purpose, "retry");
    assert.equal(after.reservations[0].outcome, "reserved");
    assertGeneration76Shapes([after]);
  } finally {
    await rig.cleanup();
  }
});

async function assertPrivateGateCorrectionPlan(
  baseVerdict?: PrivateGateBaseDecisionV1,
) {
  const { title, body } = issueRow(401);
  const taskDigest = await reviewTaskStatementDigest({
    issueNumber: 401,
    title,
    body,
  });
  const rig = await reviewedRig("success", taskDigest);
  try {
    const record = (await snapshot(rig)).work[0]!;
    const branch = record.target.branch!;
    const baseRef = rig.deps.configs[0]!.baseBranch;
    const pr = {
      ...exactOpenPr(7, SHA2, branch, rig.base),
      baseRef,
      body: "Resolves #401",
    };
    rig.github.candidatePullRequests.set(pr.number, pr);
    rig.github.candidateRefs.set(`refs/heads/${branch}`, SHA2);
    rig.github.candidateRefs.set(`refs/heads/${baseRef}`, rig.base);
    rig.github.readChecks = (head) =>
      Promise.resolve(portOk({ head, checks: [] }));
    const observations: PrivateGateSubjectV1[] = [];
    const baseObservations: PrivateGateSubjectV1[] = [];
    Object.assign(rig.github, {
      privateGate: {
        ...(baseVerdict === undefined ? {} : {
          evaluateBase(
            subject: PrivateGateSubjectV1,
            mode: "advance" | "verify",
          ) {
            assert.equal(mode, "verify");
            baseObservations.push(subject);
            return Promise.resolve(baseVerdict);
          },
        }),
        async evaluate(
          subject: PrivateGateSubjectV1,
          mode: "advance" | "verify",
        ) {
          assert.equal(mode, "verify");
          observations.push(subject);
          const binding: PrivateGateBindingV1 = {
            ...subject,
            target: {
              fullName: `${record.repository.owner}/${record.repository.name}`,
              id: 1,
            },
            gate: { fullName: "example-org/ci-gate", id: 2 },
            workflowId: 3,
            workflowPath: ".github/workflows/ci.yml",
            workflowBlob: SHA2,
            event: "workflow_dispatch",
            expectedJobs: ["validate"],
            tree: SHA2,
          };
          const key = await privateGateKey(binding);
          return {
            kind: "failed" as const,
            receipt: {
              version: 1 as const,
              request: {
                version: 1 as const,
                binding,
                key,
                ref: privateGateRef(key),
                commit: SHA2,
              },
              run: { id: 4, attempt: 1, runNumber: 5 },
              outcome: "failed" as const,
              jobs: [{
                id: 6,
                name: "validate",
                runnerId: 7,
                conclusion: "failure",
              }],
              url:
                "https://github.com/example-org/ci-gate/actions/runs/4/attempts/1",
              feedback: "fixture SQL assertion failed",
            },
          };
        },
      },
    });
    const planPath = `${rig.tmp}/gate-correction-plan.json`;
    const report = await runMatrixPlanEntrypoint({
      deps: { ...rig.deps, externalImplementations: true },
      options: { ...rig.planOptions(), githubForRepository: () => rig.github },
      planPath,
    });
    assert.deepEqual(observations, [{
      workId: record.id,
      pullNumber: 7,
      issueNumber: 401,
      taskDigest,
      base: rig.base,
      head: SHA2,
      baseRef,
      headRef: branch,
    }]);
    assert.deepEqual(
      baseObservations,
      baseVerdict === undefined ? [] : observations,
    );
    const after = await snapshot(rig);
    if (baseVerdict?.kind === "passed") {
      assert.equal(report.plan.cells.length, 1, JSON.stringify(report));
      const request = report.plan.cells[0]!.request;
      assert.equal(request.checkoutBase, SHA2);
      assert.match(
        request.reviewFindings![0]!.message,
        /fixture SQL assertion failed/,
      );
      assert.equal(after.work[0].intent?.kind, "implementation");
      assert.equal(after.reservations.length, 1);
      assert.equal(after.reservations[0].purpose, "retry");
    } else {
      assert.deepEqual(report.plan.cells, []);
      assert.deepEqual(after.reservations, []);
      assert.equal(after.work[0].nextStep, "delivery");
      assert.equal(after.work[0].intent, null);
      assert.equal(
        after.work[0].wait?.reason,
        baseVerdict?.kind === "failed" ? "backoff" : "ci_pending",
      );
    }
    const artifact = await Deno.readTextFile(planPath);
    assert.doesNotMatch(
      artifact,
      /example-org|SENTINEL_PRIVATE_GATE|workflow_dispatch/,
    );
    assert.deepEqual(rig.github.pushes, []);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.cleanup();
  }
}

Deno.test("hosted matrix planner reserves one correction from the exact red private gate with no native jobs", () =>
  assertPrivateGateCorrectionPlan({ kind: "passed" }));

Deno.test("hosted matrix planner holds gate corrections without a proven green base", async (t) => {
  await t.step("missing base reader", () => assertPrivateGateCorrectionPlan());
  await t.step(
    "unproven base gate",
    () =>
      assertPrivateGateCorrectionPlan({
        kind: "waiting",
        reason: "base verdict unproven",
      }),
  );
  await t.step(
    "red base gate",
    () => assertPrivateGateCorrectionPlan({ kind: "failed" }),
  );
});
