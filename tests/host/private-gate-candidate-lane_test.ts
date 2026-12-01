import assert from "node:assert/strict";
import { portOk } from "../../src/contracts/ports.ts";
import {
  PRIVATE_GATE_CANDIDATE_ABSENT,
  type PrivateGateEnrollmentV1,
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
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import { validatePrivateGateSubjectV1 } from "../../src/host/private-gate-host.ts";
import { ADMITTED_ISSUE_OWNER } from "../../src/repair/issue-admission.ts";
import { recordPrivateGateLanding } from "../../src/state/private-gate-landing.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import {
  makeRemoteCtx,
  SHA1,
  SHA2,
  SHA3,
  testGitEnv,
} from "../state/helpers.ts";

type AdmissionCase = "readiness" | "claim" | "stage" | "dispatch";

async function exerciseCandidateLane(
  mode: "compete" | "drain" | AdmissionCase,
) {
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
    const admissionTest = mode !== "compete" && mode !== "drain";
    let linked = true;
    let unlinkAtClaim = false;
    const source = (number: number) => ({
      issueNumber: number,
      title: "Fixture issue",
      body: "Repair fixture example",
    });
    const validate = (candidate: PrivateGateSubjectV1) => {
      if (!admissionTest) return Promise.resolve(portOk(undefined));
      const date = "2026-01-01T00:00:00Z";
      const repo = {
        id: enrollment.target.id,
        full_name: enrollment.target.fullName,
        private: true,
      };
      const branch = (ref: string, sha: string) => ({
        ref: `refs/heads/${ref}`,
        object: { type: "commit", sha },
      });
      const reads: Record<string, unknown> = {
        [`/pulls/${candidate.pullNumber}`]: {
          number: candidate.pullNumber,
          title: "Fixture pull request",
          body: linked || candidate.issueNumber !== 1
            ? `Resolves #${candidate.issueNumber}`
            : "Missing issue link",
          state: "open",
          draft: false,
          user: { login: "ubiquity-sentinel[bot]", id: 319834869 },
          base: { ref: candidate.baseRef, sha: candidate.base, repo },
          head: { ref: candidate.headRef, sha: candidate.head, repo },
          created_at: date,
          updated_at: date,
          merged_at: null,
          merge_commit_sha: null,
        },
        [`/issues/${candidate.issueNumber}`]: {
          ...source(candidate.issueNumber),
          number: candidate.issueNumber,
          state: "open",
          user: ADMITTED_ISSUE_OWNER,
          labels: [],
          created_at: date,
          updated_at: date,
          closed_at: null,
        },
        [`/git/ref/heads/${candidate.baseRef}`]: branch(
          candidate.baseRef,
          candidate.base,
        ),
        [`/git/ref/heads/${candidate.headRef}`]: branch(
          candidate.headRef,
          candidate.head,
        ),
      };
      return validatePrivateGateSubjectV1(
        enrollment.target,
        candidate,
        (path) => Promise.resolve(reads[path]),
      );
    };
    const unlinkOwner = async (
      request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
    ) => {
      if (
        request.binding.kind === "base" || request.binding.issueNumber !== 1
      ) return;
      const held = await store().readCandidate(
        enrollment.target.id,
        request.binding.baseRef,
      );
      assert(held.ok);
      assert.equal(
        held.value.value?.request.key ?? null,
        mode === "dispatch" ? request.key : null,
      );
      linked = false;
    };
    const staged = new Set<string>();
    const runs = new Map<string, PrivateGateRunV1>();
    const posts: PrivateGateRequestV1<PrivateGateExecutionBindingV1>[] = [];
    const firstStage = Promise.withResolvers<void>();
    const bothStaged = Promise.withResolvers<void>();
    const stageOwners: (string | null)[] = [];
    const concluded = new Set<number>();
    const failed = new Set<number>();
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
          tree: subject.baseRef === "release" ? SHA2 : SHA3,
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
        if (mode === "stage") await unlinkOwner(plan.request);
        const ready = await guard();
        if (ready.ok) staged.add(plan.request.ref);
        const binding = plan.request.binding;
        if (
          mode === "compete" && posts.length === 0 && binding.kind !== "base"
        ) {
          const owner = await store().readCandidate(
            binding.target.id,
            binding.baseRef,
          );
          assert(owner.ok);
          stageOwners.push(owner.value.value?.request.key ?? null);
          firstStage.resolve();
          if (owner.value.value === null) {
            if (stageOwners.length === 2) bothStaged.resolve();
            await bothStaged.promise;
          }
        }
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
        if (mode === "dispatch") await unlinkOwner(request);
        const ready = await guard();
        if (!ready.ok) return { ...ready, notSent: true };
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
        const outcome = failed.has(run.id) ? "failed" : "passed";
        return Promise.resolve({
          kind: outcome,
          receipt: {
            version: 1,
            request,
            run,
            outcome,
            jobs: [{
              id: run.id,
              name: "test",
              runnerId: 5,
              conclusion: outcome === "passed" ? "success" : "failure",
            }],
            url: privateGateRunUrl(request, run),
          },
        });
      },
      commentDeleted: () => Promise.resolve(portOk(false)),
      recoverComment: () => Promise.resolve(portOk(null)),
      publishComment: () => Promise.resolve(portOk(91)),
    };
    const pass = (id: string, row: PrivateGateEnrollmentV1 = enrollment) => {
      const journal = store();
      const readCandidate = journal.readCandidate.bind(journal);
      journal.readCandidate = async (...args) => {
        const result = await readCandidate(...args);
        if (unlinkAtClaim) {
          unlinkAtClaim = false;
          linked = false;
        }
        return result;
      };
      return createPrivateGateController({
        enrollment: row,
        git,
        remote,
        store: journal,
        clock: { now: () => 10_000 },
        pass: { id, startedAt: 10_000 },
        validate,
      });
    };

    if (admissionTest) {
      const repair = async (number: number) => ({
        ...subject(number),
        taskDigest: await reviewTaskStatementDigest(source(number)),
      });
      const owner = await repair(1);
      const peer = await repair(2);
      const plan = await git.prepare(enrollment, owner, 1);
      assert(plan.ok);
      const denial = {
        kind: "waiting",
        reason: "private gate pull moved or is no longer open",
      };
      if (mode === "readiness") {
        linked = false;
        assert.deepEqual(await pass("probe").evaluate(owner, "verify"), denial);
      } else {
        assert.deepEqual(await pass("probe").evaluate(owner, "verify"), {
          kind: "waiting",
          reason: PRIVATE_GATE_CANDIDATE_ABSENT,
        });
        if (mode === "claim") unlinkAtClaim = true;
        assert.deepEqual(
          await pass("refused").evaluate(owner, "advance"),
          denial,
        );
        assert.equal(unlinkAtClaim, false);
      }
      const saved = await store().read(plan.value.request.key);
      assert(saved.ok);
      if (mode === "readiness") {
        assert.equal(saved.value.value, null);
      } else {
        assert.deepEqual(saved.value.value?.abandoned, { passId: "refused" });
        assert(saved.value.value);
        assert.deepEqual(saved.value.value.sends, []);
      }
      assert.deepEqual(
        await pass("read-released").candidateOwner(owner.baseRef),
        portOk(null),
      );
      assert.equal(posts.length, 0);
      await pass("valid-peer").evaluate(peer, "advance");
      assert.equal(posts.length, 1);
      assert.deepEqual(
        await pass("read-peer").candidateOwner(peer.baseRef),
        portOk(peer),
      );
      return;
    }

    if (mode === "drain") {
      const draining = { ...enrollment, admission: "drain" as const };
      const owner = subject(1);
      const rejected = { ...subject(2), baseRef: "release" };
      await pass("open").evaluate(owner, "advance");
      await pass("open-other-base").evaluate(rejected, "advance");
      assert.equal(posts.length, 2);
      const [greenRun, redRun] = [...runs.values()];
      assert.equal(
        (await pass("drain-pending", draining).evaluate(owner, "advance")).kind,
        "waiting",
      );
      concluded.add(greenRun.id);
      concluded.add(redRun.id);
      failed.add(redRun.id);
      const control = pass("drain-finish", draining);
      const accepted = await control.evaluate(owner, "advance");
      assert.equal(accepted.kind, "passed");
      assert.equal(accepted.receipt.request.key, posts[0].key);
      assert.equal(
        (await control.evaluate(rejected, "advance")).kind,
        "failed",
      );
      assert.deepEqual(
        await control.candidateOwner(rejected.baseRef),
        portOk(null),
      );
      assert.deepEqual(
        await control.candidateOwner(owner.baseRef),
        portOk(null),
      );
      const saved = await store().read(accepted.receipt.request.key);
      assert(saved.ok && saved.value.value?.commentId === 91);
      const landing = {
        reference: {
          requestKey: posts[0].key,
          runId: greenRun.id,
          attempt: greenRun.attempt,
        },
        workId: owner.workId,
        pullNumber: owner.pullNumber,
        base: owner.base,
        head: owner.head,
        mergeSha: SHA3,
        tree: accepted.receipt.request.binding.tree,
      };
      assert.deepEqual(
        await recordPrivateGateLanding(store(), draining, landing, {
          baseRef: owner.baseRef,
          parents: [owner.base, owner.head],
        }),
        portOk(undefined),
      );
      assert.deepEqual(
        await control.candidateOwner(owner.baseRef),
        portOk(null),
      );
      const landed = await store().read(accepted.receipt.request.key);
      assert(landed.ok);
      assert.deepEqual(landed.value.value?.landing, landing);
      assert.deepEqual(await control.evaluateBase(owner, "advance"), {
        kind: "passed",
      });
      assert.deepEqual(await control.evaluate(subject(3), "advance"), {
        kind: "waiting",
        reason: "private gate is draining",
      });
      assert.equal(staged.size, 2);
      assert.equal(posts.length, 2);
      return;
    }

    const firstWrite = pass("writer-1").evaluate(subject(1), "advance");
    await firstStage.promise;
    const secondWrite = pass("writer-2").evaluate(subject(2), "advance");
    await Promise.all([firstWrite, secondWrite]);
    assert.deepEqual(stageOwners, [null, null]);
    assert.equal(posts.length, 1);
    const first = posts[0].binding;
    assert(first.kind !== "base");
    const owner = subject(first.issueNumber);
    const next = subject(first.issueNumber === 1 ? 2 : 1);
    const contender = await git.prepare(enrollment, next, 1);
    assert(contender.ok);
    const lost = await store().read(contender.value.request.key);
    assert(lost.ok && lost.value.value);
    assert.deepEqual(lost.value.value.sends, []);
    assert.deepEqual(lost.value.value.abandoned, {
      passId: `writer-${next.issueNumber}`,
    });
    await pass("new-contender").evaluate(next, "advance");
    assert.equal(posts.length, 1);
    assert.deepEqual(
      await pass("read-owner").candidateOwner?.(owner.baseRef),
      portOk(owner),
    );
    await pass("independent-base").evaluateBase(next, "advance");
    assert.equal(posts.length, 2);
    assert.equal(posts[1].binding.kind, "base");

    const firstRun = runs.get(posts[0].ref);
    assert(firstRun);
    concluded.add(firstRun.id);
    const settled = pass("settle-first");
    assert.equal((await settled.settleCandidate(owner)).kind, "passed");
    assert.deepEqual(
      await settled.candidateOwner(owner.baseRef),
      portOk(null),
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
}

Deno.test("private gate claims its lane only at the first send and abandons the concurrent contender", () =>
  exerciseCandidateLane("compete"));
Deno.test("private gate drain settles passed and failed receipts and frees the landed lane", () =>
  exerciseCandidateLane("drain"));

Deno.test("private gate refuses an unlinked PR at readiness or claim and releases a refused owner", async (t) => {
  for (const phase of ["readiness", "claim", "stage", "dispatch"] as const) {
    await t.step(phase, () => exerciseCandidateLane(phase));
  }
});
