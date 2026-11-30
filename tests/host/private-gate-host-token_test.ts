import { fixtureSymlink, testDir } from "./backup-ci-test-repo.ts";
import assert from "node:assert/strict";
import { preparePrivateGateWorkflowTokensV1 } from "../../ops/private-gate-token.ts";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  HOSTED_CONTROLLER_PROFILES,
  PUBLIC_CONTROLLER_PROFILE,
} from "../../src/contracts/hosted-controller-deployment.ts";
import type { PrivateGateEnrollmentV1 } from "../../src/contracts/private-gate.ts";
import { readPrivateGateEnrollmentV1 } from "../../src/contracts/private-gate-enrollment.ts";
import { createInjectedJwtSigner } from "../../src/github/auth.ts";
import type { HttpRequestV1 } from "../../src/github/http.ts";
import { SENTINEL_APP_ID } from "../../src/host/hosted-app-grant.ts";
import {
  consumePrivateGateTokenFileV1,
  mintPrivateGateAppTokenV1,
  PRIVATE_GATE_TOKEN_FILE_PREFIX,
  type PrivateGateTokenModeV1,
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
  ciPaths: [],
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

Deno.test("private gate landing mint grants pull-request read only on the enrolled target", async () => {
  const requests: HttpRequestV1[] = [];
  const targetInstallation = 51;
  const permissions = { contents: "read", pull_requests: "read" };
  const minted = await mintPrivateGateAppTokenV1(
    profile,
    enrollment,
    signer,
    "landing" as PrivateGateTokenModeV1,
    (request) => {
      requests.push(request);
      if (
        request.url.endsWith(
          `/repos/${enrollment.target.fullName}/installation`,
        )
      ) {
        return Promise.resolve(response(200, {
          id: targetInstallation,
          app_id: SENTINEL_APP_ID,
          account: { login: enrollment.target.fullName.split("/")[0] },
        }));
      }
      if (request.method === "POST") {
        return Promise.resolve(response(201, {
          token,
          expires_at: "2026-01-01T01:00:00Z",
          permissions,
        }));
      }
      return Promise.resolve(response(200, {
        total_count: 1,
        repositories: [{
          id: enrollment.target.id,
          full_name: enrollment.target.fullName,
          private: true,
          visibility: "private",
        }],
      }));
    },
    now,
  );
  assert.equal(minted, token);
  const post = requests.find(({ method }) => method === "POST");
  assert.ok(post);
  assert.ok(
    post.url.endsWith(
      `/app/installations/${targetInstallation}/access_tokens`,
    ),
  );
  assert.deepEqual(JSON.parse(post.body!), {
    repository_ids: [enrollment.target.id],
    permissions,
  });
});

Deno.test("finalize only mints gate and landing tokens for individually enrolled repositories", async () => {
  const peer: PrivateGateEnrollmentV1 = {
    ...enrollment,
    target: { fullName: "example-target/another-product", id: 53 },
    gate: { fullName: `${profile.selfTokenOwner}/another-gate`, id: 98 },
  };
  const configured = [enrollment, peer];
  const repos = new Map(configured.flatMap(({ target, gate }) => [
    [target.id, target] as const,
    [gate.id, gate] as const,
  ]));
  const grantBodies: unknown[] = [];
  let signerReads = 0;
  const run = (raw: string | undefined) =>
    preparePrivateGateWorkflowTokensV1(
      profile,
      readPrivateGateEnrollmentV1(profile, raw).enrollments,
      "read",
      () => {
        signerReads++;
        return signer;
      },
      (request) => {
        if (request.url.endsWith("/installation")) {
          return Promise.resolve(response(200, {
            id: 59,
            app_id: SENTINEL_APP_ID,
            account: { login: "example-target" },
          }));
        }
        if (request.method === "POST") {
          const grant = JSON.parse(request.body!) as {
            repository_ids: number[];
            permissions: Record<string, string>;
          };
          grantBodies.push(grant);
          return Promise.resolve(response(201, {
            token: `fixture-token-${grant.repository_ids[0]}`,
            expires_at: "2026-01-01T01:00:00Z",
            permissions: grant.permissions,
          }));
        }
        const authorization = request.headers.get("authorization") ?? "";
        const id = Number(
          authorization.slice(authorization.lastIndexOf("-") + 1),
        );
        const repo = repos.get(id);
        assert(repo);
        return Promise.resolve(response(200, {
          total_count: 1,
          repositories: [{
            id,
            full_name: repo.fullName,
            private: true,
            visibility: "private",
          }],
        }));
      },
      now,
    );
  for (const raw of [undefined, ""]) {
    assert.deepEqual(await run(raw), { tokens: {}, unavailable: false });
  }
  assert.equal(signerReads, 0);
  assert.deepEqual(grantBodies, []);
  const enabled = await run(
    JSON.stringify({ version: 1, targets: configured }),
  );
  assert.deepEqual(
    enabled.tokens,
    Object.fromEntries(
      [...repos.keys()].map((id) => [id, `fixture-token-${id}`]),
    ),
  );
  assert.equal(enabled.unavailable, false);
  assert.equal(signerReads, 1);
  assert.deepEqual(
    grantBodies,
    configured.flatMap(({ gate, target }) => [
      { repository_ids: [gate.id], permissions: { actions: "read" } },
      {
        repository_ids: [target.id],
        permissions: { contents: "read", pull_requests: "read" },
      },
    ]),
  );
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
