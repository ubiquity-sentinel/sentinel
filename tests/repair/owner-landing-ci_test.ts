import assert from "node:assert/strict";
import type { GitHubCheckV1 } from "../../src/contracts/ports.ts";
import { decideHeadCiGate } from "../../src/repair/loop-checks.ts";
import { CHECK_POLL_MS } from "../../src/repair/loop-bounds.ts";
import { REPO_2 } from "../budget/helpers.ts";
import { SHA1, SHA3, T0, workRecord } from "../state/helpers.ts";
import { FakeGithub } from "./helpers.ts";
import { positiveLifecycle } from "./loop-candidate-fixtures.ts";
import { deliveryRecord } from "./loop-review-fixtures.ts";
import { makeRig, seededSnapshot } from "./loop-rig.ts";

function job(
  overrides: Partial<GitHubCheckV1> = {},
): GitHubCheckV1 {
  return {
    name: "ci",
    app: "github-actions",
    head: SHA3,
    status: "completed",
    conclusion: "success",
    startedAt: T0,
    completedAt: T0 + 1000,
    ...overrides,
  };
}

const record = deliveryRecord(SHA3, {
  repository: REPO_2,
  ownerLanding: { paths: ["src/auth/"], since: T0 },
});
const github = new FakeGithub({ changedPaths: ["src/auth/session.ts"] });

Deno.test("owner CI: skipped, neutral and non-job successes cannot qualify a protected head", async () => {
  const observations: GitHubCheckV1[][] = [
    [job({ conclusion: "skipped" })],
    [job({ conclusion: "neutral" })],
    [job({ app: undefined })],
    [job({ app: "scanner" }), job({ name: "test", conclusion: "skipped" })],
    [job({
      backup: {
        receipt: "backup-receipt",
        context: "push",
        runnerId: "0123456789abcdef",
        legRunId: 5001,
        legJobId: 6001,
      },
    })],
    [job({ head: SHA1 }), job({ conclusion: "skipped" })],
    [job(), job({ conclusion: "skipped", startedAt: T0 + 2000 })],
  ];
  for (const checks of observations) {
    assert.equal(
      await decideHeadCiGate({ github }, record, checks, REPO_2),
      "wait",
      JSON.stringify(checks),
    );
  }
});

Deno.test("owner CI: only the exact head's latest successful job qualifies, without hiding failures or pending jobs", async () => {
  assert.equal(
    await decideHeadCiGate({ github }, record, [job()], REPO_2),
    "proceed",
  );
  assert.equal(
    await decideHeadCiGate({ github }, record, [
      job({ head: SHA1, conclusion: "failure" }),
      job(),
    ], REPO_2),
    "proceed",
  );
  const failed = await decideHeadCiGate({ github }, record, [
    job(),
    job({ name: "test", conclusion: "failure" }),
  ], REPO_2);
  assert.equal(typeof failed, "object");
  assert.equal(
    await decideHeadCiGate({ github }, record, [
      job(),
      job({ name: "test", status: "in_progress", conclusion: null }),
    ], REPO_2),
    "wait",
  );
  const ordinary = { ...record };
  delete ordinary.ownerLanding;
  assert.equal(
    await decideHeadCiGate({ github }, ordinary, [
      job({ conclusion: "skipped" }),
    ], REPO_2),
    "proceed",
    "the ordinary non-protected CI policy is unchanged",
  );
});

Deno.test("owner CI lifecycle: a reviewed protected PR waits for real head CI, then stays open for its owner", async () => {
  const checks = [job({ conclusion: "skipped" })];
  const rig = await makeRig("ownerlandingci", {
    summaries: false,
    configOverrides: {
      repository: REPO_2,
      protectedPaths: ["src/auth/", ".github/workflows/"],
    },
    model: { changedPaths: ["src/app.ts", "src/auth/session.ts"] },
    github: { checks, candidateLifecycle: positiveLifecycle() },
  });
  try {
    const seeded = await rig.store.writeRepair(
      seededSnapshot([workRecord("issue-41", {
        repository: REPO_2,
        source: { kind: "issue", id: "41", revision: SHA1 },
        related: { incidentId: null, issueNumber: 41 },
        target: {
          base: SHA1,
          branch: "sentinel/repair/issue-41",
          checkpoint: null,
          head: null,
          pr: null,
        },
        nextStep: "work",
      })]),
      null,
    );
    assert.ok(seeded.ok && seeded.value.status === "applied");
    assert.equal((await rig.run()).status, "idle");
    rig.clock.advance(100_000_000 + 1);
    rig.github.completeReview([], rig.clock.now());
    assert.equal((await rig.run()).status, "idle");
    let work = (await rig.snapshot()).work[0]!;
    assert.equal(work.nextStep, "delivery");
    assert.equal(work.wait?.reason, "ci_pending");
    assert.equal(work.intent, null);

    checks.push(job({ name: "old-head-ci", head: SHA1 }));
    rig.clock.advance(CHECK_POLL_MS + 1);
    assert.equal((await rig.run()).status, "idle");
    assert.equal((await rig.snapshot()).work[0]!.wait?.reason, "ci_pending");

    checks.splice(0, checks.length, job());
    rig.clock.advance(CHECK_POLL_MS + 1);
    assert.equal((await rig.run()).status, "idle");
    work = (await rig.snapshot()).work[0]!;
    assert.equal(work.wait?.reason, "manual");
    assert.equal(work.nextStep, "delivery");
    assert.equal(work.intent, null);
    assert.deepEqual(work.ownerLanding?.paths, ["src/auth/"]);

    rig.clock.advance(24 * 60 * 60_000);
    assert.equal((await rig.run()).status, "idle");
    assert.equal((await rig.snapshot()).work[0]!.wait?.reason, "manual");
    const pull = await rig.github.readPullRequest(work.target.pr!);
    assert.ok(pull.ok && pull.value?.state === "open");
    for (const action of ["createPr", "requestReview"]) {
      assert.equal(
        rig.github.calls.filter((call) => call === action).length,
        1,
      );
    }
    assert.equal(rig.github.calls.filter((call) => call === "merge").length, 0);
    assert.equal(
      rig.github.calls.filter((call) => call.startsWith("closeIssue:")).length,
      0,
    );
  } finally {
    await rig.ctx.cleanup();
  }
});
