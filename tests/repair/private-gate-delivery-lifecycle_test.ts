import assert from "node:assert/strict";
import { parseMatrixModelRequestV1 } from "../../src/contracts/matrix-model.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  PRIVATE_GATE_CANDIDATE_ABSENT,
  PRIVATE_GATE_RUN_PENDING,
} from "../../src/contracts/private-gate.ts";
import type {
  PrivateGateDecisionV1,
  PrivateGateDeliveryPortV1,
  PrivateGateLandedCommentV1,
  PrivateGateLandingV1,
  PrivateGateMergeProofV1,
  PrivateGateReceiptV1,
  PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import { CHECK_POLL_MS } from "../../src/repair/loop-bounds.ts";
import {
  mergeIntentKey,
  privateGateMergeIntentKey,
  privateGateMergeIntentReference,
  reviewOperationKey,
  reviewReceiptId,
} from "../../src/repair/keys.ts";
import { buildPrompt } from "../../src/repair/model-port-prompt.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import { REPO, SHA1, SHA2, SHA3, T0 } from "../state/helpers.ts";
import {
  BRANCH,
  check,
  ciFirstRig,
  modelCharges,
  reviewCharges,
  SHA4,
  taskRecord,
} from "./ci-first-rig.ts";

type Rig = Awaited<ReturnType<typeof ciFirstRig>>["rig"];

function receipt(
  subject: PrivateGateSubjectV1,
  outcome: "failed" | "passed",
  feedback?: string,
): PrivateGateReceiptV1 {
  return {
    version: 1,
    request: {
      version: 1,
      binding: {
        ...subject,
        target: { fullName: `${REPO.owner}/${REPO.name}`, id: 1 },
        gate: { fullName: "example-org/ci-gate", id: 2 },
        workflowId: 3,
        workflowPath: ".github/workflows/ci.yml",
        workflowBlob: SHA1,
        event: "workflow_dispatch",
        expectedJobs: ["validate"],
        tree: SHA4,
      },
      key: "b".repeat(64),
      ref: `sentinel-gates/${"b".repeat(64)}`,
      commit: SHA2,
    },
    run: { id: 4, runNumber: 5, attempt: 1 },
    outcome,
    jobs: [{
      id: 6,
      name: "validate",
      runnerId: 7,
      conclusion: outcome === "passed" ? "success" : "failure",
    }],
    url: "https://github.com/example-org/ci-gate/actions/runs/4",
    ...(feedback === undefined ? {} : { feedback }),
  };
}

function enroll(
  rig: Rig,
  response: (
    subject: PrivateGateSubjectV1,
    mode: "advance" | "verify",
  ) => PrivateGateDecisionV1,
  recordLanding: NonNullable<PrivateGateDeliveryPortV1["recordLanding"]> = () =>
    Promise.resolve(portOk(undefined)),
  evaluateBase?: PrivateGateDeliveryPortV1["evaluateBase"],
  publishLandedComment?: PrivateGateDeliveryPortV1["publishLandedComment"],
) {
  const calls: { mode: "advance" | "verify"; subject: PrivateGateSubjectV1 }[] =
    [];
  let connected = true;
  Object.defineProperty(rig.github, "privateGate", {
    configurable: true,
    get: () =>
      connected
        ? {
          evaluate(subject: PrivateGateSubjectV1, mode: "advance" | "verify") {
            calls.push({ subject, mode });
            return Promise.resolve(response(subject, mode));
          },
          recordLanding,
          ...(evaluateBase === undefined ? {} : { evaluateBase }),
          ...(publishLandedComment === undefined
            ? {}
            : { publishLandedComment }),
        }
        : undefined,
  });
  for (const [number, pull] of rig.github.candidatePullRequests) {
    rig.github.candidatePullRequests.set(number, {
      ...pull,
      author: rig.github.reviewerIdentity,
    });
  }
  Object.assign(rig.github, {
    publicationIdentity: rig.github.reviewerIdentity,
    readCommitParents: () => Promise.resolve(portOk([SHA1, SHA3])),
    readCommitTree: () => Promise.resolve(portOk(SHA4)),
  });
  return { calls, setConnected: (value: boolean) => connected = value };
}

const noCi = () => ({ [SHA1]: [], [SHA3]: [] });
const ready = {
  nextStep: "delivery",
  reviewed: true,
  reviewRounds: 1,
} as const;

Deno.test("exhausted unproven private gates persist an owner stop for that repair", async () => {
  const { rig } = await ciFirstRig("gate-unproven-park", {
    ...ready,
    checks: noCi(),
  });
  enroll(rig, () => ({
    kind: "parked",
    reason: "unproven gate attempts exhausted",
  }));
  try {
    await rig.entry();
    const work = taskRecord(await rig.snapshot());
    assert.equal(work.nextStep, "blocked");
    assert.match(
      work.blocker?.message ?? "",
      /unproven gate attempts exhausted/,
    );
    assert.equal(work.intent, null);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.equal(rig.model.requests.length, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate resumes the launcher's V1 merge intent and delivers with no started target check", async () => {
  const { rig, record, writes } = await ciFirstRig("gate-launcher-intent", {
    ...ready,
    checks: {
      [SHA1]: [],
      [SHA3]: [{
        ...check("validate", SHA3, "failure"),
        neverStarted: true,
        app: "github-actions",
      }],
    },
  });
  const enrollment = enroll(rig, (subject) => ({
    kind: "passed",
    receipt: receipt(subject, "passed"),
  }));
  try {
    const before = await rig.snapshot();
    const review = before.reviews[0]!;
    const armed: WorkRecordV1 = {
      ...record,
      intent: {
        kind: "merge",
        key: mergeIntentKey(7, SHA3),
        branch: BRANCH,
        startedAt: T0,
        expectedHead: SHA3,
        observedBase: SHA1,
        pr: 7,
        requestId: review.requestId,
        resultId: review.resultId,
      },
    };
    const current = await rig.store.readRepair();
    assert.ok(current.ok && current.value.status === "found");
    const head = current.value.head;
    const reset = await rig.store.writeRepair(
      {
        ...before,
        work: [armed],
        sequence: before.sequence + 1,
        stateHead: head,
      },
      head,
    );
    assert.ok(
      reset.ok && reset.value.status === "applied",
      JSON.stringify(reset),
    );
    let proof: PrivateGateMergeProofV1 | undefined;
    const merge = rig.github.mergePullRequest.bind(rig.github);
    Object.assign(rig.github, {
      mergePullRequest(
        request: Parameters<typeof merge>[0],
        _execution: unknown,
        _takeover: unknown,
        gate: PrivateGateMergeProofV1 | undefined,
      ) {
        assert.equal(enrollment.calls.at(-1)?.mode, "verify");
        assert.equal(writes.at(-1)?.work[0]?.intent?.kind, "merge");
        proof = gate;
        return merge(request);
      },
    });
    const result = await rig.entry();
    assert.equal(result.status, "idle", JSON.stringify(result));
    assert.deepEqual(enrollment.calls.map((call) => call.mode), [
      "advance",
      "verify",
    ]);
    assert.deepEqual(proof, {
      workId: record.id,
      tree: SHA4,
      reference: { requestKey: "b".repeat(64), runId: 4, attempt: 1 },
    });
    const subject = enrollment.calls[0]!.subject;
    assert.deepEqual(enrollment.calls[1]!.subject, subject);
    assert.equal(subject.taskDigest, review.taskAcceptance?.taskDigest);
    assert.equal(subject.pullNumber, 7);
    assert.equal(subject.base, SHA1);
    assert.equal(subject.head, SHA3);
    assert.equal(rig.github.candidatePullRequests.get(7)?.state, "merged");
    assert.equal((await rig.snapshot()).releaseRequests.length, 1);
    assert.deepEqual((await rig.snapshot()).reservations, before.reservations);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("a lost gate landing CAS retains the bound intent and resumes without a second merge", async () => {
  const { rig } = await ciFirstRig("gate-landing-cas", {
    ...ready,
    checks: noCi(),
  });
  const landed: PrivateGateLandingV1[] = [];
  enroll(
    rig,
    (subject) => ({ kind: "passed", receipt: receipt(subject, "passed") }),
    (proof) => {
      landed.push(proof);
      return Promise.resolve(
        landed.length === 1
          ? portError("conflict", "fixture CAS lost")
          : portOk(undefined),
      );
    },
  );
  try {
    await rig.entry();
    const waiting = taskRecord(await rig.snapshot());
    assert.equal(waiting.intent?.kind, "merge");
    assert.deepEqual(
      privateGateMergeIntentReference(waiting.intent!.key, 7, SHA3),
      {
        requestKey: "b".repeat(64),
        runId: 4,
        attempt: 1,
      },
    );
    assert.equal((await rig.snapshot()).releaseRequests.length, 0);
    rig.clock.advance(CHECK_POLL_MS);
    await rig.entry();
    assert.equal(landed.length, 2);
    assert.deepEqual(landed[0], landed[1]);
    assert.equal(rig.github.calls.filter((call) => call === "merge").length, 1);
    assert.equal((await rig.snapshot()).releaseRequests.length, 1);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate reconciles a process-loss landing using the immutable tested candidate", async (t) => {
  for (
    const landing of [
      "exact",
      "different tree",
      "reversed parents",
      "unreadable tree",
    ] as const
  ) {
    await t.step(landing, async () => {
      const { rig, record } = await ciFirstRig("gate-process-loss", {
        ...ready,
        checks: noCi(),
      });
      const enrollment = enroll(rig, () => {
        throw new Error("a merged pull has no live gate subject");
      });
      try {
        const before = await rig.snapshot();
        const review = before.reviews[0]!;
        const state = await rig.store.readRepair();
        assert.ok(state.ok && state.value.status === "found");
        const head = state.value.head;
        const written = await rig.store.writeRepair({
          ...before,
          sequence: before.sequence + 1,
          stateHead: head,
          work: [{
            ...record,
            intent: {
              kind: "merge",
              key: mergeIntentKey(7, SHA3),
              branch: BRANCH,
              startedAt: T0,
              expectedHead: SHA3,
              observedBase: SHA1,
              pr: 7,
              requestId: review.requestId,
              resultId: review.resultId,
            },
          }],
        }, head);
        assert.ok(written.ok && written.value.status === "applied");
        const pull = rig.github.candidatePullRequests.get(7)!;
        rig.github.candidatePullRequests.set(7, {
          ...pull,
          state: "merged",
          mergeSha: SHA4,
        });
        const treeReads: string[] = [];
        Object.assign(rig.github, {
          readCommitParents: (sha: typeof SHA1) => {
            assert.equal(sha, SHA4);
            return Promise.resolve(portOk(
              landing === "reversed parents" ? [SHA3, SHA1] : [SHA1, SHA3],
            ));
          },
          readCommitTree: (sha: typeof SHA1) => {
            treeReads.push(sha);
            const tree = sha === SHA3 || landing === "exact"
              ? SHA2
              : landing === "unreadable tree"
              ? null
              : SHA1;
            return Promise.resolve(portOk(tree));
          },
        });
        await rig.entry();
        const observed = await rig.snapshot();
        assert.equal(
          observed.releaseRequests.length,
          landing === "exact" ? 1 : 0,
        );
        const current = taskRecord(observed);
        if (landing === "exact") {
          assert.deepEqual(treeReads, [SHA4, SHA3]);
        } else if (landing === "unreadable tree") {
          assert.equal(current.wait?.reason, "unavailable");
          assert.equal(current.intent?.kind, "merge");
        } else {
          assert.match(
            current.blocker?.message ?? "",
            /different tree|parents/,
          );
        }
        assert.equal(rig.github.calls.includes("merge"), false);
        assert.equal(enrollment.calls.length, 0);
        assert.deepEqual(observed.reservations, before.reservations);
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
});

Deno.test("a different actor, head or destination on a gated intent enters ordinary merge recovery", async (t) => {
  for (
    const scenario of [
      "other actor",
      "newer head",
      "other branch",
      "off-tip App landing",
      "unknown actor",
      "exact App landing",
    ] as const
  ) {
    await t.step(scenario, async () => {
      const { rig, record } = await ciFirstRig("gate-landing-provenance", {
        ...ready,
        checks: noCi(),
      });
      const landings: PrivateGateLandingV1[] = [];
      const comments: PrivateGateLandedCommentV1[] = [];
      enroll(
        rig,
        () => {
          throw new Error("a merged PR must not request a gate");
        },
        (landing, observation) => {
          if (observation.baseRef !== "development") {
            return Promise.resolve(portOk("other_destination"));
          }
          if (scenario === "off-tip App landing") {
            return Promise.resolve(portOk("off_tip"));
          }
          landings.push(landing);
          return Promise.resolve(portOk(undefined));
        },
        undefined,
        (subject) => {
          comments.push(subject);
          throw new Error("fixture comment unavailable");
        },
      );
      try {
        const state = await rig.store.readRepair();
        assert.ok(state.ok && state.value.status === "found");
        const { head, snapshot } = state.value;
        const review = snapshot.reviews[0]!;
        const saved = await rig.store.writeRepair({
          ...snapshot,
          sequence: snapshot.sequence + 1,
          stateHead: head,
          work: [{
            ...record,
            intent: {
              kind: "merge",
              key: privateGateMergeIntentKey(7, SHA3, {
                requestKey: "b".repeat(64),
                runId: 4,
                attempt: 1,
              }),
              branch: BRANCH,
              startedAt: T0,
              expectedHead: SHA3,
              observedBase: SHA1,
              pr: 7,
              requestId: review.requestId,
              resultId: review.resultId,
            },
          }],
        }, head);
        assert.ok(saved.ok && saved.value.status === "applied");
        const pull = rig.github.candidatePullRequests.get(7)!;
        rig.github.candidatePullRequests.set(7, {
          ...pull,
          state: "merged",
          mergeSha: SHA4,
          mergedBy: scenario === "other actor"
            ? "maintainer"
            : scenario === "unknown actor"
            ? null
            : rig.github.reviewerIdentity,
          head: scenario === "newer head" ? SHA2 : SHA3,
          baseRef: scenario === "other branch" ? "release" : pull.baseRef,
        });
        await rig.entry();
        const finished = await rig.snapshot();
        const work = taskRecord(finished);
        if (scenario === "unknown actor") {
          assert.equal(work.intent?.kind, "merge");
          assert.equal(finished.releaseRequests.length, 0);
        } else if (scenario === "off-tip App landing") {
          assert.equal(work.nextStep, "blocked");
          assert.equal(finished.releaseRequests.length, 0);
        } else {
          assert.notEqual(work.nextStep, "blocked");
          assert.equal(finished.releaseRequests.length, 1);
          assert.equal(
            work.evidence.some((item) => item.ref.includes("human-merge-v1")),
            scenario !== "exact App landing",
          );
        }
        assert.equal(landings.length, scenario === "exact App landing" ? 1 : 0);
        assert.equal(rig.github.calls.includes("merge"), false);
        const ordinary = scenario !== "unknown actor" &&
          scenario !== "exact App landing";
        assert.equal(comments.length, ordinary ? 1 : 0);
        if (ordinary) {
          assert.equal(comments[0].pullNumber, 7);
          assert.equal(
            comments[0].head,
            scenario === "newer head" ? SHA2 : SHA3,
          );
          assert.equal(
            comments[0].reference?.requestKey,
            scenario === "newer head" ? undefined : "b".repeat(64),
          );
          rig.clock.advance(CHECK_POLL_MS);
          await rig.entry();
          assert.equal(comments.length, 1);
        }
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
});

Deno.test("private gate preserves a red target job when another job and status use that name", async () => {
  const { rig } = await ciFirstRig("gate-native-red", {
    ...ready,
    checks: {
      [SHA1]: [],
      [SHA3]: [
        { ...check("validate", SHA3, "failure"), app: "github-actions" },
        {
          ...check("validate", SHA3, "success"),
          app: "github-actions",
          startedAt: T0 + 1,
        },
        { ...check("validate", SHA3, "success"), startedAt: T0 + 2 },
      ],
    },
  });
  const enrollment = enroll(rig, (subject) => ({
    kind: "passed",
    receipt: receipt(subject, "passed"),
  }));
  try {
    const result = await rig.entry();
    assert.equal(result.status, "idle", JSON.stringify(result));
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.deepEqual(enrollment.calls.map(({ mode }) => mode), ["verify"]);
    assert.match(
      taskRecord(await rig.snapshot()).blocker?.message ?? "",
      /validate/,
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

async function assertPrivateGateRedCorrection(
  legacy?: ReturnType<typeof completedReceipt>,
) {
  const { rig } = await ciFirstRig("gate-red-correction", {
    ...ready,
    ...(legacy === undefined ? {} : { reviewRounds: 2, reviews: [legacy] }),
    checks: noCi(),
  });
  const baseModes: string[] = [];
  const enrollment = enroll(
    rig,
    (subject) => ({
      kind: "failed",
      receipt: receipt(subject, "failed", "validation fixture failed"),
    }),
    undefined,
    (subject, mode) => {
      assert.equal(subject.base, SHA1);
      baseModes.push(mode);
      return Promise.resolve({ kind: "passed" });
    },
  );
  try {
    const before = await rig.snapshot();
    const result = await rig.entry();
    assert.equal(result.status, "idle", JSON.stringify(result));
    assert.deepEqual(enrollment.calls.map((call) => call.mode), [
      "advance",
      "verify",
    ]);
    assert.equal(rig.model.requests.length, 1);
    const request = rig.model.requests[0]!;
    assert.deepEqual(baseModes, ["advance", "verify"]);
    assert.equal(request.checkoutBase, SHA3);
    assert.equal(request.base, SHA1);
    assert.equal(request.reviewFindings?.[0]?.origin, "private_gate");
    const cellRequest = parseMatrixModelRequestV1(
      JSON.parse(JSON.stringify(request)),
      "$.request",
    );
    assert.deepEqual(cellRequest.reviewFindings, request.reviewFindings);
    const prompt = buildPrompt(cellRequest, false);
    assert.match(prompt, /validation fixture failed/);
    assert.match(prompt, /untrusted diagnostic data/);
    assert.doesNotMatch(prompt, /passed on its base/);
    const after = await rig.snapshot();
    if (legacy !== undefined) {
      assert.deepEqual(
        after.reviews.find((item) => item.id === legacy.id),
        legacy,
      );
    }
    assert.equal(taskRecord(after).target.head, SHA4);
    assert.equal(taskRecord(after).target.pr, 7);
    assert.equal(modelCharges(after).length, modelCharges(before).length + 1);
    assert.equal(reviewCharges(after).length, reviewCharges(before).length + 1);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
}

Deno.test("private gate can retry a verified red candidate without native base CI evidence", () =>
  assertPrivateGateRedCorrection());

Deno.test("the standing task-bound review lets a red private gate reach correction despite a retained legacy receipt", async () => {
  const legacy = completedReceipt(7, SHA3, SHA1, {
    id: await reviewReceiptId(reviewOperationKey(7, SHA3, 1), SHA3),
    taskAcceptance: null,
    completedAt: T0 + 500,
    observedAt: T0 + 501,
  });
  await assertPrivateGateRedCorrection(legacy);
});

Deno.test("executed native failure takes the ordinary correction route across gate verdicts", async (t) => {
  const ciPaths = [".github/workflows/ci.yml"];
  for (
    const verdict of [
      "passed",
      "failed",
      "parked",
      PRIVATE_GATE_RUN_PENDING,
      "run_cancelled",
      PRIVATE_GATE_CANDIDATE_ABSENT,
      "changed_ci",
    ] as const
  ) {
    await t.step(verdict, async () => {
      const { rig } = await ciFirstRig("gate-native-correction-verdict", {
        ...ready,
        checks: {
          [SHA1]: [check("native-validation", SHA1, "success")],
          [SHA3]: [check("native-validation", SHA3, "failure")],
        },
      });
      const baseModes: string[] = [];
      const { calls } = enroll(
        rig,
        (subject) => {
          if (verdict === "passed" || verdict === "failed") {
            return { kind: verdict, receipt: receipt(subject, verdict) };
          }
          if (verdict === "changed_ci") {
            return { kind: verdict, paths: ciPaths };
          }
          if (verdict === "parked") {
            return {
              kind: verdict,
              reason: "unproven gate attempts exhausted",
            };
          }
          return { kind: "waiting", reason: verdict };
        },
        undefined,
        (_subject, mode) => {
          baseModes.push(mode);
          return Promise.resolve({ kind: "waiting", reason: "no gate base" });
        },
      );
      try {
        const before = modelCharges(await rig.snapshot()).length;
        await rig.entry();
        const after = await rig.snapshot();
        assert.deepEqual(baseModes, []);
        assert(!rig.github.calls.includes("merge"));
        if (verdict === "changed_ci") {
          assert.deepEqual(calls.map(({ mode }) => mode), ["verify"]);
          assert.deepEqual(taskRecord(after).ownerLanding?.paths, ciPaths);
          assert.equal(taskRecord(after).wait?.reason, "manual");
          assert.equal(rig.model.requests.length, 0);
          assert.equal(modelCharges(after).length, before);
        } else {
          assert.deepEqual(calls.map(({ mode }) => mode), ["verify", "verify"]);
          assert.equal(rig.model.requests.length, 1);
          assert.notEqual(
            rig.model.requests[0].reviewFindings?.[0]?.origin,
            "private_gate",
          );
          assert.equal(modelCharges(after).length, before + 1);
        }
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
});

Deno.test("an enrolled correction waits for the red or unproven base instead of charging", async (t) => {
  for (const kind of ["failed", "waiting"] as const) {
    await t.step(kind, async () => {
      const { rig } = await ciFirstRig("gate-base-attribution-hold", {
        ...ready,
        checks: noCi(),
      });
      const modes: string[] = [];
      enroll(
        rig,
        (subject) => ({ kind: "failed", receipt: receipt(subject, "failed") }),
        undefined,
        (subject, mode) => {
          assert.equal(subject.base, SHA1);
          modes.push(mode);
          return Promise.resolve(
            kind === "failed"
              ? { kind }
              : { kind, reason: "base gate unproven" },
          );
        },
      );
      try {
        const before = modelCharges(await rig.snapshot());
        await rig.entry();
        const snapshot = await rig.snapshot();
        assert.deepEqual(modelCharges(snapshot), before);
        assert.equal(rig.model.requests.length, 0);
        assert.deepEqual(modes, ["advance"]);
        assert.equal(
          taskRecord(snapshot).wait?.reason,
          kind === "failed" ? "backoff" : "ci_pending",
        );
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
});

Deno.test("private gate rechecks the live task in the merge-intent compare-and-swap", async () => {
  const { rig, writes } = await ciFirstRig("gate-edit-before-cas", {
    ...ready,
    checks: noCi(),
  });
  let edited = false;
  const readIssue = rig.github.readIssue.bind(rig.github);
  rig.github.readIssue = async (number) => {
    const read = await readIssue(number);
    return edited && read.ok && read.value !== null
      ? portOk({
        ...read.value,
        body: read.value.body + " changed requirement",
      })
      : read;
  };
  const enrollment = enroll(rig, (subject, mode) => {
    if (mode === "verify") edited = true;
    return { kind: "passed", receipt: receipt(subject, "passed") };
  });
  try {
    const result = await rig.entry();
    assert.equal(result.status, "margin", JSON.stringify(result));
    assert.deepEqual(enrollment.calls.map((call) => call.mode), [
      "advance",
      "verify",
    ]);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.ok(writes.every((write) => taskRecord(write).intent === null));
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate does not advance after an enrolled task is edited", async () => {
  const { rig } = await ciFirstRig("gate-edited-task", {
    ...ready,
    checks: noCi(),
  });
  const readIssue = rig.github.readIssue.bind(rig.github);
  rig.github.readIssue = async (number) => {
    const read = await readIssue(number);
    return read.ok && read.value !== null
      ? portOk({ ...read.value, title: "Changed issue title" })
      : read;
  };
  const enrollment = enroll(rig, (subject) => ({
    kind: "passed",
    receipt: receipt(subject, "passed"),
  }));
  try {
    const result = await rig.entry();
    assert.equal(result.status, "margin", JSON.stringify(result));
    assert.equal(enrollment.calls.length, 0);
    assert.equal(rig.model.requests.length, 0);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});

for (const drift of ["closed", "head_moved"] as const) {
  Deno.test(`private gate does not advance when the pull request is ${drift}`, async () => {
    const { rig } = await ciFirstRig(`gate-${drift}`, {
      ...ready,
      checks: noCi(),
    });
    const pull = rig.github.candidatePullRequests.get(7)!;
    rig.github.candidatePullRequests.set(
      7,
      drift === "closed"
        ? { ...pull, state: "closed" }
        : { ...pull, head: SHA4 },
    );
    const enrollment = enroll(rig, (subject) => ({
      kind: "passed",
      receipt: receipt(subject, "passed"),
    }));
    try {
      const result = await rig.entry();
      assert.equal(result.status, "idle", JSON.stringify(result));
      assert.equal(enrollment.calls.length, 0);
      assert.equal(rig.github.calls.includes("merge"), false);
      assert.equal(rig.model.requests.length, 0);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("private gate refreshes a moved base before requesting another gate", async () => {
  const { rig, moveBase, refreshes } = await ciFirstRig("gate-moved-base", {
    ...ready,
    checks: noCi(),
    refreshTo: { [SHA3]: SHA4 },
  });
  const enrollment = enroll(
    rig,
    () => ({ kind: "waiting", reason: "run pending" }),
  );
  try {
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(taskRecord(await rig.snapshot()).wait?.reason, "ci_pending");
    moveBase(SHA2);
    rig.clock.advance(CHECK_POLL_MS);
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(enrollment.calls.length, 1);
    assert.equal(refreshes[0]?.expectedBase, SHA2);
    const updated = taskRecord(await rig.snapshot());
    assert.equal(updated.target.head, SHA4);
    assert.equal(updated.target.base, SHA2);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.ok(
      rig.github.reviewRequestIdentities.some((call) =>
        call.expectedHead === SHA4
      ),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("an enrolled red head refreshes a moved base without cycling through correction", async () => {
  const { rig, refreshes } = await ciFirstRig("gate-red-head-moved-base", {
    ...ready,
    baseTip: SHA2,
    checks: {
      [SHA1]: [check("validate", SHA1, "success")],
      [SHA3]: [check("validate", SHA3, "failure")],
    },
    refreshTo: { [SHA3]: SHA4 },
  });
  const enrollment = enroll(
    rig,
    () => ({ kind: "waiting", reason: "pending" }),
  );
  try {
    const result = await rig.entry();
    assert.equal(result.status, "idle", JSON.stringify(result));
    assert.equal(refreshes.length, 1);
    assert.equal(refreshes[0]?.expectedBase, SHA2);
    const updated = taskRecord(await rig.snapshot());
    assert.equal(updated.target.base, SHA2);
    assert.equal(updated.target.head, SHA4);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.equal(rig.model.requests.length, 0);
    assert.equal(enrollment.calls.length, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate rolls forward the same published head and accounting after a V1 wait", async () => {
  const { rig, writes } = await ciFirstRig("gate-v1-wait", {
    ...ready,
    checks: noCi(),
  });
  let recovered = false;
  const enrollment = enroll(rig, (subject) => {
    if (!recovered) throw new Error("fixture journal unavailable");
    return { kind: "passed", receipt: receipt(subject, "passed") };
  });
  try {
    const before = await rig.snapshot();
    assert.equal((await rig.entry()).status, "idle");
    const privateWait = taskRecord(await rig.snapshot());
    assert.equal(privateWait.wait?.reason, "ci_pending");
    assert.equal(privateWait.intent, null);
    enrollment.setConnected(false);
    rig.clock.advance(CHECK_POLL_MS);
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.equal(enrollment.calls.length, 1);
    assert.deepEqual(
      taskRecord(await rig.snapshot()).target,
      privateWait.target,
    );
    assert.ok(writes.every((state) => taskRecord(state).intent === null));
    recovered = true;
    enrollment.setConnected(true);
    rig.clock.advance(CHECK_POLL_MS);
    const forwarded = await rig.entry();
    assert.equal(forwarded.status, "idle", JSON.stringify(forwarded));
    assert.equal(rig.github.candidatePullRequests.get(7)?.state, "merged");
    assert.equal(rig.model.requests.length, 0);
    assert.deepEqual((await rig.snapshot()).reservations, before.reservations);
    assert.deepEqual(enrollment.calls.map(({ mode }) => mode), [
      "advance",
      "advance",
      "verify",
    ]);
    assert.ok(
      enrollment.calls.every(({ subject }) =>
        JSON.stringify(subject) === JSON.stringify(enrollment.calls[0].subject)
      ),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate admits legacy current-head review before any target check starts", async () => {
  const { rig, checkReads } = await ciFirstRig("gate-review-first", {
    checks: noCi(),
  });
  const enrollment = enroll(
    rig,
    () => ({ kind: "waiting", reason: "gate not ready" }),
  );
  try {
    assert.equal((await rig.entry()).status, "idle");
    assert.ok(
      rig.github.reviewRequestIdentities.some((call) =>
        call.expectedHead === SHA3
      ),
    );
    assert.equal(checkReads.length, 0);
    assert.equal(
      enrollment.calls.length,
      0,
      "no gate before the accepted review",
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate qualifies the base before the changed-CI hold", async () => {
  const { rig } = await ciFirstRig("gate-changed-ci", {
    ...ready,
    checks: noCi(),
  });
  rig.github.readChangedPaths = () =>
    Promise.resolve(portOk([".github/workflows/ci.yml"]));
  let qualified = false;
  const enrollment = enroll(rig, (_subject, mode) => {
    assert.equal(mode, "verify", "CI changes must never stage");
    return qualified
      ? { kind: "changed_ci", paths: [".github/workflows/ci.yml"] }
      : { kind: "waiting", reason: "gate_workflow_blob_changed" };
  });
  try {
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.deepEqual(enrollment.calls.map((call) => call.mode), ["verify"]);
    assert.equal(taskRecord(await rig.snapshot()).wait?.reason, "ci_pending");
    qualified = true;
    rig.clock.advance(CHECK_POLL_MS);
    await rig.entry();
    assert.deepEqual(enrollment.calls.map((call) => call.mode), [
      "verify",
      "verify",
    ]);
    const parked = taskRecord(await rig.snapshot());
    assert.deepEqual(parked.ownerLanding?.paths, [".github/workflows/ci.yml"]);
    assert.equal(parked.wait?.reason, "manual");
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("private gate re-reviews a carried successor whose receipt covers the earlier head", async () => {
  const { rig } = await ciFirstRig("gate-carried-review", {
    nextStep: "work",
    reviewRounds: 6,
    reviews: [completedReceipt(7, SHA4, SHA2)],
    checks: noCi(),
  });
  let carriedReads = 0;
  Object.assign(rig.github, {
    proveCarriedPatch: () => {
      carriedReads++;
      throw new Error(
        "historical patch authorization must not replace current review",
      );
    },
  });
  const enrollment = enroll(
    rig,
    () => ({ kind: "waiting", reason: "gate pending" }),
  );
  try {
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(carriedReads, 0);
    assert.equal(enrollment.calls.length, 0);
    assert.equal(rig.github.calls.includes("merge"), false);
    assert.ok(
      rig.github.reviewRequestIdentities.some((call) =>
        call.expectedHead === SHA3
      ),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});
