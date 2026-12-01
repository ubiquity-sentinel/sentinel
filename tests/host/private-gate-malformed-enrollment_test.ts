import assert from "node:assert/strict";
import { emitHostedPrivateGateMinutes } from "../../ops/private-gate-minutes-finalize-host.ts";
import { PRIVATE_GATE_START_HEAD_ENV } from "../../ops/private-gate-minutes-finalize.ts";
import { PRIVATE_GATE_STATE_REF } from "../../src/state/private-gate-store.ts";
import {
  createRepairStateStore,
  DenoGitRunner,
  type GitRunnerV1,
  REPAIR_STATE_REF,
} from "../../src/state/mod.ts";
import { FINALIZE_METRICS_BUDGET_MS } from "../../src/host/throughput-metrics-finalize.ts";
import {
  HOSTED_CONTROLLER_PROFILES,
} from "../../src/contracts/hosted-controller-deployment.ts";
import {
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
  readPrivateGateEnrollmentV1,
} from "../../src/contracts/private-gate-enrollment.ts";
import { createPrivateGateHostV1 } from "../../src/host/private-gate-host.ts";
import { carriedMergeMarker } from "../../src/repair/carried-review.ts";
import { mergeIntentKey } from "../../src/repair/keys.ts";
import { check, ciFirstRig } from "../repair/ci-first-rig.ts";
import { makeRemoteCtx, SHA1, SHA3, T0 } from "../state/helpers.ts";
import { makeTrainWorld } from "./delivery-train-rig.ts";
import {
  BASE,
  FOREIGN_REPO,
  FOREIGN_TASK,
  foreignPullFacts,
  foreignReceipt,
  foreignRecord,
  OWNER_ISSUE_USER,
} from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot, run } from "./hosted-autonomy-rig.ts";

const profile = HOSTED_CONTROLLER_PROFILES.find((item) =>
  item.role === "private"
)!;
const first = {
  owner: "example-org",
  name: "example-product",
  installationId: 11,
};
const peer = { ...first, name: "example-peer" };
const forbidden = () => {
  throw new Error("unqualified target read privileged gate resources");
};

function gateHost(raw: string) {
  const registry = readPrivateGateEnrollmentV1(profile, raw);
  const host = createPrivateGateHostV1({
    profile,
    registry,
    mode: "verify",
    gateToken: forbidden,
    clock: { now: () => 1 },
    pass: { id: "1:1", startedAt: 1 },
    deadline: 2,
    cooldownGate: { beforeRequest: forbidden, recordRateLimit: forbidden },
    http: forbidden,
    scratch: "/unused-fixture-scratch",
    stateRunner: { runGit: forbidden },
  });
  return { host, registry };
}

Deno.test("an unusable private enrollment document holds every private target", () => {
  for (const raw of [" ", "{", '{"version":2,"targets":[]}']) {
    const { host, registry } = gateHost(raw);
    assert.equal(registry.errors.length, 1);
    assert.deepEqual(registry.enrollments, []);
    for (const repository of [first, peer]) {
      assert(host.claimsTarget(repository));
      assert(host.forTarget(repository, "fixture-target-token"));
    }
  }
});

Deno.test("a named row without an explicit CI path list holds valid peers and unlisted targets", () => {
  const common = {
    workflowPath: ".github/workflows/ci.yml",
    workflowBlob: "a".repeat(40),
    event: "workflow_dispatch",
    dispatchCoversPullRequest: true,
  };
  const raw = JSON.stringify({
    version: 1,
    targets: [
      {
        ...common,
        target: { fullName: "example-org/example-product", id: 17 },
        gate: { fullName: `${profile.selfTokenOwner}/example-gate`, id: 19 },
      },
      {
        ...common,
        target: { fullName: "example-org/example-peer", id: 18 },
        gate: { fullName: `${profile.selfTokenOwner}/example-other`, id: 20 },
        ciPaths: [],
      },
    ],
  });
  const { host, registry } = gateHost(raw);
  assert.equal(registry.documentFault, true);
  assert.deepEqual(registry.enrollments, []);
  for (const repository of [first, peer, { ...peer, name: "unlisted" }]) {
    assert(host.claimsTarget(repository));
    assert(host.forTarget(repository, "fixture-target-token"));
  }
});

