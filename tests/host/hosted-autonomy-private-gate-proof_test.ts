import assert from "node:assert/strict";
import { runHostedClosurePass } from "../../ops/hosted-autonomy-closure-pass.ts";
import { resolveHostedDelivery } from "../../ops/hosted-autonomy-delivery-proof.ts";
import {
  createHostedAutonomyScopes,
  type HostedAutonomyPassContextV1,
} from "../../ops/hosted-autonomy-scopes.ts";
import type {
  HostedAutonomyDepsV1,
  HostedAutonomyGitHubV1,
} from "../../ops/hosted-autonomy-types.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { SHA2, SHA3, T0 } from "../state/helpers.ts";
import {
  FOREIGN_BRANCH,
  FOREIGN_TASK,
  foreignPullFacts,
  foreignReceipt,
  foreignRecord,
  MERGE,
  OWNER_ISSUE_USER,
} from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot } from "./hosted-autonomy-rig.ts";
import { inheritedDenoCache } from "./private-gate-legacy-tools.ts";

async function checkClosure(enrolled: boolean) {
  const record = foreignRecord({
    nextStep: "blocked",
    blocker: {
      kind: "other",
      since: T0,
      message: "the merge landed off its reviewed base: fixture",
    },
  });
  const pull = foreignPullFacts({
    author: "ubiquity-sentinel[bot]",
    mergedBy: "ubiquity-sentinel[bot]",
  });
  const { rig, github } = await makeRig("missing-gate-landing-proof", {
    repair: repairSnapshot([record], [foreignReceipt()]),
    pull,
    afterMerge: pull,
    defaultBranch: FOREIGN_BRANCH,
    issueFacts: () => ({
      ...FOREIGN_TASK,
      author: OWNER_ISSUE_USER.login,
      authorId: OWNER_ISSUE_USER.id,
      state: "open",
      labels: [],
    }),
  });
  try {
    const surface: HostedAutonomyGitHubV1 = {
      ...github,
      readCommitTree: (revision) =>
        Promise.resolve(revision === MERGE ? SHA3 : SHA2),
      ...(enrolled
        ? {
          privateGate: { evaluate: () => assert.fail("must not start a gate") },
        }
        : {}),
    };
    const repair = await rig.state.readRepair();
    const release = await rig.state.readRelease();
    assert.ok(repair.ok && repair.value.status === "found");
    assert.ok(release.ok && release.value.status === "found");
    const deps: HostedAutonomyDepsV1 = {
      state: rig.state,
      githubFor: () => surface,
      clock: { now: () => T0 + 5_000_000 },
      ciMinutes: INACTIVE_CI_MINUTES,
    };
    const context: HostedAutonomyPassContextV1 = {
      deps,
      ...createHostedAutonomyScopes(deps),
      snapshot: repair.value.snapshot,
      observedHead: repair.value.head,
      initialHead: repair.value.head,
      releaseSnapshot: release.value.snapshot,
      actions: [],
      revisions: [],
      closedIssues: new Set(),
      foreignMerged: new Map(),
      dedicatedReservations: new Set(),
    };
    await runHostedClosurePass(context);
    const current = await rig.state.readRepair();
    assert.ok(current.ok && current.value.status === "found");
    assert.equal(
      current.value.snapshot.work[0].nextStep,
      enrolled ? "blocked" : "done",
    );
    assert.deepEqual(rig.closed, enrolled ? [] : [FOREIGN_TASK.issueNumber]);
    if (enrolled) {
      assert.deepEqual(current.value.snapshot.work[0].blocker, record.blocker);
      assert.equal(context.foreignMerged.size, 0);
      const scope = await context.scopeFor(record.repository);
      assert.equal(
        await resolveHostedDelivery(context, record, scope, pull, "delivery"),
        null,
      );
    }
  } finally {
    await Deno.remove(rig.tmp, { recursive: true });
  }
}

if (import.meta.main) {
  await checkClosure(false);
  await checkClosure(true);
}

Deno.test("launcher closure requires protected landing proof when the shared resolver omits its call", async () => {
  const resolver = new URL(
    "../../ops/hosted-autonomy-delivery-proof.ts",
    import.meta.url,
  );
  const source = await Deno.readTextFile(resolver);
  const oldGuard = "  if (observesHostedPrivateGate(scope)) {";
  const oldStart = source.indexOf(oldGuard);
  const ordinary = "\n  if (isGatewayVpsRepository(record.repository)) {";
  const withoutGate = oldStart === -1
    ? source.replace(
      /await proveHostedPrivateGateLanding\([\s\S]*?\)/,
      "undefined",
    )
    : source.slice(0, oldStart) +
      source.slice(source.indexOf(ordinary, oldStart));
  assert.notEqual(
    withoutGate,
    source,
    "removed exactly the shared resolver's call",
  );
  const rewritten = withoutGate.replaceAll(
    /"(\.\.?\/[^"\n]+\.ts)"/g,
    (_, specifier) => JSON.stringify(new URL(specifier, resolver).href),
  );
  const temp = await Deno.makeTempDir({ prefix: "omitted-gate-proof-" });
  try {
    const mutant = `${temp}/hosted-autonomy-delivery-proof.ts`;
    const imports = `${temp}/imports.json`;
    await Deno.writeTextFile(mutant, rewritten);
    await Deno.writeTextFile(
      imports,
      JSON.stringify({
        imports: { [resolver.href]: `file://${mutant}` },
      }),
    );
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        "--cached-only",
        "--no-check",
        "--no-prompt",
        `--import-map=${imports}`,
        `--allow-read=.,/usr,/bin,${Deno.execPath()},${temp}`,
        "--allow-run",
        "--allow-write",
        "--allow-env=PATH,NODE_V8_COVERAGE",
        import.meta.filename!,
      ],
      clearEnv: true,
      env: {
        DENO_DIR: await inheritedDenoCache(),
        PATH: Deno.env.get("PATH") ?? "",
        TMPDIR: temp,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
