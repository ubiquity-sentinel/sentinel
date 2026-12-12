/** Offline GitHub responses for the real agent job planner process. */
import assert from "node:assert/strict";
import { asGitSha } from "../../src/contracts/brands.ts";
import {
  HOSTED_CONTROLLER_PROFILE,
  HOSTED_CONTROLLER_RUNTIME_ID,
} from "../../src/contracts/hosted-controller-deployment.ts";
import { SENTINEL_APP_ID } from "../../src/host/hosted-app-grant.ts";
import { sha256Hex } from "../../src/state/state-records.ts";
import { runProof } from "./actions-supervisor-fixture.ts";

const { repository, role } = HOSTED_CONTROLLER_PROFILE;
const controller = `/repos/${repository}`;
const target = "fixture-org/example";
const nativeToken = "agent-job-native-fixture";
const readToken = "agent-job-read-fixture";
const stateSha = "b".repeat(40);
const runtimePath = `hostedRuntimes/${await sha256Hex(
  HOSTED_CONTROLLER_RUNTIME_ID,
)}.json`;
const now = Date.UTC(2026, 10, 30);
Date.now = () => now;

globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const auth = request.headers.get("authorization");
  assert.equal(url.origin, "https://api.github.com");
  let body: unknown;
  if (url.pathname === controller) {
    assert.equal(auth, `Bearer ${nativeToken}`);
    body = { full_name: repository, visibility: "private", private: true };
  } else if (
    url.pathname === controller + "/collaborators/fixture-user/permission"
  ) {
    assert.equal(auth, `Bearer ${nativeToken}`);
    body = {
      permission: "write",
      user: { login: "fixture-user", type: "User" },
    };
  } else if (
    url.pathname === controller + "/git/ref/heads/sentinel-state/release"
  ) {
    assert.equal(auth, `Bearer ${nativeToken}`);
    body = {
      ref: "refs/heads/sentinel-state/release",
      object: { type: "commit", sha: stateSha },
    };
  } else if (url.pathname === `${controller}/contents/${runtimePath}`) {
    assert.equal(auth, `Bearer ${nativeToken}`);
    assert.equal(url.search, `?ref=${stateSha}`);
    const revision = asGitSha(Deno.env.get("AGENT_JOBS_CONTROL_SHA") ?? "");
    const started = now - 60_000;
    const execution = {
      id: "101:1:repair",
      runId: 101,
      runAttempt: 1,
      launcherSha: revision,
      purpose: "ordinary" as const,
      revision,
      generation: 1,
      releaseId: null,
      createdAt: started,
    };
    body = {
      type: "file",
      path: runtimePath,
      encoding: "base64",
      content: btoa(JSON.stringify({
        version: "v1",
        kind: "hosted_runtime",
        id: HOSTED_CONTROLLER_RUNTIME_ID,
        activeRevision: revision,
        generation: execution.generation,
        lastHealthyProof: runProof(execution, "healthy"),
        lastExecutionProof: null,
        nextOrdinaryAt: now,
        execution: null,
        createdAt: started,
        updatedAt: now,
      })),
    };
  } else if (url.pathname === `/repos/${target}/installation`) {
    assert.match(auth ?? "", /^Bearer ey/);
    body = {
      id: 201,
      app_id: SENTINEL_APP_ID,
      account: { login: "fixture-org" },
      permissions: { contents: "write" },
      suspended_at: null,
    };
  } else if (url.pathname === "/app/installations/201/access_tokens") {
    assert.equal(request.method, "POST");
    assert.match(auth ?? "", /^Bearer ey/);
    return request.json().then((input) => {
      assert.deepEqual(input, {
        repositories: ["example"],
        permissions: { contents: "read" },
      });
      return Response.json({
        token: readToken,
        permissions: { contents: "read" },
        repositories: [{ full_name: target }],
        expires_at: "2026-12-01T00:00:00Z",
      });
    });
  } else if (url.pathname === `/repos/${target}`) {
    assert.equal(
      auth,
      `Bearer ${role === "private" ? readToken : nativeToken}`,
    );
    body = {
      full_name: target,
      default_branch: "main",
      visibility: role,
      private: role === "private",
    };
  } else if (url.pathname === `/repos/${target}/branches/main`) {
    assert.equal(
      auth,
      `Bearer ${role === "private" ? readToken : nativeToken}`,
    );
    body = { name: "main", commit: { sha: Deno.env.get("GITHUB_SHA") } };
  } else {
    throw new Error(
      `unexpected fixture request: ${request.method} ${url.pathname}`,
    );
  }
  assert.equal(request.method, "GET");
  return Promise.resolve(Response.json(body));
};
