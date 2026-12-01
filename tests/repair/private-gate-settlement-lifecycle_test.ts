import assert from "node:assert/strict";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateEnrollmentV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  type PrivateGatePlanV1,
  privateGateRef,
  type PrivateGateRemoteV1,
  privateGateRequestForGeneration,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
  type PrivateGateStateV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import {
  CHECK_POLL_MS,
  REVIEW_BOUND_MS,
} from "../../src/repair/loop-bounds.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import {
  makeRemoteCtx,
  REPO,
  SHA1,
  SHA2,
  SHA3,
  T0,
  testGitEnv,
} from "../state/helpers.ts";
import {
  check,
  ciFirstRig,
  modelCharges,
  SHA4,
  taskRecord,
} from "./ci-first-rig.ts";
import { makeRig, seededSnapshot } from "./loop-rig.ts";

const enrollment = {
  target: { fullName: `${REPO.owner}/${REPO.name}`, id: 8 },
  gate: { fullName: "example-org/ci-gate", id: 9 },
  workflowPath: ".github/workflows/ci.yml",
  workflowBlob: SHA1,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  expectedJobs: ["validate"],
  ciPaths: [],
} satisfies PrivateGateEnrollmentV1;

async function plannedRequest(
  subject: PrivateGateSubjectV1,
  kind: "candidate" | "base",
  configured = enrollment,
): Promise<PrivateGatePlanV1> {
  const workflow = {
    target: configured.target,
    gate: configured.gate,
    workflowPath: configured.workflowPath,
    workflowBlob: configured.workflowBlob,
    workflowId: 3,
    event: configured.event,
    expectedJobs: configured.expectedJobs,
  };
  const binding: PrivateGateExecutionBindingV1 = kind === "base"
    ? {
      ...workflow,
      kind,
      base: subject.base,
      baseRef: subject.baseRef,
      tree: SHA2,
    }
    : { ...workflow, ...subject, tree: SHA4 };
  const key = await privateGateKey(binding);
  return {
    request: {
      version: 1,
      key,
      ref: privateGateRef(key),
      commit: SHA2,
      binding,
    },
    defaultTip: { branch: "main", commit: SHA1 },
    ...(kind === "base" ? { subject } : {}),
  };
}

async function seedSentRun(
  store: GitPrivateGateStore,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  subject: PrivateGateSubjectV1,
  run: PrivateGateRunV1 | null,
  at: number,
) {
  const initial: PrivateGateStateV1<PrivateGateExecutionBindingV1> = {
    version: 1,
    request,
    requestedAt: at,
    sends: [],
    canonical: null,
    duplicates: [],
    receipt: null,
    ...(request.binding.kind === "base"
      ? { attributionWorkId: subject.workId }
      : {}),
  };
  assert.deepEqual(
    await store.write(null, initial),
    portOk("applied"),
  );
  const saved = await store.read(request.key);
  assert.ok(saved.ok && saved.value.revision !== null);
  assert.deepEqual(
    await store.write(saved.value.revision, {
      ...initial,
      sends: [{ passId: "initial", at, runId: run?.id ?? null }],
    }),
    portOk("applied"),
  );
}

