import assert from "node:assert/strict";
import type { GitHubCheckV1 } from "../../src/contracts/ports.ts";
import { privateGateTargetCheckState } from "../../src/repair/private-gate-target-checks.ts";
import {
  checkRunWire,
  commitStatusWire,
  makePort,
  SHA1,
  T0,
} from "./helpers.ts";
import { checksRead, CLOCK } from "./merge-helpers.ts";

const repo = {
  owner: "example-org",
  name: "example-product",
  installationId: 17,
};

Deno.test("an app-less check-run failure survives a same-name commit status", async () => {
  const script = checksRead(
    [checkRunWire({
      name: "validate",
      app: null,
      conclusion: "failure",
      started_at: new Date(T0 + 1).toISOString(),
    })],
    true,
    [commitStatusWire({
      context: "validate",
      state: "success",
      created_at: new Date(T0 + 10).toISOString(),
    })],
  ).map((entry) => ({
    ...entry,
    urlPart: entry.urlPart.replace(
      "/repos/ubiquity-sentinel/sentinel",
      `/repos/${repo.owner}/${repo.name}`,
    ).replace(
      "/check-runs?per_page=100&page=",
      "/check-runs?per_page=100&filter=all&page=",
    ),
  }));
  const { port } = makePort({ clock: CLOCK, script, repository: repo });
  const read = await port.readChecks(SHA1, undefined, { includeAllRuns: true });
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(
    privateGateTargetCheckState(repo, read.value.checks).kind,
    "failed",
  );
});

Deno.test("pending target routing retains exact execution evidence for gate admission", async (t) => {
  const failed: GitHubCheckV1 = {
    name: "validate",
    status: "completed",
    conclusion: "failure",
    head: SHA1,
    startedAt: T0,
    completedAt: T0 + 1,
    app: "github-actions",
    actionsJob: { kind: "executed", runId: 1, attempt: 1 },
  };
  const pending: GitHubCheckV1 = {
    ...failed,
    name: "peer checks",
    app: "peer-checks",
    status: "in_progress",
    conclusion: null,
    completedAt: null,
    actionsJob: undefined,
  };
  const success = {
    ...failed,
    conclusion: "success",
    actionsJob: { kind: "executed", runId: 1, attempt: 2 },
  } as const;
  const cases: readonly [string, GitHubCheckV1[], boolean][] = [
    ["executed failure", [failed], true],
    ["later success in the same run", [failed, success], false],
    [
      "same-name success from a different run",
      [failed, { ...success, actionsJob: { ...success.actionsJob, runId: 2 } }],
      true,
    ],
    [
      "never started",
      [{
        ...failed,
        neverStarted: true,
        actionsJob: { kind: "not_executed", runId: 1, attempt: 1 },
      }],
      false,
    ],
  ];
  for (const [name, checks, blocksDispatch] of cases) {
    await t.step(name, () => {
      assert.deepEqual(
        privateGateTargetCheckState(repo, [...checks, pending]),
        {
          kind: "waiting",
          blocksDispatch,
        },
      );
    });
  }
});
