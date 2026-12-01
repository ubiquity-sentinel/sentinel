import assert from "node:assert/strict";
import { portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateExecutionBindingV1,
  type PrivateGateGitV1,
  privateGateKey,
  privateGateRef,
  type PrivateGateRemoteV1,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import {
  makeRemoteCtx,
  SHA1,
  SHA2,
  SHA3,
  testGitEnv,
} from "../state/helpers.ts";

Deno.test("private gate concurrent controllers keep one candidate request per target base", async () => {
  const root = await Deno.makeTempDir({ prefix: "gate-owner-fixture-" });
  try {
    const repo = await makeRemoteCtx(root, testGitEnv(root));
    const store = () =>
      new GitPrivateGateStore({
        scratchDir: `${root}/store`,
        remoteUrl: repo.remoteUrl,
        runner: new DenoGitRunner(root),
      });
    const enrollment = {
      target: { fullName: "fixture/target", id: 10 },
      gate: { fullName: "fixture/gate", id: 11 },
      workflowPath: ".github/workflows/ci.yml",
      workflowBlob: SHA1,
      event: "workflow_dispatch" as const,
      dispatchCoversPullRequest: true,
      ciPaths: [],
    };
    const subject = (number: number): PrivateGateSubjectV1 => ({
      workId: `issue-${number}`,
      issueNumber: number,
      pullNumber: 100 + number,
      taskDigest: "a".repeat(64),
      base: SHA1,
      head: number === 1 ? SHA2 : SHA3,
      baseRef: "development",
      headRef: `repair/${number}`,
    });
    const staged = new Set<string>();
    const runs = new Map<string, PrivateGateRunV1>();
    const posts: PrivateGateRequestV1<PrivateGateExecutionBindingV1>[] = [];
    const concluded = new Set<number>();
    const git: PrivateGateGitV1 = {
      prepare: async (_, subject, workflowId, kind) => {
        const { target, gate, workflowPath, workflowBlob, event } = enrollment;
        const workflow = {
          target,
          gate,
          workflowPath,
          workflowBlob,
          event,
          workflowId,
          expectedJobs: ["test"],
          tree: SHA3,
        };
        const binding = kind === "base"
          ? { ...workflow, kind, base: subject.base, baseRef: subject.baseRef }
          : { ...workflow, ...subject };
        const key = await privateGateKey(binding);
        return portOk({
          request: {
            version: 1,
            binding,
            key,
            ref: privateGateRef(key),
            commit: SHA2,
          },
          defaultTip: { branch: "inert", commit: SHA1 },
          ...(kind === "base" ? { subject } : {}),
        });
      },
      stage: async (_, plan, guard) => {
        const ready = await guard();
        if (ready.ok) staged.add(plan.request.ref);
        return ready;
      },
    };
    const remote: PrivateGateRemoteV1 = {
      checkEnrollment: () => Promise.resolve(portOk({ workflowId: 1 })),
      stageState: (request) =>
        Promise.resolve(portOk(staged.has(request.ref) ? "exact" : "absent")),
      listRuns: (request) => {
        const run = runs.get(request.ref);
        return Promise.resolve(portOk(run === undefined ? [] : [run]));
      },
      readRun: (request, id) => {
        const run = runs.get(request.ref);
        assert(run?.id === id);
        return Promise.resolve(portOk(run));
      },
      dispatch: async (request, guard) => {
        const ready = await guard();
        if (!ready.ok) return ready;
        posts.push(request);
        const id = posts.length + 40;
        runs.set(request.ref, { id, runNumber: id, attempt: 1 });
        return portOk(id);
      },
      verify: (request, run) => {
        if (!concluded.has(run.id)) {
          return Promise.resolve({
            kind: "waiting",
            reason: "fixture pending",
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
              id: run.id,
              name: "test",
              runnerId: 5,
              conclusion: "success",
            }],
            url: privateGateRunUrl(request, run),
          },
        });
      },
      commentDeleted: () => Promise.resolve(portOk(false)),
      recoverComment: () => Promise.resolve(portOk(null)),
      publishComment: () => Promise.resolve(portOk(91)),
    };
    const pass = (id: string) =>
      createPrivateGateController({
        enrollment,
        git,
        remote,
        store: store(),
        clock: { now: () => 10_000 },
        pass: { id, startedAt: 10_000 },
        validate: () => Promise.resolve(portOk(undefined)),
      });

    const legacy = subject(3);
    const legacyPlan = await git.prepare(enrollment, legacy, 1);
    assert(legacyPlan.ok);
    assert.deepEqual(
      await store().write(null, {
        version: 1,
        request: legacyPlan.value.request,
        requestedAt: 1,
        canonical: null,
        sends: [],
        duplicates: [],
        receipt: null,
        commentId: null,
      }),
      portOk("applied"),
    );
    await pass("contender-with-pre-index-owner").evaluate(
      subject(1),
      "advance",
    );
    assert.equal(posts.length, 0);
    assert.deepEqual(
      await pass("pre-index-owner").candidateOwner?.(legacy.baseRef),
      portOk(legacy),
    );
    assert.deepEqual(
      await pass("retire-pre-index-owner").retireCandidate?.(legacy),
      portOk(undefined),
    );

    await Promise.all([
      pass("writer-1").evaluate(subject(1), "advance"),
      pass("writer-2").evaluate(subject(2), "advance"),
    ]);
    assert.equal(posts.length, 1);
    const first = posts[0].binding;
    assert(first.kind !== "base");
    const owner = subject(first.issueNumber);
    const next = subject(first.issueNumber === 1 ? 2 : 1);
    await pass("new-contender").evaluate(next, "advance");
    assert.equal(posts.length, 1);
    assert.deepEqual(
      await pass("read-owner").candidateOwner?.(owner.baseRef),
      portOk(owner),
    );
    assert.equal(
      (await pass("park-in-flight").retireCandidate?.(owner))?.ok,
      false,
    );

    await pass("independent-base").evaluateBase(next, "advance");
    assert.equal(posts.length, 2);
    assert.equal(posts[1].binding.kind, "base");

    const firstRun = runs.get(posts[0].ref);
    assert(firstRun);
    concluded.add(firstRun.id);
    assert.deepEqual(
      await pass("park-after-completion").retireCandidate?.(owner),
      portOk(undefined),
    );
    await pass("released-contender").evaluate(next, "advance");
    assert.equal(posts.length, 3);
    const last = posts[2].binding;
    assert(last.kind !== "base" && last.head === next.head);
    assert.deepEqual(
      await pass("new-owner").candidateOwner?.(owner.baseRef),
      portOk(next),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