async function settleHistoricalJournal(exhaustDeadline: boolean) {
  const rig = await makeRig("gate-pass-journal", {
    github: { openIssues: [] },
    summaries: false,
  });
  try {
    const empty = await rig.store.writeRepair(seededSnapshot([]), null);
    assert.ok(empty.ok && empty.value.status === "applied");
    const store = new GitPrivateGateStore({
      scratchDir: `${rig.ctx.tmp}/gate-journal`,
      remoteUrl: rig.ctx.remoteUrl,
    });
    const subject = {
      workId: "issue-41",
      pullNumber: 71,
      issueNumber: 41,
      taskDigest: "c".repeat(64),
      base: SHA1,
      head: SHA3,
      baseRef: "development",
      headRef: "sentinel/repair/issue-41",
    };
    const requests = [
      (await plannedRequest(subject, "candidate")).request,
      (await plannedRequest(subject, "base")).request,
    ];
    const ordered = [...requests].sort((a, b) => a.key.localeCompare(b.key));
    const runs = new Map<string, PrivateGateRunV1>();
    for (const [index, request] of requests.entries()) {
      const run = { id: 31 + index, runNumber: 1 + index, attempt: 2 };
      runs.set(request.key, run);
      await seedSentRun(store, request, subject, run, T0);
    }
    const observed: string[] = [];
    let intake = 0;
    rig.github.listOpenIssues = async () => {
      intake++;
      for (const request of requests) {
        const read = await store.read(request.key);
        assert.ok(read.ok && read.value.value?.receipt);
      }
      return portOk([]);
    };
    const remote: PrivateGateRemoteV1 = {
      checkEnrollment: () =>
        assert.fail("historical settlement is not live admission"),
      stageState: () =>
        assert.fail("historical settlement does not inspect staging"),
      dispatch: () => assert.fail("historical settlement does not dispatch"),
      listRuns: () => Promise.resolve(portOk([])),
      readRun: (request, id) => {
        const run = runs.get(request.key);
        assert.equal(id, run?.id);
        observed.push(request.key);
        return Promise.resolve(portOk(run!));
      },
      verify: (request, run) => {
        assert.equal(request.binding.workflowBlob, enrollment.workflowBlob);
        if (exhaustDeadline && observed.length === 1) {
          rig.clock.advance(2 * 60_000);
          return Promise.resolve({ kind: "waiting", reason: "run_pending" });
        }
        const outcome = request.binding.kind === "base" ? "failed" : "passed";
        return Promise.resolve({
          kind: outcome,
          receipt: {
            version: 1,
            request,
            run,
            outcome,
            jobs: [{
              id: run.id,
              name: "validate",
              runnerId: 8,
              conclusion: outcome === "passed" ? "success" : "failure",
            }],
            url: privateGateRunUrl(request, run),
          },
        });
      },
      publishComment: () =>
        assert.fail("historical settlement does not publish"),
    };
    const pass = (id: string) => {
      const privateGate = createPrivateGateController({
        enrollment: { ...enrollment, workflowBlob: SHA3 },
        store,
        remote,
        clock: rig.clock,
        pass: { id, startedAt: rig.clock.now() },
        validate: () =>
          assert.fail("historical settlement does not validate a live PR"),
        git: {
          prepare: () => assert.fail("historical settlement does not prepare"),
          stage: () => assert.fail("historical settlement does not stage"),
        },
      });
      Object.assign(rig.github, { privateGate });
      return rig.entry(6 * 60_000);
    };
    const result = await pass("first");
    if (exhaustDeadline) {
      assert.deepEqual(observed, [ordered[0].key]);
      assert.equal(intake, 0);
      assert.equal(result.status, "margin");
      assert.match(result.detail, new RegExp(ordered[1].key));
      const next = await pass("second");
      assert.equal(next.status, "idle");
      assert.deepEqual(observed, [
        ordered[0].key,
        ordered[1].key,
        ordered[0].key,
      ]);
    } else {
      assert.deepEqual(observed, ordered.map((request) => request.key));
      assert.equal(result.status, "idle");
    }
    assert.equal(intake, 1);
    assert.deepEqual((await rig.snapshot()).work, []);
    for (const request of requests) {
      const read = await store.read(request.key);
      assert.ok(read.ok && read.value.value?.receipt);
      assert.deepEqual(read.value.value.receipt.request, request);
      assert.deepEqual(read.value.value.receipt.run, runs.get(request.key));
    }
    assert.deepEqual(
      await store.readCandidate(enrollment.target.id, subject.baseRef),
      portOk({ value: null, revision: null }),
    );
  } finally {
    await rig.ctx.cleanup();
  }
}

