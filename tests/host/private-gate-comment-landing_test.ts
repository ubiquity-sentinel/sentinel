import assert from "node:assert/strict";
import {
  privateGateMergeIntent,
  proveHostedPrivateGateLanding,
} from "../../ops/hosted-autonomy-private-gate.ts";
import { createHostedAutonomyScopes } from "../../ops/hosted-autonomy-scopes.ts";
import type { HostedAutonomyDepsV1 } from "../../ops/hosted-autonomy-types.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { asGitSha } from "../../src/contracts/brands.ts";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { readPrivateGateEnrollmentV1 } from "../../src/contracts/private-gate-enrollment.ts";
import {
  type PrivateGateBindingV1,
  type PrivateGateEnrollmentV1,
  privateGateKey,
  type PrivateGateReceiptV1,
  privateGateRef,
  privateGateRunUrl,
} from "../../src/contracts/private-gate.ts";
import { fetchHttpTransport } from "../../src/github/http.ts";
import { createPrivateGateHostV1 } from "../../src/host/private-gate-host.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import {
  FOREIGN_BRANCH,
  FOREIGN_REPO,
  FOREIGN_TASK,
  foreignPullFacts,
  foreignReceipt,
  foreignRecord,
  MERGE,
} from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot } from "./hosted-autonomy-rig.ts";
import { SHA1, SHA2, SHA3, T0 } from "../state/helpers.ts";

