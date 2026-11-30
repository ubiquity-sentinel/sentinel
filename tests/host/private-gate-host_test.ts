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
import type {
  PrivateGateEnrollmentV1,
  PrivateGateSubjectV1,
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
  exclusiveBaseWriterWindow: true,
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
  for (const window of [undefined, false, "true"]) {
    const heldConfig = JSON.stringify({
      version: 1,
      targets: [{ ...enrollment, exclusiveBaseWriterWindow: window }],
    });
    const reads: string[] = [];
    const settings = readPrivateGateHostSettingsV1(profile, (key) => {
      reads.push(key);
      return heldConfig;
    });
    assert.deepEqual(reads, [PRIVATE_GATE_ENROLLMENT_VARIABLE]);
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
      reason: window === "true"
        ? "private gate enrollment invalid"
        : "private gate exclusive base-writer window unconfirmed",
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
