import { fixtureSymlink, testDir } from "./backup-ci-test-repo.ts";
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  HOSTED_CONTROLLER_PROFILES,
  PUBLIC_CONTROLLER_PROFILE,
} from "../../src/contracts/hosted-controller-deployment.ts";
import type { PrivateGateEnrollmentV1 } from "../../src/contracts/private-gate.ts";
import { createInjectedJwtSigner } from "../../src/github/auth.ts";
import type { HttpRequestV1 } from "../../src/github/http.ts";
import { SENTINEL_APP_ID } from "../../src/host/hosted-app-grant.ts";
import {
  consumePrivateGateTokenFileV1,
  mintPrivateGateAppTokenV1,
  PRIVATE_GATE_TOKEN_FILE_PREFIX,
  readPrivateGateTokenFileV1,
} from "../../src/host/private-gate-token.ts";

const profile = HOSTED_CONTROLLER_PROFILES[1];
const enrollment: PrivateGateEnrollmentV1 = {
  target: { fullName: "example-target/application", id: 51 },
  gate: { fullName: `${profile.selfTokenOwner}/example-gate`, id: 96 },
  workflowPath: ".github/workflows/ci.yml",
  workflowBlob: "a".repeat(40) as GitSha,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  exclusiveBaseWriterWindow: true,
};
const now = () => Date.parse("2026-01-01T00:00:00Z");
const token = "fixture-gate-credential";
const jwt = "fixture-app-jwt";
const signer = createInjectedJwtSigner((claims) => {
  assert.equal(claims.iss, String(SENTINEL_APP_ID));
  return Promise.resolve(jwt);
});
const wireRepo = {
  id: enrollment.gate.id,
  full_name: enrollment.gate.fullName,
  private: true,
  visibility: "private",
};
const response = (status: number, json: unknown) => ({
  status,
  headers: new Headers(),
  bodyText: JSON.stringify(json),
});

Deno.test("private gate mount requests only the enrolled installation, repository and mode permissions", async () => {
  const cases = {
    read: { actions: "read" },
    verify: { actions: "read", contents: "read" },
    write: { actions: "write", contents: "write", workflows: "write" },
  } as const;
  for (const mode of ["read", "verify", "write"] as const) {
    const calls: HttpRequestV1[] = [];
    const result = await mintPrivateGateAppTokenV1(
      profile,
      enrollment,
      signer,
      mode,
      (request) => {
        calls.push(request);
        return Promise.resolve(
          request.method === "POST"
            ? response(201, {
              token,
              expires_at: "2026-01-01T01:00:00Z",
              permissions: { ...cases[mode], metadata: "read" },
            })
            : response(200, { total_count: 1, repositories: [wireRepo] }),
        );
      },
      now,
    );
    assert.equal(result, token);
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
      [
        "POST",
        `https://api.github.com/app/installations/${profile.selfInstallationId}/access_tokens`,
      ],
      ["GET", "https://api.github.com/installation/repositories?per_page=100"],
    ]);
    assert.deepEqual(JSON.parse(calls[0].body!), {
      repository_ids: [enrollment.gate.id],
      permissions: cases[mode],
    });
    assert.equal(calls[0].headers.get("authorization"), `Bearer ${jwt}`);
    assert.equal(calls[1].headers.get("authorization"), `Bearer ${token}`);
  }
});

Deno.test("private gate mint refuses public, widened, wrong-id and non-private scopes", async () => {
  let calls = 0;
  const proof =
    (permissions: Record<string, string>, repositories: unknown[]) =>
    async (request: HttpRequestV1) => {
      calls++;
      await Promise.resolve();
      return request.method === "POST"
        ? response(201, {
          token,
          expires_at: "2026-01-01T01:00:00Z",
          permissions,
        })
        : response(200, { total_count: repositories.length, repositories });
    };
  const expected = { actions: "read", metadata: "read" };
  assert.equal(
    await mintPrivateGateAppTokenV1(
      PUBLIC_CONTROLLER_PROFILE,
      enrollment,
      signer,
      "read",
      proof(expected, [wireRepo]),
      now,
    ),
    null,
  );
  assert.equal(calls, 0);
  const cases = [
    proof({ ...expected, contents: "write" }, [wireRepo]),
    proof(expected, [wireRepo, { ...wireRepo, id: 99 }]),
    proof(expected, [{ ...wireRepo, id: 99 }]),
    proof(expected, [{ ...wireRepo, visibility: "public", private: false }]),
  ];
  for (const http of cases) {
    assert.equal(
      await mintPrivateGateAppTokenV1(
        profile,
        enrollment,
        signer,
        "read",
        http,
        now,
      ),
      null,
    );
  }
});

Deno.test("gate credential reader trusts only a regular owner-only file", async () => {
  const root = await testDir("private-gate-token");
  try {
    const path = `${root}/${PRIVATE_GATE_TOKEN_FILE_PREFIX}fixture`;
    await Deno.writeTextFile(
      path,
      JSON.stringify({ [enrollment.gate.id]: token }),
      { mode: 0o600 },
    );
    assert.equal(readPrivateGateTokenFileV1(path)?.[enrollment.gate.id], token);
    await Deno.chmod(path, 0o640);
    assert.equal(readPrivateGateTokenFileV1(path), null);
    await Deno.chmod(path, 0o600);
    const link = `${root}/${PRIVATE_GATE_TOKEN_FILE_PREFIX}link`;
    await fixtureSymlink(path, link);
    assert.equal(consumePrivateGateTokenFileV1(link), null);
    assert.equal(readPrivateGateTokenFileV1(path)?.[enrollment.gate.id], token);
    assert.equal(
      consumePrivateGateTokenFileV1(path)?.[enrollment.gate.id],
      token,
    );
    assert.equal(readPrivateGateTokenFileV1(path), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
