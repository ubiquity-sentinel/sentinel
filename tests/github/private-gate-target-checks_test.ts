import assert from "node:assert/strict";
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