Deno.test("maintenance first landing verification tries one target comment and keeps its proof", async () => {
  const profile = HOSTED_CONTROLLER_PROFILES[1];
  const enrollment: PrivateGateEnrollmentV1 = {
    target: { id: 71, fullName: FOREIGN_REPO.owner + "/" + FOREIGN_REPO.name },
    gate: { id: 72, fullName: profile.deployment.owner + "/example-ci" },
    workflowPath: ".github/workflows/ci.yml",
    workflowBlob: SHA1,
    event: "workflow_dispatch",
    dispatchCoversPullRequest: true,
    ciPaths: [],
    expectedJobs: ["validate"],
  };
  const initial = foreignRecord();
  const { pr, branch, head, base } = initial.target;
  assert(pr !== null && branch !== null && head !== null && base !== null);
  const binding: PrivateGateBindingV1 = {
    target: enrollment.target,
    gate: enrollment.gate,
    workflowId: 52,
    workflowPath: enrollment.workflowPath,
    workflowBlob: enrollment.workflowBlob,
    event: enrollment.event,
    expectedJobs: ["validate"],
    workId: initial.id,
    pullNumber: pr,
    issueNumber: FOREIGN_TASK.issueNumber,
    taskDigest: FOREIGN_TASK.digest,
    baseRef: FOREIGN_BRANCH,
    headRef: branch,
    base,
    head,
    tree: SHA2,
  };
  const key = await privateGateKey(binding);
  const request = {
    version: 1 as const,
    binding,
    key,
    ref: privateGateRef(key),
    commit: SHA3,
  };
  const run = { id: 57, runNumber: 4, attempt: 1 };
  const receipt: PrivateGateReceiptV1 = {
    version: 1,
    request,
    run,
    outcome: "passed",
    jobs: [{ id: 58, name: "validate", runnerId: 3, conclusion: "success" }],
    url: privateGateRunUrl(request, run),
  };
  const review = foreignReceipt();
  const record = privateGateMergeIntent(initial, review, {
    requestKey: key,
    runId: run.id,
    attempt: run.attempt,
  }, T0 + 5000);
  const snapshot = repairSnapshot([record], [review]);
  const pull = foreignPullFacts({
    author: "ubiquity-sentinel[bot]",
    mergedBy: "ubiquity-sentinel[bot]",
    merged: true,
    state: "closed",
    mergeCommitSha: MERGE,
    headSha: head,
    parents: [base, head],
    revisionOnBaseBranch: true,
  });
  const { rig, github } = await makeRig("gate-final-comment", {
    repair: snapshot,
    pull,
    afterMerge: pull,
    defaultBranch: FOREIGN_BRANCH,
  });
  try {
    const store = new GitPrivateGateStore({
      scratchDir: rig.tmp + "/gate",
      remoteUrl: "file://" + rig.tmp + "/remote.git",
    });
    const row = {
      version: 1 as const,
      request,
      canonical: null,
      requestedAt: T0,
      sends: [],
      duplicates: [],
      receipt: null,
    };
    assert.deepEqual(await store.write(null, row), portOk("applied"));
    let read = await store.read(key);
    assert(read.ok && read.value.revision !== null);
    const sent = {
      ...row,
      sends: [{ passId: "dispatch", at: T0, runId: run.id }],
    };
    assert.deepEqual(
      await store.write(read.value.revision, sent),
      portOk("applied"),
    );
    read = await store.read(key);
    assert(read.ok && read.value.revision !== null);
    assert.deepEqual(
      await store.write(read.value.revision, {
        ...sent,
        canonical: run,
        receipt,
      }),
      portOk("applied"),
    );
    const registry = readPrivateGateEnrollmentV1(
      profile,
      JSON.stringify({ version: 1, targets: [enrollment] }),
    );
    assert.equal(registry.enrollments.length, 1);
    const attemptPaths: string[] = [];
    const warnings: number[] = [];
    const targetApi = "/repos/" + enrollment.target.fullName;
    const commentsPath = targetApi + "/issues/" + pr + "/comments";
    const createHost = (passId: string) =>
      createPrivateGateHostV1({
        profile,
        registry,
        mode: "maintenance",
        gateToken: () => "fixture-gate-read-token",
        reportCommentFailure: (number) => {
          warnings.push(number);
          throw new Error("fixture report failure");
        },
        pass: { id: passId, startedAt: T0 + 6000 },
        clock: { now: () => T0 + 6000 },
        deadline: T0 + 50 * 60_000,
        cooldownGate: {
          beforeRequest: () => Promise.resolve(portOk(undefined)),
          recordRateLimit: () => Promise.resolve(portOk(undefined)),
        },
        http: fetchHttpTransport((address, init) => {
          const url = new URL(address);
          assert.equal(url.origin, "https://api.github.com");
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            "Bearer fixture-target-app-token",
          );
          const method = init?.method ?? "GET";
          attemptPaths.push(method + " " + url.pathname);
          if (method === "GET" && url.pathname === targetApi) {
            return Promise.resolve(Response.json({
              id: enrollment.target.id,
              full_name: enrollment.target.fullName,
              private: true,
              visibility: "private",
            }));
          }
          if (method === "GET" && url.pathname === commentsPath) {
            return Promise.resolve(Response.json([]));
          }
          assert.equal(method, "POST");
          assert.equal(url.pathname, commentsPath);
          assert.match(
            JSON.parse(init?.body ?? "{}").body,
            new RegExp(
              "^<!-- sentinel-private-gate:v1:" + enrollment.target.id + ":" +
                pr + ":" + head + " -->",
            ),
          );
          throw new Error("fixture drops final comment response");
        }),
        scratch: rig.tmp,
        stateRunner: { runGit: () => assert.fail("uses the exact test store") },
        store,
      }).forTarget(FOREIGN_REPO, "fixture-target-app-token");
    const prove = async (passId: string) => {
      const gate = createHost(passId);
      assert(gate);
      const deps: HostedAutonomyDepsV1 = {
        state: rig.state,
        githubFor: () => ({
          ...github,
          privateGate: gate.delivery,
          readCommitTree: (commit) =>
            Promise.resolve(
              commit === asGitSha(MERGE) ? binding.tree : null,
            ),
        }),
        clock: { now: () => T0 + 6000 },
        ciMinutes: INACTIVE_CI_MINUTES,
      };
      const ctx = createHostedAutonomyScopes(deps);
      const scope = await ctx.scopeFor(FOREIGN_REPO);
      return await proveHostedPrivateGateLanding(
        { deps, snapshot, actions: [] },
        record,
        scope,
        pull,
        FOREIGN_TASK,
      );
    };
    assert(await prove("maintenance"));
    assert.deepEqual(attemptPaths, [
      "GET " + targetApi,
      "GET " + commentsPath,
      "POST " + commentsPath,
    ]);
    assert.deepEqual(warnings, [pr]);
    const recorded = await store.read(key);
    assert(recorded.ok && recorded.value.value?.landing?.mergeSha === MERGE);
    assert(await prove("maintenance-readback"));
    assert.equal(attemptPaths.length, 3);
    assert.deepEqual(warnings, [pr]);
  } finally {
    await Deno.remove(rig.tmp, { recursive: true });
  }
});
