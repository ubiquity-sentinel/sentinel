import assert from "node:assert/strict";
import { readEnrolledPrivateGateMinutes } from "../../ops/private-gate-minutes-main.ts";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import { SHA1 } from "../state/helpers.ts";

Deno.test("private monthly pacing includes the completed job minutes of a draining gate", async () => {
  const profile = HOSTED_CONTROLLER_PROFILES.find((item) =>
    item.role === "private"
  )!;
  const gate = { id: 16, fullName: `${profile.selfTokenOwner}/example-gate` };
  const wire = {
    id: gate.id,
    full_name: gate.fullName,
    private: true,
    visibility: "private",
  };
  const enrollment = JSON.stringify({
    version: 1,
    targets: [{
      target: { fullName: "example/target", id: 17 },
      gate,
      workflowPath: ".github/workflows/ci.yml",
      workflowBlob: SHA1,
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      expectedJobs: ["validate"],
      ciPaths: [],
      admission: "drain",
    }],
  });
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const encoded = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
  );
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${
    btoa(String.fromCharCode(...encoded))
  }\n-----END PRIVATE KEY-----`;
  const start = "2026-11-02T00:00:00Z";
  const end = "2026-11-02T00:01:01Z";
  const root = `/repos/${gate.fullName}`;
  const grant =
    `/app/installations/${profile.selfInstallationId}/access_tokens`;
  const jobsPath = `${root}/actions/runs/91/attempts/1/jobs`;
  const paths: string[] = [];
  const fetch = globalThis.fetch;
  try {
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      assert.equal(url.origin, "https://api.github.com");
      const path = url.pathname;
      paths.push(path);
      if (path === grant) {
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init.body)), {
          repository_ids: [gate.id],
          permissions: { actions: "read" },
        });
        return Promise.resolve(Response.json({
          token: "fixture-gate-credential",
          expires_at: "2099-01-01T00:00:00Z",
          permissions: { actions: "read" },
        }, { status: 201 }));
      }
      assert.equal(init?.method, "GET");
      switch (path) {
        case "/installation/repositories":
          return Promise.resolve(
            Response.json({ total_count: 1, repositories: [wire] }),
          );
        case root:
          return Promise.resolve(Response.json(wire));
        case `${root}/actions/runs`:
          return Promise.resolve(Response.json({
            total_count: 1,
            workflow_runs: [{
              id: 91,
              run_attempt: 1,
              head_sha: SHA1,
              status: "completed",
              created_at: start,
              updated_at: end,
              repository: wire,
            }],
          }));
        case jobsPath:
          return Promise.resolve(Response.json({
            total_count: 1,
            jobs: [{
              id: 92,
              run_id: 91,
              run_attempt: 1,
              head_sha: SHA1,
              status: "completed",
              conclusion: "success",
              runner_id: 13,
              labels: ["ubuntu-latest"],
              started_at: start,
              completed_at: end,
            }],
          }));
        default:
          return assert.fail(`unexpected pacing read ${path}`);
      }
    };
    const estimate = await readEnrolledPrivateGateMinutes(
      profile,
      enrollment,
      () => privateKey,
      "2026-11-01",
    );
    assert.deepEqual(estimate, { minutes: 2, partial: false });
    assert.deepEqual(paths, [
      grant,
      "/installation/repositories",
      root,
      `${root}/actions/runs`,
      jobsPath,
    ]);
  } finally {
    globalThis.fetch = fetch;
  }
});
