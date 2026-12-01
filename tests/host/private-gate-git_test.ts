import assert from "node:assert/strict";
import { parseOwnerLandingV1 } from "../../src/contracts/owner-landing.ts";
import { MaxItems } from "../../src/contracts/validation.ts";
import {
  backupCiFetchAuthEnv,
  type BackupCiGitV1,
  createBackupCiGit,
} from "../../ops/backup-ci-materialize.ts";
import { asGitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import type {
  PrivateGateEnrollmentV1,
  PrivateGateRepositoryV1,
  PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { createPrivateGateGitV1 } from "../../src/host/private-gate-git.ts";
import { fixtureGit, targetRepo } from "./backup-ci-test-repo.ts";

const TARGET = { fullName: "fixture/target", id: 1201 };
const GATE = { fullName: "fixture/gate", id: 1202 };
const TARGET_TOKEN = "synthetic-target-read";
const GATE_TOKEN = "synthetic-gate-write";
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const WORKFLOW = `on:
  push:
    branches: [development]
  pull_request:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  validation:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567
        with:
          persist-credentials: false
      - run: exit 57
`;
const WORKFLOW_ID = 44;
const PR = 15;
const allowStage = () => Promise.resolve(portOk(undefined));

function github(repository: PrivateGateRepositoryV1) {
  return `https://github.com/${repository.fullName}.git`;
}

interface FixtureOptions {
  gateWire?: Record<string, unknown>;
  reversedParents?: boolean;
  defaultWorkflow?: string;
  candidateFiles?: Record<string, string>;
  loseReply?: boolean;
  race?: boolean;
  moveDefaultDuringExport?: boolean;
  remainingMs?: () => number;
}

async function rig(options: FixtureOptions = {}) {
  const target = await targetRepo("private-gate-target-");
  const gate = await targetRepo("private-gate-stage-");
  const close = () => Promise.all([target.close(), gate.close()]);
  try {
    const seed = await target.commit({
      [WORKFLOW_PATH]: WORKFLOW,
      "src/common.ts": "export const common = 1;",
      "scripts/ci/test.ts": "export const test = 1;",
    });
    const base = await target.commit({ "src/base.ts": "base-only file" });
    const head = await target.commit(
      { "src/head.ts": "head-only file", ...options.candidateFiles },
      { parent: seed },
    );
    const work = `${target.root}/work`;
    await fixtureGit(work, ["checkout", "--quiet", "--detach", base]);
    await fixtureGit(work, ["merge", "--quiet", "--no-edit", head]);
    const merged = asGitSha(await fixtureGit(work, ["rev-parse", "HEAD"]));
    const tree = asGitSha(
      await fixtureGit(work, ["rev-parse", `${merged}^{tree}`]),
    );
    const preview = options.reversedParents
      ? asGitSha(
        await fixtureGit(work, [
          "commit-tree",
          tree,
          "-p",
          head,
          "-p",
          base,
          "-m",
          "reversed",
        ]),
      )
      : merged;
    await fixtureGit(work, [
      "push",
      "--quiet",
      target.remote,
      `${base}:refs/heads/development`,
      `${head}:refs/heads/candidate`,
      `${preview}:refs/pull/${PR}/merge`,
    ]);
    const gateDefault = await gate.commit({
      [WORKFLOW_PATH]: options.defaultWorkflow ?? WORKFLOW,
    });
    await fixtureGit(gate.remote, [
      "update-ref",
      "refs/heads/bootstrap",
      gateDefault,
    ]);
    await fixtureGit(gate.remote, [
      "symbolic-ref",
      "HEAD",
      "refs/heads/bootstrap",
    ]);

    const git = createBackupCiGit(target.root);
    const remoteCalls: {
      args: string[];
      env?: Readonly<Record<string, string>>;
    }[] = [];
    const gitCalls: string[][] = [];
    const gitTimeouts: (number | undefined)[] = [];
    const readbacks: string[] = [];
    const pushErrors: string[] = [];
    let pushes = 0;
    let movedDefault = false;
    const fixtureGitPort: BackupCiGitV1 = {
      async runGit(args, opts) {
        gitCalls.push(args);
        gitTimeouts.push(opts.timeoutMs);
        const remote = args.find((arg) =>
          arg === github(TARGET) || arg === github(GATE)
        );
        if (!remote) {
          if (
            options.moveDefaultDuringExport && !movedDefault &&
            args.includes("fetch") &&
            args.includes("refs/private-gate/export:refs/private-gate/export")
          ) {
            movedDefault = true;
            const next = await gate.commit({ "README.md": "new gate default" });
            await fixtureGit(gate.remote, [
              "update-ref",
              "refs/heads/bootstrap",
              next,
            ]);
          }
          return git.runGit(args, opts);
        }
        remoteCalls.push({ args, env: opts.env });
        const isTarget = remote === github(TARGET);
        assert.equal(
          opts.env?.GIT_CONFIG_VALUE_0,
          backupCiFetchAuthEnv(isTarget ? TARGET_TOKEN : GATE_TOKEN)
            .GIT_CONFIG_VALUE_0,
        );
        assert.equal(opts.env?.GIT_CONFIG_KEY_0, `http.${remote}.extraheader`);
        assert(
          !args.some((arg) =>
            arg.includes(TARGET_TOKEN) || arg.includes(GATE_TOKEN)
          ),
        );
        const push = args.includes("push");
        if (push) {
          assert.equal(isTarget, false);
          pushes++;
          if (options.race) {
            const fullRef = args.at(-1)?.split(":").at(-1);
            assert(fullRef);
            await fixtureGit(gate.remote, ["update-ref", fullRef, gateDefault]);
          }
        }
        const result = await git.runGit([
          "-c",
          "protocol.file.allow=always",
          ...args.map((arg) =>
            arg === remote ? (isTarget ? target.url : gate.url) : arg
          ),
        ], opts);
        if (push && !result.ok) pushErrors.push(result.stderr);
        if (push && options.loseReply) {
          throw new Error("simulated lost response");
        }
        return result;
      },
    };
    const staging = createPrivateGateGitV1({
      git: fixtureGitPort,
      remainingMs: options.remainingMs,
      tempRoot: target.root,
      targetToken: () => Promise.resolve(TARGET_TOKEN),
      gateToken: () => Promise.resolve(GATE_TOKEN),
      readRepository(repository, side, token) {
        assert.deepEqual(repository, side === "target" ? TARGET : GATE);
        assert.equal(token, side === "target" ? TARGET_TOKEN : GATE_TOKEN);
        readbacks.push(side);
        return Promise.resolve({
          id: repository.id,
          full_name: repository.fullName,
          private: true,
          visibility: "private",
          default_branch: side === "target" ? "development" : "bootstrap",
          ...(side === "gate" ? options.gateWire : {}),
        });
      },
    });
    const subject: PrivateGateSubjectV1 = {
      workId: "fixture-work",
      pullNumber: PR,
      issueNumber: 21,
      taskDigest: "ab".repeat(32),
      base,
      head,
      baseRef: "development",
      headRef: "candidate",
    };
    const enrollment: PrivateGateEnrollmentV1 = {
      target: TARGET,
      gate: GATE,
      workflowPath: WORKFLOW_PATH,
      workflowBlob: asGitSha(
        await fixtureGit(work, ["rev-parse", `${base}:${WORKFLOW_PATH}`]),
      ),
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      ciPaths: ["scripts/ci"],
    };
    return {
      staging,
      enrollment,
      subject,
      preview,
      tree,
      target,
      gate,
      gateDefault,
      readbacks,
      remoteCalls,
      gitCalls,
      gitTimeouts,
      pushErrors,
      pushes: () => pushes,
      prepare: () => staging.prepare(enrollment, subject, WORKFLOW_ID),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

Deno.test("private gate exports only the exact GitHub merge tree and recovers a lost push", async () => {
  const fixture = await rig({
    loseReply: true,
    gateWire: { full_name: "Fixture/Gate" },
  });
  try {
    const plan = await fixture.prepare();
    assert(plan.ok, JSON.stringify(plan));
    const { request } = plan.value;
    assert.deepEqual(await fixture.prepare(), plan);
    assert.equal(request.binding.tree, fixture.tree);
    assert.notEqual(
      request.binding.tree,
      await fixtureGit(fixture.target.remote, [
        "rev-parse",
        `${fixture.subject.head}^{tree}`,
      ]),
    );
    assert.equal(fixture.pushes(), 0);
    assert(
      fixture.remoteCalls.some(({ args }) =>
        args.some((arg) => arg.startsWith(`refs/pull/${PR}/merge:`))
      ),
    );

    const first = await fixture.staging.stage(
      fixture.enrollment,
      plan.value,
      allowStage,
    );
    assert(first.ok, JSON.stringify({ first, pushErrors: fixture.pushErrors }));
    assert.deepEqual(
      await fixture.staging.stage(fixture.enrollment, plan.value, allowStage),
      { ok: true, value: undefined },
    );
    assert.equal(fixture.pushes(), 1);
    const gate = fixture.gate.remote;
    assert.equal(
      await fixtureGit(gate, ["rev-parse", `refs/heads/${request.ref}`]),
      request.commit,
    );
    assert.equal(
      await fixtureGit(gate, ["rev-parse", `${request.commit}^{tree}`]),
      fixture.tree,
    );
    assert.equal(
      await fixtureGit(gate, ["rev-list", "--parents", request.commit]),
      request.commit,
    );
    assert.equal(
      await fixtureGit(gate, ["rev-parse", "HEAD"]),
      fixture.gateDefault,
    );
    for (
      const history of [
        fixture.subject.base,
        fixture.subject.head,
        fixture.preview,
      ]
    ) {
      await assert.rejects(fixtureGit(gate, ["cat-file", "-e", history]));
    }
    assert(!fixture.gitCalls.some((args) => args.includes("checkout")));
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate's create-only lease never replaces an occupied ref", async () => {
  const fixture = await rig({ race: true });
  try {
    const plan = await fixture.prepare();
    assert(plan.ok, JSON.stringify(plan));
    const { request } = plan.value;
    const outcome = await fixture.staging.stage(
      fixture.enrollment,
      plan.value,
      allowStage,
    );
    assert(!outcome.ok);
    assert.equal(outcome.error.detail, "gate_stage_unproven");
    assert.equal(fixture.pushes(), 1);
    const ref = `refs/heads/${request.ref}`;
    assert.equal(
      await fixtureGit(fixture.gate.remote, ["rev-parse", ref]),
      fixture.gateDefault,
    );
    const replay = await fixture.staging.stage(
      fixture.enrollment,
      plan.value,
      allowStage,
    );
    assert(!replay.ok);
    assert.equal(replay.error.detail, "gate_ref_conflict");
    assert.equal(fixture.pushes(), 1);
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate gives every staging and proof subprocess the live operation deadline", async () => {
  let remaining = 5_000;
  const fixture = await rig({ remainingMs: () => remaining-- });
  try {
    const prepared = await fixture.prepare();
    assert(prepared.ok);
    assert(fixture.gitTimeouts.length > 0);
    assert.deepEqual(
      fixture.gitTimeouts,
      fixture.gitCalls.map((_, index) => 5_000 - index),
    );
    const commands = fixture.gitCalls.length;
    remaining = 0;
    const staged = await fixture.staging.stage(
      fixture.enrollment,
      prepared.value,
      allowStage,
    );
    assert(!staged.ok);
    assert.equal(fixture.gitCalls.length, commands);
    assert.equal(fixture.pushes(), 0);
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate requalifies a default branch tip that moved during export", async () => {
  const fixture = await rig({ moveDefaultDuringExport: true });
  try {
    const original = await fixture.prepare();
    assert(original.ok);
    const outdated = await fixture.staging.stage(
      fixture.enrollment,
      original.value,
      allowStage,
    );
    assert(!outdated.ok);
    assert.equal(outdated.error.detail, "gate_default_tip_changed");
    assert.equal(fixture.pushes(), 0);

    const refreshed = await fixture.prepare();
    assert(refreshed.ok);
    assert.deepEqual(refreshed.value.request, original.value.request);
    assert.notEqual(
      refreshed.value.defaultTip.commit,
      original.value.defaultTip.commit,
    );
    assert.deepEqual(
      await fixture.staging.stage(
        fixture.enrollment,
        refreshed.value,
        allowStage,
      ),
      { ok: true, value: undefined },
    );
    assert.equal(fixture.pushes(), 1);
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate checks live admission after exporting and before creating the stage ref", async () => {
  const fixture = await rig();
  try {
    const plan = await fixture.prepare();
    assert(plan.ok);
    let guarded = false;
    const refused = await fixture.staging.stage(
      fixture.enrollment,
      plan.value,
      () => {
        guarded = true;
        assert(fixture.gitCalls.some((args) =>
          args.includes("fetch") &&
          args.some((arg) => arg.includes("refs/private-gate/export:"))
        ));
        assert.equal(fixture.pushes(), 0);
        return Promise.resolve(
          portError("conflict", "edited task after export"),
        );
      },
    );
    assert(guarded);
    assert.deepEqual(refused, {
      ok: false,
      error: { kind: "conflict", detail: "edited task after export" },
    });
    assert.equal(fixture.pushes(), 0);
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate rejects the wrong parent order and a base that moved after preparation", async () => {
  const reversed = await rig({ reversedParents: true });
  try {
    const result = await reversed.prepare();
    assert(!result.ok);
    assert.equal(result.error.detail, "gate_merge_preview_stale");
    assert.equal(reversed.pushes(), 0);
  } finally {
    await reversed.close();
  }

  const moved = await rig();
  try {
    const result = await moved.prepare();
    assert(result.ok, JSON.stringify(result));
    await fixtureGit(moved.target.remote, [
      "update-ref",
      "refs/heads/development",
      moved.subject.head,
    ]);
    const stage = await moved.staging.stage(
      moved.enrollment,
      result.value,
      allowStage,
    );
    assert(!stage.ok);
    assert.equal(stage.error.detail, "gate_merge_preview_stale");
    assert.equal(moved.pushes(), 0);
  } finally {
    await moved.close();
  }
});

Deno.test("private gate holds changed CI and workflow re-enrollment separately", async () => {
  const candidateCases: [Record<string, string>, string][] = [
    [{ [WORKFLOW_PATH]: WORKFLOW.replace("exit 57", "exit 0") }, ".github"],
    [{ "scripts/ci/test.ts": "changed CI control" }, "scripts/ci"],
    [{ ".GITHUB/new-control": "changed executable path" }, ".github"],
    [{ "src/malformed\nname": "unsafe path fails closed" }, "."],
  ];
  for (const [candidateFiles, expectedPrefix] of candidateCases) {
    const changed = await rig({
      candidateFiles: {
        "src/ordinary.ts": "ordinary change",
        ...candidateFiles,
      },
    });
    try {
      const result = await changed.prepare();
      assert(!result.ok, JSON.stringify(result));
      assert.equal(result.error.detail, "gate_changed_ci");
      assert.deepEqual(result.error.changedPaths, [expectedPrefix]);
      assert.equal(changed.pushes(), 0);
    } finally {
      await changed.close();
    }
  }

  const pinned = await rig({
    candidateFiles: { "scripts/ci/test.ts": "changed CI and stale enrollment" },
  });
  try {
    const result = await pinned.staging.prepare(
      {
        ...pinned.enrollment,
        workflowBlob: asGitSha("cd".repeat(20)),
      },
      pinned.subject,
      WORKFLOW_ID,
    );
    assert(!result.ok);
    assert.equal(result.error.detail, "gate_workflow_blob_changed");
  } finally {
    await pinned.close();
  }
});

Deno.test("private gate checks both repo identities and default triggers before target Git reads", async () => {
  for (
    const gateWire of [
      { id: 9001 },
      { private: false, visibility: "public" },
      { private: true, visibility: "internal" },
      { private: false, visibility: "private" },
      { full_name: "fixture/other" },
    ]
  ) {
    const fixture = await rig({ gateWire });
    try {
      const result = await fixture.prepare();
      assert(!result.ok);
      assert.equal(result.error.detail, "gate_repository_unproven");
      assert.deepEqual(fixture.readbacks, ["target", "gate"]);
      assert.equal(fixture.remoteCalls.length, 0);
    } finally {
      await fixture.close();
    }
  }

  for (
    const defaultWorkflow of [
      WORKFLOW.replace("  pull_request:", "  workflow_run:"),
      WORKFLOW.replace("  pull_request:", "  schedule:"),
    ]
  ) {
    const fixture = await rig({ defaultWorkflow });
    try {
      const result = await fixture.prepare();
      assert(!result.ok);
      assert.equal(result.error.detail, "gate_default_workflows_unproven");
      assert(
        fixture.remoteCalls.every(({ args }) => !args.includes(github(TARGET))),
      );
    } finally {
      await fixture.close();
    }
  }
});

Deno.test("private gate base attribution stages the exact base tree independently of a candidate", async () => {
  const fixture = await rig();
  try {
    const planned = await fixture.staging.prepare(
      fixture.enrollment,
      fixture.subject,
      WORKFLOW_ID,
      "base",
    );
    assert(planned.ok);
    const { request } = planned.value;
    const baseTree = await fixtureGit(fixture.target.remote, [
      "rev-parse",
      `${fixture.subject.base}^{tree}`,
    ]);
    assert.equal(request.binding.kind, "base");
    assert.equal(request.binding.tree, baseTree);
    assert.notEqual(request.binding.tree, fixture.tree);

    const other = {
      ...fixture.subject,
      workId: "another-repair",
      issueNumber: 23,
      pullNumber: 24,
    };
    const reused = await fixture.staging.prepare(
      fixture.enrollment,
      other,
      WORKFLOW_ID,
      "base",
    );
    assert(reused.ok);
    assert.deepEqual(reused.value.request, request);
    assert.deepEqual(
      await fixture.staging.stage(fixture.enrollment, reused.value, allowStage),
      { ok: true, value: undefined },
    );
    assert.equal(
      await fixtureGit(fixture.gate.remote, [
        "rev-parse",
        `${request.commit}^{tree}`,
      ]),
      baseTree,
    );
    assert.equal(
      await fixtureGit(fixture.gate.remote, [
        "rev-list",
        "--parents",
        request.commit,
      ]),
      request.commit,
    );
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate observes a default tip that moves during the final staging admission read", async () => {
  const fixture = await rig();
  try {
    const planned = await fixture.prepare();
    assert(planned.ok);
    const result = await fixture.staging.stage(
      fixture.enrollment,
      planned.value,
      async () => {
        const moved = await fixture.gate.commit({ "README.md": "new default" });
        await fixtureGit(fixture.gate.remote, [
          "update-ref",
          "refs/heads/bootstrap",
          moved,
        ]);
        return portOk(undefined);
      },
    );
    assert(!result.ok);
    assert.equal(result.error.detail, "gate_default_tip_changed");
    assert.equal(fixture.pushes(), 0);
  } finally {
    await fixture.close();
  }
});

Deno.test("private gate holds a large CI change using the bounded matching path prefixes", async () => {
  const candidateFiles = Object.fromEntries(
    Array.from({ length: MaxItems.protectedPaths + 1 }, (_, index) => [
      `scripts/ci/check-${index}.ts`,
      "export const example = true;\n",
    ]),
  );
  const fixture = await rig({
    candidateFiles: {
      ...candidateFiles,
      ".GITHUB/ci-control.ts": "ordinary CI change",
    },
  });
  try {
    const result = await fixture.prepare();
    assert(!result.ok);
    assert.equal(result.error.detail, "gate_changed_ci");
    const saved = parseOwnerLandingV1({
      paths: result.error.changedPaths,
      since: 1,
    }, "$.ownerLanding");
    assert.deepEqual(saved.paths, [".github", "scripts/ci"]);
    assert.equal(fixture.pushes(), 0);
  } finally {
    await fixture.close();
  }
});