Deno.test("trusted repair settles historical candidate and base before intake with no work rows", () =>
  settleHistoricalJournal(false));

Deno.test("trusted repair resumes the first unvisited gate request after a deadline and restart", () =>
  settleHistoricalJournal(true));

Deno.test("trusted repair recovers only a current dispatch-capable request before intake", async (t) => {
  for (const native of ["success", "failure"] as const) {
    await t.step(native, async () => {
      const { rig, record } = await ciFirstRig("gate-journal-recovery", {
        nextStep: "delivery",
        reviewed: true,
        reviewRounds: 1,
        checks: {
          [SHA1]: [check("native-validation", SHA1, "success")],
          [SHA3]: [check("native-validation", SHA3, native)],
        },
      });
      try {
        const store = new GitPrivateGateStore({
          scratchDir: `${rig.ctx.tmp}/gate-journal`,
          remoteUrl: rig.ctx.remoteUrl,
        });
        const digest = (await rig.snapshot()).reviews[0].taskAcceptance
          ?.taskDigest;
        assert.ok(digest);
        for (const [number, pull] of rig.github.candidatePullRequests) {
          rig.github.candidatePullRequests.set(number, {
            ...pull,
            author: rig.github.reviewerIdentity,
          });
        }
        Object.assign(rig.github, {
          publicationIdentity: rig.github.reviewerIdentity,
        });
        const subject: PrivateGateSubjectV1 = {
          workId: record.id,
          issueNumber: record.related.issueNumber!,
          pullNumber: record.target.pr!,
          taskDigest: digest,
          base: record.target.base!,
          head: record.target.head!,
          baseRef: "development",
          headRef: record.target.branch!,
        };
        const plan = await plannedRequest(subject, "candidate");
        const at = rig.clock.now();
        await seedSentRun(
          store,
          plan.request,
          subject,
          null,
          at - REVIEW_BOUND_MS,
        );
        const posts: string[] = [];
        let beforeIntake = false;
        rig.github.listOpenIssues = async () => {
          const saved = await store.read(plan.request.key);
          assert.ok(saved.ok && saved.value.value);
          assert.equal(
            saved.value.value.sends.length,
            native === "success" ? 2 : 1,
          );
          assert.equal(
            saved.value.value.unproven?.reason,
            native === "failure" ? "dispatch_unobservable" : undefined,
          );
          beforeIntake = true;
          return portOk([]);
        };
        Object.assign(rig.github, {
          privateGate: createPrivateGateController({
            enrollment,
            store,
            clock: rig.clock,
            pass: { id: "recovery", startedAt: at },
            validate: () => Promise.resolve(portOk(undefined)),
            git: {
              prepare: () => Promise.resolve(portOk(plan)),
              stage: (_enrollment, _plan, authorize) => authorize(),
            },
            remote: {
              checkEnrollment: () => Promise.resolve(portOk({ workflowId: 3 })),
              stageState: () => Promise.resolve(portOk("exact")),
              listRuns: () => Promise.resolve(portOk([])),
              dispatch: async (request, authorize) => {
                assert.ok((await authorize()).ok);
                posts.push(request.ref);
                return portError("unavailable", "fixture lost POST response");
              },
              readRun: () => assert.fail("no acknowledged run"),
              verify: () => assert.fail("no visible run"),
              publishComment: () => assert.fail(),
            },
          }),
        });
        await rig.entry();
        assert.equal(beforeIntake, true);
        assert.deepEqual(posts, native === "success" ? [plan.request.ref] : []);
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
});

Deno.test("repair settles existing gate runs and follows ordinary native correction", async () => {
  const { rig, record } = await ciFirstRig("gate-settlement-before-native", {
    nextStep: "delivery",
    reviewed: true,
    reviewRounds: 1,
    checks: {
      [SHA1]: [check("native-validation", SHA1, "success")],
      [SHA3]: [check("native-validation", SHA3, "failure")],
    },
  });
  try {
    for (const [number, pull] of rig.github.candidatePullRequests) {
      rig.github.candidatePullRequests.set(number, {
        ...pull,
        author: rig.github.reviewerIdentity,
      });
    }
    Object.assign(rig.github, {
      publicationIdentity: rig.github.reviewerIdentity,
    });
    const store = new GitPrivateGateStore({
      scratchDir: `${rig.ctx.tmp}/gate-journal`,
      remoteUrl: rig.ctx.remoteUrl,
    });
    const { issueNumber } = record.related;
    assert.ok(
      issueNumber !== null && record.target.pr !== null &&
        record.target.base !== null && record.target.head !== null &&
        record.target.branch !== null,
    );
    const review = (await rig.snapshot()).reviews[0];
    const digest = review.taskAcceptance?.taskDigest;
    assert.ok(digest);
    const subject: PrivateGateSubjectV1 = {
      workId: record.id,
      issueNumber,
      pullNumber: record.target.pr,
      base: record.target.base,
      baseRef: "development",
      head: record.target.head,
      headRef: record.target.branch,
      taskDigest: digest,
    };
    const candidate = (await plannedRequest(subject, "candidate")).request;
    const base = (await plannedRequest(subject, "base")).request;
    const candidateRun = { id: 31, runNumber: 1, attempt: 1 };
    const baseRun = { id: 32, runNumber: 2, attempt: 1 };
    const runs = new Map([[candidate.key, candidateRun], [base.key, baseRun]]);
    const at = rig.clock.now();
    await seedSentRun(store, candidate, subject, candidateRun, at);
    await seedSentRun(store, base, subject, baseRun, at);

    let basePassed = false;
    let dispatches = 0;
    const observed: string[] = [];
    const remote: PrivateGateRemoteV1 = {
      checkEnrollment: () => Promise.resolve(portOk({ workflowId: 3 })),
      stageState: () => Promise.resolve(portOk("exact")),
      dispatch: () => {
        dispatches++;
        return Promise.resolve(portError("unavailable", "unexpected dispatch"));
      },
      listRuns: (request) => {
        const run = runs.get(request.key);
        return Promise.resolve(portOk(run === undefined ? [] : [run]));
      },
      readRun: (request, id) => {
        const run = runs.get(request.key);
        assert.equal(run?.id, id);
        return Promise.resolve(portOk(run!));
      },
      verify: (request, run) => {
        assert.equal(runs.get(request.key)?.id, run.id);
        const isBase = request.binding.kind === "base";
        observed.push(isBase ? "verify-base" : "verify-candidate");
        if (isBase && !basePassed) {
          return Promise.resolve({
            kind: "waiting",
            reason: "run_pending",
          });
        }
        const outcome = isBase ? "passed" : "failed";
        return Promise.resolve({
          kind: outcome,
          receipt: {
            version: 1,
            request,
            run,
            outcome,
            jobs: [{
              id: run.id + 100,
              name: "validate",
              runnerId: 8,
              conclusion: isBase ? "success" : "failure",
            }],
            url: privateGateRunUrl(request, run),
          },
        });
      },
      publishComment: (receipt) => {
        assert.equal(receipt.request.key, candidate.key);
        assert.equal(receipt.outcome, "failed");
        observed.push("comment");
        return Promise.resolve(portOk(undefined));
      },
    };
    const gate = createPrivateGateController({
      enrollment,
      store,
      clock: rig.clock,
      pass: { id: "settle", startedAt: at },
      remote,
      validate: () => Promise.resolve(portOk(undefined)),
      git: {
        prepare: async (_enrollment, current, _workflow, kind) =>
          current.head === subject.head
            ? portOk(await plannedRequest(current, kind ?? "candidate"))
            : portError(
              "unavailable",
              "fixture has only the initial candidate",
            ),
        stage: () => assert.fail("settlement must not stage"),
      },
    });
    Object.defineProperty(rig.github, "privateGate", { value: gate });
    assert.deepEqual(await gate.evaluate(subject, "verify"), {
      kind: "waiting",
      reason: "private gate result awaits durable settlement",
    });
    const owner = await store.readCandidate(
      enrollment.target.id,
      subject.baseRef,
    );
    assert.ok(owner.ok && owner.value.value?.request.key === candidate.key);
    const before = await rig.snapshot();
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(rig.model.requests.length, 1);
    assert.notEqual(
      rig.model.requests[0].reviewFindings?.[0]?.origin,
      "private_gate",
    );
    assert.equal(
      modelCharges(await rig.snapshot()).length,
      modelCharges(before).length + 1,
    );
    const saved = await store.read(candidate.key);
    assert.ok(saved.ok && saved.value.value?.receipt?.outcome === "failed");
    assert.deepEqual(await gate.candidateOwner(subject.baseRef), portOk(null));
    assert.equal(observed.filter((step) => step === "verify-base").length, 1);
    assert.ok(observed.indexOf("verify-base") < observed.indexOf("comment"));
    assert.equal(observed.filter((step) => step === "comment").length, 1);
    const pending = await store.read(base.key);
    assert.ok(pending.ok && pending.value.value?.receipt === null);
    assert.equal(pending.value.value.sends.length, 1);
    assert.equal(dispatches, 0);

    basePassed = true;
    rig.clock.advance(CHECK_POLL_MS);
    assert.equal((await rig.entry()).status, "idle");
    assert.equal(rig.model.requests.length, 1);
    assert.equal(observed.filter((step) => step === "comment").length, 1);
    const settled = await store.read(base.key);
    assert.ok(settled.ok && settled.value.value?.receipt?.outcome === "passed");
    assert.equal(settled.value.value.sends.length, 1);
    assert.equal(dispatches, 0);
    assert.equal(
      modelCharges(await rig.snapshot()).length,
      modelCharges(before).length + 1,
    );
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("a terminal candidate frees the lane for a changed workflow before landing", async () => {
  const root = await Deno.makeTempDir({
    prefix: "gate-workflow-supersession-",
  });
  try {
    const repository = await makeRemoteCtx(root, testGitEnv(root));
    const store = new GitPrivateGateStore({
      scratchDir: `${root}/journal`,
      remoteUrl: repository.remoteUrl,
    });
    const subject: PrivateGateSubjectV1 = {
      workId: "issue-19",
      pullNumber: 71,
      issueNumber: 19,
      taskDigest: "c".repeat(64),
      base: SHA1,
      head: SHA3,
      baseRef: "development",
      headRef: "sentinel/repair/issue-19",
    };
    const nextEnrollment = { ...enrollment, workflowBlob: SHA3 };
    const previousPlan = await plannedRequest(subject, "candidate");
    const previous = previousPlan.request;
    const next = await plannedRequest(subject, "candidate", nextEnrollment);
    assert.notEqual(previous.key, next.request.key);
    const replacement = await privateGateRequestForGeneration(next.request, 1);
    const oldRun = { id: 31, runNumber: 1, attempt: 1 };
    await seedSentRun(store, previous, subject, oldRun, T0);
    const effects: string[] = [];
    let finished = false;
    const staged = new Set([previous.ref]);
    const readPrior = async () => {
      const read = await store.read(previous.key);
      assert.ok(read.ok && read.value.value !== null);
      return read.value.value;
    };
    const remote: PrivateGateRemoteV1 = {
      checkEnrollment: () => Promise.resolve(portOk({ workflowId: 3 })),
      stageState: (request) =>
        Promise.resolve(portOk(staged.has(request.ref) ? "exact" : "absent")),
      dispatch: async (request, authorize) => {
        assert.deepEqual(request, replacement);
        assert.ok((await authorize()).ok);
        effects.push("dispatch replacement");
        return portOk(32);
      },
      listRuns: (request) =>
        Promise.resolve(portOk(request.key === previous.key ? [oldRun] : [])),
      readRun: (request, id) => {
        assert.equal(request.key, previous.key);
        assert.equal(id, oldRun.id);
        return Promise.resolve(portOk(oldRun));
      },
      verify: (request, run) => {
        assert.deepEqual(request, previous);
        assert.deepEqual(run, oldRun);
        if (!finished) {
          return Promise.resolve({
            kind: "waiting",
            reason: "previous run in progress",
          });
        }
        return Promise.resolve({
          kind: "passed",
          receipt: {
            version: 1,
            request,
            run,
            outcome: "passed",
            jobs: [{
              id: 34,
              name: "validate",
              runnerId: 8,
              conclusion: "success",
            }],
            url: privateGateRunUrl(request, run),
          },
        });
      },
      publishComment: (receipt) => {
        assert.equal(receipt.request.key, previous.key);
        assert.equal(receipt.outcome, "passed");
        effects.push("settle previous comment");
        return Promise.resolve(portOk(undefined));
      },
    };
    const connect = (
      settings: PrivateGateEnrollmentV1,
      prepared: PrivateGatePlanV1,
      passId: string,
    ) =>
      createPrivateGateController({
        enrollment: settings,
        store,
        clock: { now: () => T0 + 1 },
        pass: { id: passId, startedAt: T0 + 1 },
        remote,
        validate: () => Promise.resolve(portOk(undefined)),
        git: {
          prepare: () => Promise.resolve(portOk(prepared)),
          stage: async (_enrollment, plan, authorize) => {
            assert.deepEqual(plan.request, replacement);
            assert.ok((await authorize()).ok);
            const old = await readPrior();
            assert.equal(old.receipt?.request.key, previous.key);
            assert.equal(old.landing, undefined);
            effects.push("stage replacement");
            staged.add(plan.request.ref);
            return portOk(undefined);
          },
        },
      });
    const same = await connect(enrollment, previousPlan, "observe").evaluate(
      subject,
      "advance",
    );
    assert.deepEqual(same, {
      kind: "waiting",
      reason: "previous run in progress",
    });
    const before = await store.readCandidate(
      enrollment.target.id,
      subject.baseRef,
    );
    assert.ok(before.ok && before.value.value?.request.key === previous.key);
    const gate = connect(nextEnrollment, next, "occupied");
    assert.equal((await gate.evaluate(subject, "advance")).kind, "waiting");
    assert.deepEqual(effects, []);
    assert.equal((await readPrior()).receipt, null);
    finished = true;
    const settling = connect(enrollment, previousPlan, "settle-old");
    assert.equal((await settling.settleCandidate(subject)).kind, "passed");
    assert.deepEqual(
      await settling.candidateOwner(subject.baseRef),
      portOk(null),
    );
    await connect(nextEnrollment, next, "replacement").evaluate(
      subject,
      "advance",
    );
    assert.deepEqual(effects, [
      "settle previous comment",
      "stage replacement",
      "dispatch replacement",
    ]);
    const old = await readPrior();
    assert.equal(old.landing, undefined);
    assert.equal(old.receipt?.outcome, "passed");
    const current = await store.readCandidate(
      enrollment.target.id,
      subject.baseRef,
    );
    assert.ok(
      current.ok && current.value.value?.request.key === replacement.key,
    );
    assert.equal(current.value.value.sends[0]?.runId, 32);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a saved verdict retries its failed comment while open and still merges", async () => {
  const { rig, record } = await ciFirstRig("gate-merge-comment-outage", {
    nextStep: "delivery",
    reviewed: true,
    reviewRounds: 1,
    checks: { [SHA1]: [], [SHA3]: [] },
  });
  try {
    const nativeReview = (await rig.snapshot()).reviews[0];
    const taskDigest = nativeReview.taskAcceptance?.taskDigest;
    const { pr, branch, head, base } = record.target;
    const issue = record.related.issueNumber;
    assert(taskDigest && pr && branch && head && base && issue);
    const subject: PrivateGateSubjectV1 = {
      workId: record.id,
      pullNumber: pr,
      issueNumber: issue,
      taskDigest,
      base,
      head,
      baseRef: "development",
      headRef: branch,
    };
    const planned = await plannedRequest(subject, "candidate");
    const run = { id: 71, runNumber: 1, attempt: 1 };
    const store = new GitPrivateGateStore({
      scratchDir: rig.ctx.tmp + "/gate-comment-outage",
      remoteUrl: rig.ctx.remoteUrl,
    });
    await seedSentRun(store, planned.request, subject, run, rig.clock.now());
    const attempts: string[] = [];
    const remote: PrivateGateRemoteV1 = {
      checkEnrollment: () => Promise.resolve(portOk({ workflowId: 3 })),
      stageState: () => assert.fail("a saved run has no staging work"),
      dispatch: () => assert.fail("a saved run has no dispatch"),
      listRuns: () => Promise.resolve(portOk([run])),
      readRun: () => Promise.resolve(portOk(run)),
      verify: (request, selected) =>
        Promise.resolve({
          kind: "passed",
          receipt: {
            version: 1,
            request,
            run: selected,
            outcome: "passed",
            jobs: [{
              id: 10,
              name: "validate",
              runnerId: 8,
              conclusion: "success",
            }],
            url: privateGateRunUrl(request, selected),
          },
        }),
      publishComment: async () => {
        const saved = await store.read(planned.request.key);
        assert(saved.ok && saved.value.value?.receipt?.outcome === "passed");
        if (attempts.length === 0) {
          assert.equal(taskRecord(await rig.snapshot()).intent, null);
        }
        attempts.push("comment");
        return portError("unavailable", "fixture comment provider unavailable");
      },
    };
    const pass = (id: string) =>
      createPrivateGateController({
        enrollment,
        store,
        remote,
        clock: rig.clock,
        pass: { id, startedAt: rig.clock.now() },
        validate: () => Promise.resolve(portOk(undefined)),
        git: {
          prepare: () => Promise.resolve(portOk(planned)),
          stage: () => assert.fail("a saved run has no staging work"),
        },
      });
    const pull = rig.github.candidatePullRequests.get(pr)!;
    rig.github.candidatePullRequests.set(pr, {
      ...pull,
      author: rig.github.reviewerIdentity,
    });
    const merge = rig.github.mergePullRequest.bind(rig.github);
    let merges = 0;
    Object.assign(rig.github, {
      publicationIdentity: rig.github.reviewerIdentity,
      readCommitParents: () => Promise.resolve(portOk([base, head])),
      readCommitTree: () => Promise.resolve(portOk(SHA4)),
      mergePullRequest: (request: Parameters<typeof merge>[0]) => {
        attempts.push("merge");
        if (++merges === 1) {
          return Promise.resolve(
            portError("unavailable", "fixture merge refused once"),
          );
        }
        return merge(request);
      },
    });
    const runPass = async (id: string) => {
      const gate = pass(id);
      Object.assign(rig.github, {
        privateGate: Object.assign(gate, {
          recordLanding: () => Promise.resolve(portOk(undefined)),
        }),
      });
      await rig.entry();
    };
    await runPass("comment-unavailable");
    assert.deepEqual(attempts, ["comment", "merge"]);
    assert.equal(rig.github.candidatePullRequests.get(pr)?.state, "open");
    rig.clock.advance(CHECK_POLL_MS);
    await runPass("retry-open");
    assert.deepEqual(attempts, ["comment", "merge", "comment", "merge"]);
    assert.equal(rig.github.candidatePullRequests.get(pr)?.state, "merged");
    assert.equal((await rig.snapshot()).releaseRequests.length, 1);
  } finally {
    await rig.ctx.cleanup();
  }
});