Deno.test("malformed enrollment blocks runtime recovery of an open merge intent", async () => {
  const { rig, record } = await ciFirstRig("invalid-gate-intent", {
    nextStep: "delivery",
    reviewed: true,
    reviewRounds: 1,
    checks: {
      [SHA1]: [check("ci", SHA1, "success")],
      [SHA3]: [check("ci", SHA3, "success")],
    },
  });
  try {
    const { host } = gateHost("{");
    Object.assign(rig.github, {
      privateGate: host.forTarget(record.repository, "fixture-target-token")
        ?.delivery,
    });
    const read = await rig.store.readRepair();
    assert.ok(read.ok && read.value.status === "found");
    const { snapshot, head } = read.value;
    const review = snapshot.reviews[0];
    const saved = await rig.store.writeRepair({
      ...snapshot,
      sequence: snapshot.sequence + 1,
      stateHead: head,
      work: [{
        ...record,
        intent: {
          kind: "merge",
          key: mergeIntentKey(7, SHA3),
          branch: record.target.branch,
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
    await rig.entry();
    assert.equal(rig.github.candidatePullRequests.get(7)?.state, "open");
    assert.equal((await rig.snapshot()).releaseRequests.length, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("malformed enrollment blocks launcher and carried delivery", async (t) => {
  for (const carried of [false, true]) {
    await t.step(carried ? "carried" : "launcher", async () => {
      const record = carried
        ? foreignRecord({
          nextStep: "work",
          wait: carriedMergeMarker(T0 + 1_000),
          counters: { attempts: 1, retries: 0, reviewRounds: 5 },
        })
        : foreignRecord();
      const { rig, github } = await makeRig("invalid-gate-launcher", {
        repair: repairSnapshot([record], [foreignReceipt()]),
        pull: foreignPullFacts({
          state: "open",
          merged: false,
          mergeCommitSha: null,
          author: "ubiquity-sentinel[bot]",
        }),
        baseTip: BASE,
        issueFacts: () => ({
          ...FOREIGN_TASK,
          author: OWNER_ISSUE_USER.login,
          authorId: OWNER_ISSUE_USER.id,
          labels: [],
        }),
      });
      try {
        const gate = gateHost("{").host.forTarget(
          record.repository,
          "fixture-target-token",
        );
        const result = await run(rig, {
          ...github,
          privateGate: gate?.delivery,
          privateGateChecks: gate?.readChecks,
        });
        assert.match(
          result.actions.join("\n"),
          /private_gate|target_checks_unavailable/,
        );
        assert.equal(rig.merges, 0);
      } finally {
        await Deno.remove(rig.tmp, { recursive: true });
      }
    });
  }
});

Deno.test("malformed enrollment retires a train before resuming its pending merge", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "invalid-gate-train-" });
  const world = await makeTrainWorld(tmp, [
    { file: "first.txt", content: "first\n" },
    { file: "second.txt", content: "second\n" },
  ]);
  world.ci = () => "pending";
  const { rig, github } = await makeRig("invalid-gate-train", {
    repair: repairSnapshot(
      world.members.map((member) => member.record),
      world.members.map((member) => member.receipt),
    ),
  });
  try {
    const surface = world.surface(github);
    await run(rig, surface, { deliveryTrain: world.trainDeps });
    const read = await world.journal.read(FOREIGN_REPO);
    assert.ok(read?.ledger.train);
    const recorded = await world.journal.write({
      repository: FOREIGN_REPO,
      expectedHead: read.head,
      ledger: {
        ...read.ledger,
        train: { ...read.ledger.train, phase: "merging", pendingMerge: 0 },
      },
    });
    assert.equal(recorded?.status, "applied");
    const gate = gateHost("{").host.forTarget(
      FOREIGN_REPO,
      "fixture-target-token",
    );
    await run(rig, {
      ...surface,
      privateGate: gate?.delivery,
      privateGateChecks: gate?.readChecks,
    }, { deliveryTrain: world.trainDeps });
    assert.equal((await world.ledger()).train, null);
    assert.deepEqual(world.merges, []);
  } finally {
    await Deno.remove(rig.tmp, { recursive: true });
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("malformed enrollment finalizer appends one fixed line with no eligible work", async () => {
  const path = await Deno.makeTempFile({ dir: "." });
  try {
    await emitHostedPrivateGateMinutes({
      profile,
      clock: { now: forbidden },
      stepSummaryPath: path,
      env(name) {
        assert.equal(name, PRIVATE_GATE_ENROLLMENT_VARIABLE);
        return "{unstructured fixture text";
      },
      gateStore: {
        scratchDir: "unused",
        remoteUrl: "unused",
        runner: { runGit: forbidden },
      },
    });
    assert.deepEqual((await Deno.readTextFile(path)).trim().split("\n"), [
      "Invalid private gate enrollment document. Private target merges are on hold.",
    ]);
  } finally {
    await Deno.remove(path);
  }
});

Deno.test("private gate billing finalization passes one remaining deadline to snapshot and journal Git commands", async () => {
  const dir = await Deno.makeTempDir({
    dir: Deno.cwd(),
    prefix: "gate-finalizer-deadline-",
  });
  const stepSummaryPath = `${dir}/summary`;
  const record = foreignRecord();
  const initial = repairSnapshot([record], []);
  const enrollment = JSON.stringify({
    version: 1,
    targets: [{
      target: {
        fullName: `${record.repository.owner}/${record.repository.name}`,
        id: 39,
      },
      gate: { fullName: `${profile.selfTokenOwner}/example-ci`, id: 57 },
      workflowPath: ".github/workflows/ci.yml",
      workflowBlob: SHA1,
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      ciPaths: [],
    }],
  });
  try {
    const { remoteUrl } = await makeRemoteCtx(dir, {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    });
    const real = new DenoGitRunner(`${dir}/git-home`);
    const writer = createRepairStateStore({
      scratchDir: `${dir}/writer`,
      remoteUrl,
      runner: real,
    });
    const saved = await writer.writeRepair(initial, null);
    assert.ok(saved.ok && saved.value.status === "applied");
    const start = saved.value.head;
    const next = await writer.writeRepair({
      ...initial,
      stateHead: start,
      updatedAt: T0 + 1,
      sequence: initial.sequence + 1,
      work: [{ ...record, updatedAt: record.updatedAt + 1 }],
    }, start);
    assert.ok(next.ok && next.value.status === "applied");

    let now = T0;
    const commands: Array<
      { args: string[]; timeout: number | undefined; at: number }
    > = [];
    const runner: GitRunnerV1 = {
      runGit(args, options) {
        commands.push({ args, timeout: options.timeoutMs, at: now });
        now += 25;
        return real.runGit(args, options);
      },
    };
    const input = {
      profile,
      clock: { now: () => now },
      stepSummaryPath,
      env(name: string) {
        if (name === PRIVATE_GATE_START_HEAD_ENV) return start;
        if (name === PRIVATE_GATE_ENROLLMENT_VARIABLE) return enrollment;
        return undefined;
      },
      gateStore: { scratchDir: `${dir}/journal`, remoteUrl, runner },
    };
    await emitHostedPrivateGateMinutes(input);
    assert.equal(
      commands.filter(({ args }) =>
        args[0] === "fetch" &&
        args.some((arg) => arg.includes(REPAIR_STATE_REF))
      ).length,
      2,
    );
    assert.ok(
      commands.some(({ args }) =>
        args[0] === "merge-base" && args.includes(start)
      ),
    );
    assert.ok(
      commands.some(({ args }) =>
        args[0] === "ls-remote" && args.includes(PRIVATE_GATE_STATE_REF)
      ),
    );
    for (const { args, timeout, at } of commands) {
      assert.equal(timeout, FINALIZE_METRICS_BUDGET_MS - (at - T0), args[0]);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the private cycle reports accepted enrollment without exposing target identity", async () => {
  const path = await Deno.makeTempFile({ dir: "." });
  const messages: string[] = [];
  const originalLog = console.log;
  try {
    console.log = (message) => messages.push(String(message));
    const target = {
      target: { fullName: "example-org/example-product", id: 17 },
      gate: { fullName: `${profile.selfTokenOwner}/example-gate`, id: 19 },
      workflowPath: ".github/workflows/ci.yml",
      workflowBlob: SHA1,
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      ciPaths: [],
    };
    const draining = {
      ...target,
      target: { fullName: "example-org/another-product", id: 23 },
      gate: { fullName: `${profile.selfTokenOwner}/another-gate`, id: 29 },
      admission: "drain",
    };
    for (
      const [raw, count, drainCount] of [
        [undefined, 0, 0],
        ["", 0, 0],
        [JSON.stringify({ version: 1, targets: [] }), 0, 0],
        [JSON.stringify({ version: 1, targets: [target] }), 1, 0],
        [JSON.stringify({ version: 1, targets: [target, draining] }), 2, 1],
      ] as const
    ) {
      await Deno.writeTextFile(path, "");
      messages.length = 0;
      await emitHostedPrivateGateMinutes({
        profile,
        clock: { now: () => T0 },
        stepSummaryPath: path,
        env: (name) =>
          name === PRIVATE_GATE_ENROLLMENT_VARIABLE ? raw : undefined,
        gateStore: {
          scratchDir: "unused",
          remoteUrl: "unused",
          runner: { runGit: forbidden },
        },
      });
      const summary = await Deno.readTextFile(path);
      if (raw) {
        const accepted =
          `Private gate enrollment document accepted (targets=${count}, draining=${drainCount}).`;
        assert(summary.split("\n").includes(accepted), summary);
        assert.deepEqual(messages, [accepted]);
      } else {
        assert.equal(summary, "");
        assert.deepEqual(messages, []);
      }
      assert.doesNotMatch(
        summary,
        /example-product|example-gate|another-product|another-gate/,
      );
    }
  } finally {
    console.log = originalLog;
    await Deno.remove(path);
  }
});
