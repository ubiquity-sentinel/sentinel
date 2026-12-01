import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  HOSTED_CONTROLLER_PROFILES,
  PUBLIC_CONTROLLER_PROFILE,
} from "../../src/contracts/hosted-controller-deployment.ts";
import { portOk } from "../../src/contracts/ports.ts";
import {
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
  readPrivateGateEnrollmentV1,
} from "../../src/contracts/private-gate-enrollment.ts";
import {
  type PrivateGateEnrollmentV1,
  privateGateKey,
  privateGateRef,
  privateGateRequestForGeneration,
  privateGateRunUrl,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { buildChildEnvironment } from "../../src/host/hosted-runtime-child.ts";
import { readJobScopedLauncherEnv } from "../../src/host/hosted-runtime-main.ts";
import {
  createPrivateGateHostV1,
  readPrivateGateHostSettingsV1,
  validatePrivateGateSubjectV1,
} from "../../src/host/private-gate-host.ts";
import { PRIVATE_GATE_TOKEN_FILE_ENV } from "../../src/host/private-gate-token.ts";
import { ADMITTED_ISSUE_OWNER } from "../../src/repair/issue-admission.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import { check, ciFirstRig } from "../repair/ci-first-rig.ts";
import { REPO, SHA1, SHA3 } from "../state/helpers.ts";

const profile = HOSTED_CONTROLLER_PROFILES[1];
const base = "b".repeat(40) as GitSha;
const head = "c".repeat(40) as GitSha;
const repository = {
  owner: "sample-owner",
  name: "sample-target",
  installationId: 71,
};
const enrollment: PrivateGateEnrollmentV1 = {
  target: { fullName: `${repository.owner}/${repository.name}`, id: 52 },
  gate: { fullName: `${profile.selfTokenOwner}/example-gate`, id: 87 },
  workflowPath: ".github/workflows/ci.yml",
  workflowBlob: head,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  ciPaths: [],
};
const raw = JSON.stringify({ version: 1, targets: [enrollment] });
const privateTokenFile = "/runner-temp/sentinel-private-gate-test";

function subjectFixture() {
  const issue = {
    number: 7,
    title: "Fixture issue",
    body: "Repair fixture example",
    state: "open",
    user: ADMITTED_ISSUE_OWNER,
    labels: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    closed_at: null,
  };
  const repo = {
    id: enrollment.target.id,
    full_name: enrollment.target.fullName,
    private: true,
  };
  const pull = {
    number: 9,
    title: "Fixture pull request",
    body: "Resolves #7",
    state: "open",
    draft: false,
    user: { login: "ubiquity-sentinel[bot]", id: 319834869 },
    base: { ref: "main", sha: base, repo },
    head: { ref: "sentinel/fixture", sha: head, repo },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    merged_at: null,
    merge_commit_sha: null,
  };
  const read = (path: string) =>
    Promise.resolve(
      ({
        "/pulls/9": pull,
        "/issues/7": issue,
        "/git/ref/heads/main": {
          ref: "refs/heads/main",
          object: { type: "commit", sha: base },
        },
        "/git/ref/heads/sentinel/fixture": {
          ref: "refs/heads/sentinel/fixture",
          object: { type: "commit", sha: head },
        },
      } as Record<string, unknown>)[path],
    );
  return { pull, issue, read };
}

async function subject(): Promise<PrivateGateSubjectV1> {
  return {
    workId: "fixture-repair",
    pullNumber: 9,
    issueNumber: 7,
    taskDigest: await reviewTaskStatementDigest({
      issueNumber: 7,
      title: "Fixture issue",
      body: "Repair fixture example",
    }),
    base,
    head,
    baseRef: "main",
    headRef: "sentinel/fixture",
  };
}

Deno.test("host composition gives public and unenrolled peers no gate capability or authority read", async () => {
  const unseen = () => {
    throw new Error("unexpected private gate authority read");
  };
  const bindings = {
    mode: "advance" as const,
    gateToken: unseen,
    clock: { now: () => 10 },
    pass: { id: "1:1", startedAt: 9 },
    deadline: 11,
    cooldownGate: { beforeRequest: unseen, recordRateLimit: unseen },
    http: unseen,
    stateRunner: { runGit: unseen },
    scratch: "/unused-fixture-scratch",
  };
  const publicRegistry = readPrivateGateEnrollmentV1(
    PUBLIC_CONTROLLER_PROFILE,
    raw,
  );
  assert.deepEqual(publicRegistry.errors, [
    "private gate enrollment refused on public controller",
  ]);
  assert.equal(
    createPrivateGateHostV1({
      ...bindings,
      profile: PUBLIC_CONTROLLER_PROFILE,
      registry: publicRegistry,
    })
      .forTarget(repository, "fixture-target-token"),
    undefined,
  );

  const registry = readPrivateGateEnrollmentV1(profile, raw);
  const privateHost = createPrivateGateHostV1({
    ...bindings,
    profile,
    registry,
  });
  assert.equal(
    privateHost.forTarget(
      { ...repository, name: "example-peer" },
      "fixture-target-token",
    ),
    undefined,
  );
  assert.equal(
    createPrivateGateHostV1({
      ...bindings,
      profile,
      registry: readPrivateGateEnrollmentV1(profile, ""),
    })
      .forTarget(repository, "fixture-target-token"),
    undefined,
  );
  for (const oldAssertion of [undefined, false]) {
    const configured = JSON.stringify({
      version: 1,
      targets: [{ ...enrollment, exclusiveBaseWriterWindow: oldAssertion }],
    });
    const reads: string[] = [];
    const settings = readPrivateGateHostSettingsV1(profile, (key) => {
      reads.push(key);
      return key === PRIVATE_GATE_ENROLLMENT_VARIABLE ? configured : undefined;
    });
    assert.deepEqual(reads, [
      PRIVATE_GATE_ENROLLMENT_VARIABLE,
      PRIVATE_GATE_TOKEN_FILE_ENV,
    ]);
    const heldHost = createPrivateGateHostV1({ ...bindings, ...settings });
    assert.equal(heldHost.claimsTarget(repository), true);
    assert.equal(
      heldHost.claimsTarget({ ...repository, name: "example-peer" }),
      false,
    );
    const heldPort = heldHost.forTarget(repository, "fixture-target-token");
    const result = await heldPort?.delivery.evaluate(
      await subject(),
      "advance",
    );
    assert.deepEqual(result, {
      kind: "waiting",
      reason: "private gate credential unavailable",
    });
  }
  const enrolledWithMissingTargetToken = privateHost.forTarget(
    repository,
    undefined,
  );
  assert(enrolledWithMissingTargetToken);
  assert.equal(
    (await enrolledWithMissingTargetToken.delivery.evaluate(
      await subject(),
      "advance",
    )).kind,
    "waiting",
  );
});

Deno.test("an enrolled host allows intake through an empty pending journal with gate writes held", async (t) => {
  for (const coverage of [true, false]) {
    await t.step(
      coverage ? "missing gate token" : "unqualified coverage",
      async () => {
        const { rig, record } = await ciFirstRig("gate-held-intake", {
          reviewed: true,
          reviewRounds: 1,
          nextStep: "delivery",
          checks: { [SHA3]: [check("validate", SHA3, "success")] },
        });
        try {
          const configured: PrivateGateEnrollmentV1 = {
            ...enrollment,
            target: {
              ...enrollment.target,
              fullName: `${REPO.owner}/${REPO.name}`,
            },
            dispatchCoversPullRequest: coverage,
          };
          const registry = readPrivateGateEnrollmentV1(
            profile,
            JSON.stringify({
              version: 1,
              targets: [configured],
            }),
          );
          assert.equal(registry.enrollments.length, 1);
          const taskDigest = (await rig.snapshot()).reviews[0]?.taskAcceptance
            ?.taskDigest;
          assert(
            taskDigest && record.target.pr && record.target.branch &&
              record.related.issueNumber,
          );
          const candidate = {
            workId: record.id,
            pullNumber: record.target.pr,
            issueNumber: record.related.issueNumber,
            taskDigest,
            base: SHA1,
            head: SHA3,
            baseRef: "development",
            headRef: record.target.branch,
          };
          for (const [number, pull] of rig.github.candidatePullRequests) {
            rig.github.candidatePullRequests.set(number, {
              ...pull,
              author: rig.github.reviewerIdentity,
            });
          }
          Object.assign(rig.github, {
            publicationIdentity: rig.github.reviewerIdentity,
          });
          let journalUnreadable = false;
          const git = new DenoGitRunner(rig.ctx.tmp);
          const store = new GitPrivateGateStore({
            scratchDir: rig.ctx.tmp + "/held-gate",
            remoteUrl: rig.ctx.remoteUrl,
            runner: {
              runGit: (args, options) =>
                journalUnreadable && args[0] === "ls-remote"
                  ? Promise.resolve({
                    ok: false,
                    code: 1,
                    stdout: "",
                    stderr: "",
                  })
                  : git.runGit(args, options),
            },
          });
          const calls: string[] = [];
          const gate = createPrivateGateHostV1({
            profile,
            registry,
            mode: "advance",
            clock: rig.clock,
            pass: { id: "fixture-held", startedAt: rig.clock.now() },
            deadline: rig.clock.now() + 60 * 60_000,
            gateToken: () => coverage ? undefined : "fixture-gate-token",
            cooldownGate: rig.githubCooldown,
            http: (request) => {
              calls.push(request.method);
              return Promise.reject(
                new Error("unexpected private gate API call"),
              );
            },
            scratch: rig.ctx.tmp,
            stateRunner: git,
            store,
          }).forTarget(REPO, "fixture-target-token");
          assert(gate);
          Object.defineProperty(rig.github, "privateGate", {
            value: gate.delivery,
          });
          const reason = coverage
            ? "private gate credential unavailable"
            : "private gate dispatch coverage is unqualified";
          assert.notEqual((await rig.entry()).status, "state_error");
          assert(
            rig.github.calls.includes("listOpenIssues"),
            "an absent journal permits intake",
          );

          const binding = {
            ...candidate,
            target: configured.target,
            gate: configured.gate,
            workflowId: 17,
            workflowPath: configured.workflowPath,
            workflowBlob: configured.workflowBlob,
            expectedJobs: ["validate"],
            event: configured.event,
            tree: SHA1,
          };
          const key = await privateGateKey(binding);
          const request = {
            version: 1 as const,
            key,
            ref: privateGateRef(key),
            binding,
            commit: SHA3,
          };
          const run = { id: 5, runNumber: 1, attempt: 1 };
          const initial = {
            version: 1 as const,
            request,
            requestedAt: rig.clock.now(),
            sends: [],
            duplicates: [],
          };
          assert.deepEqual(
            await store.write(null, {
              ...initial,
              adopted: true,
              canonical: run,
              receipt: {
                version: 1,
                request,
                run,
                outcome: "passed",
                jobs: [{
                  id: 7,
                  runnerId: 8,
                  name: "validate",
                  conclusion: "success",
                }],
                url: privateGateRunUrl(request, run),
              },
            }),
            portOk("applied"),
          );
          rig.github.calls.length = 0;
          assert.notEqual((await rig.entry()).status, "state_error");
          assert(
            rig.github.calls.includes("listOpenIssues"),
            "terminal evidence permits intake",
          );
          assert(!rig.github.calls.includes("merge"));
          for (const mode of ["advance", "verify"] as const) {
            assert.deepEqual(await gate.delivery.evaluate(candidate, mode), {
              kind: "waiting",
              reason,
            });
          }

          const pending = await privateGateRequestForGeneration(request, 1);
          assert.deepEqual(
            await store.write(null, {
              ...initial,
              request: pending,
              canonical: null,
              receipt: null,
            }),
            portOk("applied"),
          );
          rig.github.calls.length = 0;
          assert.deepEqual(await rig.entry(), {
            status: "state_error",
            detail: reason,
          });
          assert(!rig.github.calls.includes("listOpenIssues"));
          journalUnreadable = true;
          const failed = await rig.entry();
          assert.equal(failed.status, "state_error");
          assert.match(failed.detail, /ls-remote/);
          assert(!rig.github.calls.includes("listOpenIssues"));
          assert.deepEqual(calls, []);
        } finally {
          await rig.ctx.cleanup();
        }
      },
    );
  }
});

Deno.test("native gate effect reads exact open App pull, source task, and both live refs", async () => {
  const expected = await subject();
  const fixture = subjectFixture();
  const validate = () =>
    validatePrivateGateSubjectV1(enrollment.target, expected, fixture.read);
  assert((await validate()).ok);

  fixture.pull.state = "closed";
  assert.equal((await validate()).ok, false);
  fixture.pull.state = "open";
  fixture.pull.head.sha = base;
  assert.equal((await validate()).ok, false);
  fixture.pull.head.sha = head;
  fixture.pull.body = "Resolves #8";
  assert.equal((await validate()).ok, false);
  fixture.pull.body = "Resolves #7";
  fixture.issue.body = "The admitted task changed";
  assert.equal((await validate()).ok, false);
  fixture.issue.body = "Repair fixture example";
  for (const branch of ["main", "sentinel/fixture"]) {
    const moved = await validatePrivateGateSubjectV1(
      enrollment.target,
      expected,
      (path) =>
        path === `/git/ref/heads/${branch}`
          ? Promise.resolve(null)
          : fixture.read(path),
    );
    assert.equal(moved.ok, false);
  }
  assert.deepEqual(await validate(), portOk(undefined));
});

Deno.test("only trusted repair and planning hosts may receive gate inputs", () => {
  const inputs = {
    [PRIVATE_GATE_ENROLLMENT_VARIABLE]: raw,
    [PRIVATE_GATE_TOKEN_FILE_ENV]: privateTokenFile,
  };
  const read = (name: string) =>
    Reflect.get(inputs, name) as string | undefined;
  const publicHost = readJobScopedLauncherEnv("repair", read, false);
  assert.equal(publicHost[PRIVATE_GATE_ENROLLMENT_VARIABLE], "present");
  assert.equal(Object.hasOwn(publicHost, PRIVATE_GATE_TOKEN_FILE_ENV), false);
  const privateHost = readJobScopedLauncherEnv("repair", read, true);
  assert.equal(privateHost[PRIVATE_GATE_ENROLLMENT_VARIABLE], raw);
  assert.equal(privateHost[PRIVATE_GATE_TOKEN_FILE_ENV], privateTokenFile);
  const plannerHost = readJobScopedLauncherEnv("matrix_plan", read, true);
  assert.equal(plannerHost[PRIVATE_GATE_ENROLLMENT_VARIABLE], raw);
  assert.equal(plannerHost[PRIVATE_GATE_TOKEN_FILE_ENV], privateTokenFile);
  for (const job of ["matrix_cell", "repair_cell"] as const) {
    const scope = readJobScopedLauncherEnv(job, (name) => {
      assert.notEqual(name, PRIVATE_GATE_ENROLLMENT_VARIABLE);
      assert.notEqual(name, PRIVATE_GATE_TOKEN_FILE_ENV);
      return undefined;
    }, true);
    assert.equal(Object.hasOwn(scope, PRIVATE_GATE_ENROLLMENT_VARIABLE), false);
    const child = buildChildEnvironment({
      PATH: "/usr/bin:/bin",
      GITHUB_TOKEN: "fixture-native",
      UOS_AI_TOKEN: "fixture-model",
      GITHUB_OUTPUT: "/fixture/output",
      ...inputs,
    }, {
      job,
      runId: 1,
      runAttempt: 1,
      launcherSha: head,
    }, {
      home: "/fixture/home",
      tmp: "/fixture/tmp",
      denoDir: "/fixture/deno",
    }, 1);
    assert.equal(Object.hasOwn(child, PRIVATE_GATE_ENROLLMENT_VARIABLE), false);
    assert.equal(Object.hasOwn(child, PRIVATE_GATE_TOKEN_FILE_ENV), false);
  }
});
