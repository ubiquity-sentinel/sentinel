import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateBindingV1,
  type PrivateGateEnrollmentV1,
  privateGateKey,
  privateGateRef,
  privateGateRequestForGeneration,
  type PrivateGateRequestV1,
  type PrivateGateRunV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import type { FetchLikeV1 } from "../../src/github/http.ts";
import { createPrivateGateRestV1 } from "../../src/github/private-gate-rest.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import {
  CI_LOG_TAIL_BYTES,
  MAX_CI_CHECK_SHARE_CHARS,
} from "../../src/repair/ci-evidence-types.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import { makeRemoteCtx, testGitEnv } from "../state/helpers.ts";

const allowWrite = () => Promise.resolve(portOk(undefined));
const sha = (hex: string) => hex.repeat(40) as GitSha;
const TARGET = { fullName: "target-org/source-repo", id: 101 };
const GATE = { fullName: "gate-org/gate-repo", id: 202 };
const BASE = sha("a");
const HEAD = sha("b");
const TREE = sha("c");
const COMMIT = sha("d");
const BLOB = sha("e");
const BASE_TREE = sha("f");
const DOT_GITHUB = sha("1");
const WORKFLOWS = sha("2");
const PATH = ".github/workflows/ci.yml";
const WORKFLOW_ID = 303;
const DEFAULT_TIP = { branch: "gate-default", commit: sha("e") };
const APP = { id: 404, login: "test-app[bot]", appId: 505 };
const RUN: PrivateGateRunV1 = { id: 606, runNumber: 10, attempt: 1 };
const STARTED = "2026-01-01T12:00:00Z";
const COMPLETED = "2026-01-01T12:01:00Z";
const TARGET_SCOPE = `/repos/${TARGET.fullName}`;
const GATE_SCOPE = `/repos/${GATE.fullName}`;
const ATTEMPT = `/actions/runs/${RUN.id}/attempts/${RUN.attempt}`;
const ENROLLMENT: PrivateGateEnrollmentV1 = {
  target: TARGET,
  gate: GATE,
  workflowPath: PATH,
  workflowBlob: BLOB,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  ciPaths: [],
  expectedJobs: ["validate", "test"],
};

const BINDING: PrivateGateBindingV1 = {
  target: TARGET,
  gate: GATE,
  workflowId: WORKFLOW_ID,
  workflowPath: PATH,
  workflowBlob: BLOB,
  event: "workflow_dispatch",
  expectedJobs: ["validate", "test"],
  tree: TREE,
  base: BASE,
  head: HEAD,
  baseRef: "development",
  headRef: "repair/issue-7",
  pullNumber: 10,
  issueNumber: 7,
  workId: "issue-7",
  taskDigest: "a".repeat(64),
};

async function request(
  binding: PrivateGateBindingV1 = BINDING,
): Promise<PrivateGateRequestV1> {
  const key = await privateGateKey(binding);
  return { version: 1, binding, key, ref: privateGateRef(key), commit: COMMIT };
}

function repo(identity = GATE) {
  return { id: identity.id, full_name: identity.fullName, private: true };
}

function runWire(
  ref: string,
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: RUN.id,
    run_number: RUN.runNumber,
    run_attempt: RUN.attempt,
    created_at: STARTED,
    head_branch: ref,
    head_sha: COMMIT,
    head_commit: { id: COMMIT },
    repository: repo(),
    head_repository: repo(),
    event: "workflow_dispatch",
    workflow_id: WORKFLOW_ID,
    path: PATH,
    status: "completed",
    conclusion: "success",
    ...patch,
  };
}

function jobWire(
  ref: string,
  id = 11,
  name = "validate",
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name,
    head_branch: ref,
    head_sha: COMMIT,
    run_id: RUN.id,
    run_attempt: RUN.attempt,
    status: "completed",
    conclusion: "success",
    runner_id: 123,
    started_at: STARTED,
    completed_at: COMPLETED,
    steps: [{
      name: "Run tests",
      status: "completed",
      conclusion: "success",
      started_at: STARTED,
      completed_at: COMPLETED,
    }],
    ...patch,
  };
}

function pullWire() {
  return {
    number: BINDING.pullNumber,
    state: "open",
    draft: false,
    base: { sha: BASE, ref: BINDING.baseRef, repo: repo(TARGET) },
    head: { sha: HEAD, ref: BINDING.headRef, repo: repo(TARGET) },
  };
}

function treeWire(
  tree: GitSha,
  path: string,
  type: "tree" | "blob",
  sha: GitSha,
) {
  return {
    sha: tree,
    truncated: false,
    tree: [{ path, type, sha, mode: type === "tree" ? "040000" : "100644" }],
  };
}

function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, { status, headers });
}

type Call = {
  url: URL;
  method: string;
  auth: string | null;
  body?: string;
  range: string | null;
};
type Override = (call: Call) => Response | undefined;

function fixture(
  input: PrivateGateRequestV1,
  override: Override = () => undefined,
) {
  const calls: Call[] = [];
  const exactRun = runWire(input.ref);
  const jobs = [
    jobWire(input.ref),
    jobWire(input.ref, 12, "test"),
  ];
  const fetch: FetchLikeV1 = (address, init) => {
    const url = new URL(address);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    if (url.hostname === "api.github.com") {
      assert.equal(headers.get("x-github-api-version"), "2026-03-10");
      assert.equal(
        auth,
        url.pathname.startsWith(TARGET_SCOPE)
          ? "Bearer target-fixture"
          : "Bearer gate-fixture",
      );
    } else {
      assert.equal(auth, null);
    }
    const call = {
      url,
      method: init?.method ?? "GET",
      auth,
      body: init?.body,
      range: headers.get("range"),
    };
    calls.push(call);
    const special = override(call);
    if (special) return Promise.resolve(special);
    const path = url.pathname;
    const target = path.startsWith(TARGET_SCOPE);
    const resource = path.slice((target ? TARGET_SCOPE : GATE_SCOPE).length);
    if (!resource) {
      return Promise.resolve(json({
        ...repo(target ? TARGET : GATE),
        visibility: "private",
        default_branch: target ? BINDING.baseRef : DEFAULT_TIP.branch,
      }));
    }
    if (
      [`/actions/workflows/${WORKFLOW_ID}`, "/actions/workflows/ci.yml"]
        .includes(resource)
    ) {
      return Promise.resolve(
        json({ id: WORKFLOW_ID, path: PATH, state: "active" }),
      );
    }
    if (resource === "/pulls/10" && target) {
      return Promise.resolve(json(pullWire()));
    }
    if (resource === `/git/commits/${target ? BASE : COMMIT}`) {
      return Promise.resolve(json({
        sha: target ? BASE : COMMIT,
        tree: { sha: target ? BASE_TREE : TREE },
        parents: target ? [{ sha: HEAD }] : [],
      }));
    }
    const rootTree = target ? BASE_TREE : TREE;
    if (resource === `/git/trees/${rootTree}`) {
      return Promise.resolve(
        json(treeWire(rootTree, ".github", "tree", DOT_GITHUB)),
      );
    }
    if (resource === `/git/trees/${DOT_GITHUB}`) {
      return Promise.resolve(
        json(treeWire(DOT_GITHUB, "workflows", "tree", WORKFLOWS)),
      );
    }
    if (resource === `/git/trees/${WORKFLOWS}`) {
      return Promise.resolve(json(treeWire(WORKFLOWS, "ci.yml", "blob", BLOB)));
    }
    if (!target && resource === `/git/ref/heads/${DEFAULT_TIP.branch}`) {
      return Promise.resolve(json({
        ref: `refs/heads/${DEFAULT_TIP.branch}`,
        object: { type: "commit", sha: DEFAULT_TIP.commit },
      }));
    }
    if (resource === `/git/ref/heads/${input.ref}`) {
      return Promise.resolve(json({
        ref: `refs/heads/${input.ref}`,
        object: { sha: COMMIT, type: "commit" },
      }));
    }
    if (resource === `/actions/workflows/${WORKFLOW_ID}/dispatches`) {
      return Promise.resolve(json({ workflow_run_id: RUN.id }));
    }
    if (resource === `/actions/runs`) {
      return Promise.resolve(
        json({ total_count: 1, workflow_runs: [exactRun] }),
      );
    }
    if (resource === `/actions/runs/${RUN.id}` || resource === ATTEMPT) {
      return Promise.resolve(json(exactRun));
    }
    if (resource === ATTEMPT + "/jobs") {
      return Promise.resolve(json({ total_count: jobs.length, jobs }));
    }
    return Promise.resolve(
      json({ message: "unexpected untrusted fixture body" }, 404),
    );
  };
  const remote = createPrivateGateRestV1({
    tokenFor: (repository) =>
      repository.id === TARGET.id ? "target-fixture" : "gate-fixture",
    appAuthor: APP,
    fetch,
  });
  return { remote, calls };
}

Deno.test("private gate dispatch returns its native run id and verifies exact passed jobs", async () => {
  const exact = await request();
  const { remote, calls } = fixture(exact);
  assert.deepEqual(await remote.checkEnrollment(ENROLLMENT), {
    ok: true,
    value: { workflowId: WORKFLOW_ID },
  });
  assert.deepEqual(await remote.dispatch(exact, allowWrite, DEFAULT_TIP), {
    ok: true,
    value: RUN.id,
  });
  const post = calls.find((call) => call.method === "POST");
  assert.equal(
    post?.url.pathname,
    `${GATE_SCOPE}/actions/workflows/${WORKFLOW_ID}/dispatches`,
  );
  assert.deepEqual(JSON.parse(post?.body ?? "null"), { ref: exact.ref });
  const listed = await remote.listRuns(exact);
  assert.deepEqual(listed, { ok: true, value: [RUN] });
  const proved = await remote.verify(exact, RUN);
  assert.equal(proved.kind, "passed");
  assert.deepEqual(proved.receipt.request, exact);
  assert.deepEqual(proved.receipt.run, RUN);
  assert.deepEqual(proved.receipt.jobs.map((job) => job.name), [
    "validate",
    "test",
  ]);
  assert.equal(
    proved.receipt.url,
    `https://github.com/${GATE.fullName}/actions/runs/${RUN.id}/attempts/1`,
  );
});

Deno.test("private gate run listing exhausts exact filters and sorts by provider run number", async () => {
  const exact = await request();
  const { remote, calls } = fixture(exact, ({ url }) => {
    if (!url.pathname.endsWith("/runs")) return;
    assert.equal(url.searchParams.get("branch"), exact.ref);
    assert.equal(url.searchParams.get("event"), "workflow_dispatch");
    assert.equal(url.searchParams.get("head_sha"), null);
    if (url.searchParams.get("page") === "1") {
      return json(
        {
          total_count: 2,
          workflow_runs: [runWire(exact.ref, { id: 111, run_number: 11 })],
        },
        200,
        { link: '<https://untrusted.example/next>; rel="next"' },
      );
    }
    assert.equal(url.searchParams.get("page"), "2");
    return json({ total_count: 2, workflow_runs: [runWire(exact.ref)] });
  });
  assert.deepEqual(await remote.listRuns(exact), {
    ok: true,
    value: [RUN, { id: 111, runNumber: 11, attempt: 1 }],
  });
  assert(!calls.some(({ url }) => url.origin === "https://untrusted.example"));
});

Deno.test("private gate interrupted lookups distinguish an empty list from missing or conflicting native data", async () => {
  const exact = await request();
  const list = async (total: number, ...workflow_runs: unknown[]) => {
    const { remote } = fixture(exact, ({ url }) => {
      if (url.pathname.endsWith("/runs")) {
        return json({ total_count: total, workflow_runs });
      }
    });
    return await remote.listRuns(exact);
  };
  assert.deepEqual(await list(0), { ok: true, value: [] });
  assert.equal((await list(1)).ok, false);
  assert.equal(
    (await list(1, runWire(exact.ref, { head_sha: HEAD }))).ok,
    false,
  );
  assert.equal(
    (await list(2, runWire(exact.ref), runWire(exact.ref))).ok,
    false,
  );
  assert.equal(
    (await list(2, runWire(exact.ref), runWire(exact.ref, { id: 22 }))).ok,
    false,
  );
});

Deno.test("private gate validates identities, workflow blob, and staged ref before paying for dispatch", async () => {
  const exact = await request();
  const conflicts: [string, unknown][] = [
    [GATE_SCOPE, { ...repo(), id: 999, visibility: "private" }],
    [GATE_SCOPE, { ...repo(), visibility: "public" }],
    [GATE_SCOPE, { ...repo(), visibility: "internal" }],
    [GATE_SCOPE, { ...repo(), private: false, visibility: "private" }],
    [GATE_SCOPE, repo()],
    [TARGET_SCOPE, { ...repo(TARGET), id: 999, visibility: "private" }],
    [`${GATE_SCOPE}/actions/workflows/${WORKFLOW_ID}`, {
      id: WORKFLOW_ID,
      state: "active",
      path: "ci.yml",
    }],
    [
      `${TARGET_SCOPE}/git/trees/${WORKFLOWS}`,
      treeWire(WORKFLOWS, "ci.yml", "blob", HEAD),
    ],
    [`${GATE_SCOPE}/git/ref/heads/${exact.ref}`, {
      ref: `refs/heads/${exact.ref}`,
      object: { type: "commit", sha: HEAD },
    }],
    [`${TARGET_SCOPE}/pulls/10`, { ...pullWire(), state: "closed" }],
    [`${TARGET_SCOPE}/pulls/10`, {
      ...pullWire(),
      head: { ...pullWire().head, sha: COMMIT },
    }],
  ];
  for (const [path, body] of conflicts) {
    const { remote, calls } = fixture(exact, ({ url }) => {
      if (url.pathname === path) return json(body);
    });
    const refused = await remote.dispatch(exact, allowWrite, DEFAULT_TIP);
    assert(!refused.ok && refused.notSent === true, path);
    assert(!calls.some(({ method }) => method === "POST"), path);
  }
});

Deno.test("private gate verification refuses incorrect run identity and stale attempt", async () => {
  const exact = await request();
  const overrides = [
    { event: "push" },
    { path: ".github/workflows/other.yml" },
    { workflow_id: WORKFLOW_ID + 1 },
    { head_branch: "wrong-ref" },
    { head_sha: HEAD },
    { head_commit: { id: HEAD } },
    { head_repository: repo(TARGET) },
    { repository: { ...repo(), private: false } },
    { repository: { ...repo(), visibility: "public" } },
    { run_attempt: 2 },
    { run_number: RUN.runNumber + 1 },
  ];
  for (const patch of overrides) {
    const { remote } = fixture(exact, ({ url }) => {
      if (url.pathname === GATE_SCOPE + ATTEMPT) {
        return json(runWire(exact.ref, patch));
      }
    });
    assert.deepEqual(await remote.verify(exact, RUN), {
      kind: "waiting",
      reason: "run_mismatch",
    }, JSON.stringify(patch));
  }
  const { remote } = fixture(exact, ({ url }) => {
    if (url.pathname === `${GATE_SCOPE}/actions/runs/${RUN.id}`) {
      return json(
        runWire(exact.ref, {
          run_attempt: 2,
          status: "queued",
          conclusion: null,
        }),
      );
    }
  });
  assert.deepEqual(await remote.verify(exact, RUN), {
    kind: "waiting",
    reason: "run_mismatch",
  });
});

Deno.test("private gate verifies the native selected attempt, including a later rerun", async () => {
  const exact = await request();
  const rerun = { ...RUN, attempt: 2 };
  const rerunPath = ATTEMPT.replace(/\/1$/, "/2");
  const { remote } = fixture(exact, ({ url }) => {
    const path = url.pathname.slice(GATE_SCOPE.length);
    const run = runWire(exact.ref, { run_attempt: rerun.attempt });
    if (path === `/actions/runs`) {
      return json({ total_count: 1, workflow_runs: [run] });
    }
    if (path === `/actions/runs/${RUN.id}` || path === rerunPath) {
      return json(run);
    }
    if (path === rerunPath + "/jobs") {
      return json({
        total_count: 2,
        jobs: [
          jobWire(exact.ref, 21, "validate", { run_attempt: rerun.attempt }),
          jobWire(exact.ref, 22, "test", { run_attempt: rerun.attempt }),
        ],
      });
    }
  });
  assert.deepEqual(await remote.listRuns(exact), { ok: true, value: [rerun] });
  const decision = await remote.verify(exact, rerun);
  assert.equal(decision.kind, "passed");
  assert.deepEqual(decision.receipt.run, rerun);
});

Deno.test("private gate refuses a mismatching tree, workflow blob, or any parent", async () => {
  const exact = await request();
  const wrong = [
    [`/git/commits/${COMMIT}`, {
      sha: COMMIT,
      tree: { sha: TREE },
      parents: [{ sha: BASE }],
    }],
    [`/git/commits/${COMMIT}`, {
      sha: COMMIT,
      tree: { sha: BASE_TREE },
      parents: [],
    }],
    [`/git/trees/${WORKFLOWS}`, treeWire(WORKFLOWS, "ci.yml", "blob", HEAD)],
    [`/git/trees/${WORKFLOWS}`, {
      ...treeWire(WORKFLOWS, "ci.yml", "blob", BLOB),
      tree: [{ path: "ci.yml", type: "blob", sha: BLOB, mode: "120000" }],
    }],
  ] as const;
  for (const [path, body] of wrong) {
    const { remote } = fixture(exact, ({ url }) => {
      if (url.pathname === GATE_SCOPE + path) return json(body);
    });
    assert.equal((await remote.verify(exact, RUN)).kind, "waiting", path);
  }
});

Deno.test("private gate waits for pending work and closes completed attempts without proven jobs", async () => {
  const exact = await request();
  const pending = fixture(exact, ({ url }) => {
    if (url.pathname === GATE_SCOPE + ATTEMPT) {
      return json(
        runWire(exact.ref, { status: "in_progress", conclusion: null }),
      );
    }
  });
  assert.deepEqual(await pending.remote.verify(exact, RUN), {
    kind: "waiting",
    reason: "run_pending",
  });
  const pass = jobWire(exact.ref);
  const testJob = jobWire(exact.ref, 12, "test");
  const failures = [
    [],
    [pass],
    [pass, testJob, jobWire(exact.ref, 13, "unknown")],
    [pass, { ...testJob, status: "in_progress", conclusion: null }],
    [pass, { ...testJob, run_attempt: 2 }],
    [pass, { ...testJob, run_id: 111 }],
    [pass, { ...testJob, head_sha: HEAD }],
    [pass, { ...testJob, head_branch: "wrong" }],
    [pass, { ...testJob, conclusion: "skipped" }],
    [pass, { ...testJob, conclusion: "cancelled" }],
    [pass, { ...testJob, conclusion: "timed_out" }],
    [pass, { ...testJob, started_at: null }],
    [pass, { ...testJob, steps: [] }],
    [pass, { ...testJob, conclusion: "failure", runner_id: 0, steps: [] }],
  ];
  for (const jobs of failures) {
    const { remote, calls } = fixture(exact, ({ url }) => {
      if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
        return json({ total_count: jobs.length, jobs });
      }
    });
    assert.equal(
      (await remote.verify(exact, RUN)).kind,
      "unproven",
      JSON.stringify(jobs),
    );
    assert(!calls.some(({ url }) => url.pathname.endsWith("/logs")));
  }
});

Deno.test("private gate distinguishes authenticated never-started jobs from contradictory or incomplete evidence", async (t) => {
  const exact = await request();
  const zero = jobWire(exact.ref, 12, "test", {
    conclusion: "failure",
    runner_id: 0,
    steps: [],
  });
  for (
    const [label, conclusion, jobs, reason] of [
      [
        "verified runner zero",
        "failure",
        [jobWire(exact.ref), zero],
        "never_started",
      ],
      [
        "contradictory run success",
        "success",
        [jobWire(exact.ref), zero],
        "job_unproven",
      ],
      ["expected job absent", "failure", [zero], "job_unproven"],
    ] as const
  ) {
    await t.step(label, async () => {
      const { remote } = fixture(exact, ({ url }) => {
        if (
          [GATE_SCOPE + ATTEMPT, `${GATE_SCOPE}/actions/runs/${RUN.id}`]
            .includes(url.pathname)
        ) {
          return json(runWire(exact.ref, { conclusion }));
        }
        if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
          return json({ total_count: jobs.length, jobs });
        }
      });
      assert.deepEqual(await remote.verify(exact, RUN), {
        kind: "unproven",
        reason,
      });
    });
  }
});

Deno.test("private gate requires a completed executed step within each runner job interval", async (t) => {
  const exact = await request();
  const step = {
    name: "Run tests",
    status: "completed",
    conclusion: "success",
    started_at: STARTED,
    completed_at: COMPLETED,
  };
  for (
    const [label, invalid] of [
      ["skipped despite timestamps", { ...step, conclusion: "skipped" }],
      ["still in progress", { ...step, status: "in_progress" }],
      ["missing conclusion", { ...step, conclusion: null }],
      ["before job start", { ...step, started_at: "2026-01-01T11:59:59Z" }],
      ["after job end", { ...step, completed_at: "2026-01-01T12:01:01Z" }],
      ["backwards timestamps", {
        ...step,
        started_at: COMPLETED,
        completed_at: STARTED,
      }],
    ] as const
  ) {
    await t.step(label, async () => {
      const { remote } = fixture(exact, ({ url }) => {
        if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
          return json({
            total_count: 2,
            jobs: [
              jobWire(exact.ref),
              jobWire(exact.ref, 12, "test", { steps: [invalid] }),
            ],
          });
        }
      });
      assert.deepEqual(await remote.verify(exact, RUN), {
        kind: "unproven",
        reason: "job_unproven",
      });
    });
  }
});

Deno.test("private gate retains an executed runner failure when expected peers finish without proof", async (t) => {
  const exact = await request();
  const failed = jobWire(exact.ref, 11, "validate", { conclusion: "failure" });
  const peers = [
    [
      "skipped",
      jobWire(exact.ref, 12, "test", {
        conclusion: "skipped",
        runner_id: null,
        steps: [],
      }),
    ],
    [
      "cancelled",
      jobWire(exact.ref, 12, "test", {
        conclusion: "cancelled",
        runner_id: null,
        steps: [],
      }),
    ],
    [
      "never started",
      jobWire(exact.ref, 12, "test", {
        conclusion: "failure",
        runner_id: 0,
        steps: [],
      }),
    ],
    ["timed out", jobWire(exact.ref, 12, "test", { conclusion: "timed_out" })],
    ["missing", null],
  ] as const;
  for (const [label, peer] of peers) {
    for (const reverse of peer === null ? [false] : [false, true]) {
      await t.step(
        `${label}, runner failure ${reverse ? "last" : "first"}`,
        async () => {
          const failedRun = runWire(exact.ref, { conclusion: "failure" });
          const { remote } = fixture(exact, ({ url }) => {
            if (
              [GATE_SCOPE + ATTEMPT, `${GATE_SCOPE}/actions/runs/${RUN.id}`]
                .includes(url.pathname)
            ) {
              return json(failedRun);
            }
            if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
              const jobs = peer === null
                ? [failed]
                : reverse
                ? [peer, failed]
                : [failed, peer];
              return json({ total_count: jobs.length, jobs });
            }
          });
          const result = await remote.verify(exact, RUN);
          assert.equal(result.kind, "failed");
          assert.deepEqual(result.receipt.jobs, [
            { id: 11, name: "validate", runnerId: 123, conclusion: "failure" },
          ]);
        },
      );
    }
  }
});

Deno.test("private gate returns a bounded red runner failure with sanitized signed log feedback", async () => {
  const exact = await request();
  const signed =
    "https://productionresultssa123.blob.core.windows.net/logs/test?sig=synthetic";
  const log = new TextEncoder().encode(
    "old log line\n".repeat(CI_LOG_TAIL_BYTES / 4) +
      "GITHUB_TOKEN=ghp_012345678901234567890123456789012345\nfailed assertion\n",
  );
  const { remote, calls } = fixture(exact, ({ url, range }) => {
    if (url.href === signed) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      assert(match);
      const first = Number(match[1]);
      const last = Number(match[2]);
      return new Response(log.slice(first, last + 1), {
        status: 206,
        headers: { "content-range": `bytes ${first}-${last}/${log.length}` },
      });
    }
    if (
      url.pathname === GATE_SCOPE + ATTEMPT ||
      url.pathname === `${GATE_SCOPE}/actions/runs/${RUN.id}`
    ) {
      return json(runWire(exact.ref, { conclusion: "failure" }));
    }
    if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
      return json({
        total_count: 2,
        jobs: [
          jobWire(exact.ref, 11, "validate", { conclusion: "failure" }),
          jobWire(exact.ref, 12, "test"),
        ],
      });
    }
    if (url.pathname === `${GATE_SCOPE}/actions/jobs/11/logs`) {
      return new Response(null, { status: 302, headers: { location: signed } });
    }
  });
  const failure = await remote.verify(exact, RUN);
  assert.equal(failure.kind, "failed");
  assert(failure.receipt.feedback?.includes("failed assertion"));
  assert(!failure.receipt.feedback?.includes("ghp_"));
  assert(!failure.receipt.feedback?.includes("sig="));
  assert(
    (failure.receipt.feedback?.length ?? Infinity) <= MAX_CI_CHECK_SHARE_CHARS,
  );
  const downloads = calls.filter(({ url }) => url.href === signed);
  assert.deepEqual(downloads.map(({ auth, range }) => ({ auth, range })), [
    { auth: null, range: "bytes=0-0" },
    {
      auth: null,
      range: `bytes=${log.length - CI_LOG_TAIL_BYTES}-${log.length - 1}`,
    },
  ]);
});

Deno.test("private gate ignores later duplicates with internally consistent differing heads", async () => {
  const exact = await request();
  const { remote } = fixture(exact, ({ url }) => {
    if (!url.pathname.endsWith("/runs")) return;
    return json({
      total_count: 2,
      workflow_runs: [
        runWire(exact.ref, {
          id: 111,
          run_number: 11,
          head_sha: HEAD,
          head_commit: { id: HEAD },
        }),
        runWire(exact.ref),
      ],
    });
  });
  assert.deepEqual(await remote.listRuns(exact), {
    ok: true,
    value: [RUN, { id: 111, runNumber: 11, attempt: 1, differentCommit: true }],
  });
});

Deno.test("private gate keeps a true red failure when its log redirect is untrusted", async () => {
  const exact = await request();
  const redirect =
    "https://productionresultssa123.blob.core.windows.net.evil.invalid/log";
  const { remote, calls } = fixture(exact, ({ url }) => {
    if (
      url.pathname === GATE_SCOPE + ATTEMPT ||
      url.pathname === `${GATE_SCOPE}/actions/runs/${RUN.id}`
    ) {
      return json(runWire(exact.ref, { conclusion: "failure" }));
    }
    if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
      return json({
        total_count: 2,
        jobs: [
          jobWire(exact.ref, 11, "validate", { conclusion: "failure" }),
          jobWire(exact.ref, 12, "test"),
        ],
      });
    }
    if (url.pathname === `${GATE_SCOPE}/actions/jobs/11/logs`) {
      return new Response(null, {
        status: 302,
        headers: { location: redirect },
      });
    }
  });
  const result = await remote.verify(exact, RUN);
  assert.equal(result.kind, "failed");
  assert.equal(result.receipt.feedback, undefined);
  assert(!calls.some(({ url }) => url.href === redirect));
});

Deno.test("private gate abandons a refused generation and retains a lost POST on its successor", async () => {
  const initial = await request();
  const successor = await privateGateRequestForGeneration(initial, 1);
  const staged = new Set<string>();
  let refuseTip = true;
  let issuedRef: string | null = null;
  let commentReads = 0;
  const { remote } = fixture(initial, ({ url, method, body }) => {
    const path = url.pathname;
    if (
      path === GATE_SCOPE + "/git/ref/heads/" + DEFAULT_TIP.branch && refuseTip
    ) {
      return json({}, 503);
    }
    if (path.startsWith(GATE_SCOPE + "/git/ref/heads/sentinel-gates/")) {
      const ref = path.slice((GATE_SCOPE + "/git/ref/heads/").length);
      return staged.has(ref)
        ? json({
          ref: "refs/heads/" + ref,
          object: { type: "commit", sha: COMMIT },
        })
        : json({}, 404);
    }
    if (
      path ===
        GATE_SCOPE + "/actions/workflows/" + WORKFLOW_ID + "/dispatches" &&
      method === "POST"
    ) {
      assert.equal(issuedRef, null);
      issuedRef = JSON.parse(body ?? "{}").ref;
      throw new Error("fixture loses the reply to an issued dispatch");
    }
    if (path === GATE_SCOPE + "/actions/runs") {
      const listed = issuedRef && url.searchParams.get("branch") === issuedRef
        ? [runWire(issuedRef)]
        : [];
      return json({ total_count: listed.length, workflow_runs: listed });
    }
    if (
      issuedRef && (path === GATE_SCOPE + ATTEMPT ||
        path === GATE_SCOPE + "/actions/runs/" + RUN.id)
    ) {
      return json(runWire(issuedRef));
    }
    if (issuedRef && path === GATE_SCOPE + ATTEMPT + "/jobs") {
      return json({
        total_count: 2,
        jobs: [jobWire(issuedRef), jobWire(issuedRef, 12, "test")],
      });
    }
    if (path === TARGET_SCOPE + "/issues/10/comments") {
      commentReads++;
      return json({}, 503);
    }
  });

  const root = await Deno.makeTempDir({
    prefix: "private-gate-journal-restart-",
  });
  try {
    const repository = await makeRemoteCtx(root, testGitEnv(root));
    const store = () =>
      new GitPrivateGateStore({
        scratchDir: root + "/journal",
        remoteUrl: repository.remoteUrl,
        runner: new DenoGitRunner(root),
      });
    const controller = (id: string) =>
      createPrivateGateController({
        enrollment: ENROLLMENT,
        store: store(),
        clock: { now: () => 100 },
        pass: { id, startedAt: 100 },
        remote,
        validate: allowWrite,
        git: {
          prepare: () =>
            Promise.resolve(
              portOk({ request: initial, defaultTip: DEFAULT_TIP }),
            ),
          stage: async (_enrollment, plan, guard) => {
            const admitted = await guard();
            if (admitted.ok) staged.add(plan.request.ref);
            return admitted;
          },
        },
      });
    const subject: PrivateGateSubjectV1 = {
      workId: BINDING.workId,
      pullNumber: BINDING.pullNumber,
      issueNumber: BINDING.issueNumber,
      taskDigest: BINDING.taskDigest,
      base: BINDING.base,
      head: BINDING.head,
      baseRef: BINDING.baseRef,
      headRef: BINDING.headRef,
    };
    assert.deepEqual(
      await controller("refused").evaluate(subject, "advance"),
      { kind: "waiting", reason: "github_unavailable" },
    );
    const older = await store().read(initial.key);
    assert(older.ok && older.value.value?.abandoned?.passId === "refused");
    assert.deepEqual(older.value.value.sends, []);
    assert.equal(issuedRef, null);
    refuseTip = false;
    assert.equal(
      (await controller("issued").evaluate(subject, "advance")).kind,
      "waiting",
    );
    const issued = await store().read(successor.key);
    assert(issued.ok && issued.value.value?.sends.length === 1);
    assert.equal(issued.value.value.sends[0].runId, null);
    assert.equal(issuedRef, successor.ref);

    const accepted = await controller("settled").evaluate(subject, "advance");
    assert.equal(accepted.kind, "passed");
    assert.equal(accepted.receipt.request.key, successor.key);
    assert.equal(
      accepted.receipt.url,
      "https://github.com/" + GATE.fullName + ATTEMPT,
    );
    const verified = await controller("verify").evaluate(subject, "verify");
    assert.deepEqual(verified, accepted);
    assert.equal(commentReads, 1);
    const persisted = await store().read(successor.key);
    assert(persisted.ok);
    assert.deepEqual(persisted.value.value?.receipt, accepted.receipt);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("private gate refuses dispatch from a plan with a moved default branch tip", async () => {
  const exact = await request();
  const { remote, calls } = fixture(exact, ({ url }) => {
    if (url.pathname === `${GATE_SCOPE}/git/ref/heads/${DEFAULT_TIP.branch}`) {
      return json({
        ref: `refs/heads/${DEFAULT_TIP.branch}`,
        object: { type: "commit", sha: sha("4") },
      });
    }
  });
  assert.deepEqual(await remote.dispatch(exact, allowWrite, DEFAULT_TIP), {
    ok: false,
    error: { kind: "conflict", detail: "default_tip_changed" },
    notSent: true,
  });
  assert(!calls.some(({ method }) => method === "POST"));
});

Deno.test("private gate refuses an edited task after native dispatch preflight", async () => {
  const exact = await request();
  const { remote, calls } = fixture(exact);
  const denied = await remote.dispatch(exact, () => {
    assert.equal(calls.at(-1)?.url.pathname, `${TARGET_SCOPE}/pulls/10`);
    assert(
      calls.some(({ url }) =>
        url.pathname === `${GATE_SCOPE}/git/ref/heads/${exact.ref}`
      ),
    );
    return Promise.resolve(portError("conflict", "edited task"));
  }, DEFAULT_TIP);
  assert(!denied.ok && denied.notSent === true);
  assert.equal(denied.error.detail, "edited task");
  assert(!calls.some(({ method }) => method === "POST"));
});

Deno.test("private gate uses executed jobs for its outcome and preserves the exact aggregate", async (t) => {
  const exact = await request();
  for (
    const [workflow, failed] of [
      ["cancelled", true],
      ["success", true],
      ["timed_out", false],
    ] as const
  ) {
    await t.step(workflow, async () => {
      const { remote } = fixture(exact, ({ url }) => {
        if (
          [GATE_SCOPE + ATTEMPT, GATE_SCOPE + "/actions/runs/" + RUN.id]
            .includes(url.pathname)
        ) return json(runWire(exact.ref, { conclusion: workflow }));
        if (url.pathname === GATE_SCOPE + ATTEMPT + "/jobs") {
          return json({
            total_count: 2,
            jobs: [
              jobWire(exact.ref, 11, "validate", {
                conclusion: failed ? "failure" : "success",
              }),
              failed
                ? jobWire(exact.ref, 12, "test", {
                  conclusion: "cancelled",
                  runner_id: null,
                  steps: [],
                })
                : jobWire(exact.ref, 12, "test"),
            ],
          });
        }
      });
      const result = await remote.verify(exact, RUN);
      assert.equal(result.kind, failed ? "failed" : "passed");
      assert.equal(result.receipt.aggregateConclusion, workflow);
    });
  }
});

Deno.test("private gate waits on job listing errors and retries the same attempt", async (t) => {
  const exact = await request();
  const jobsPath = GATE_SCOPE + ATTEMPT + "/jobs";
  for (const shape of ["transport", "incomplete pages", "later server error"]) {
    await t.step(shape, async () => {
      let healthy = false;
      const { remote, calls } = fixture(exact, ({ url }) => {
        if (url.pathname !== jobsPath || healthy) return;
        if (shape === "transport") {
          throw new Error("fixture lost jobs response");
        }
        if (url.searchParams.get("page") === "2") return json({}, 502);
        const jobs = [jobWire(exact.ref)];
        const headers = shape === "later server error"
          ? { link: `<https://api.github.com${jobsPath}?page=2>; rel="next"` }
          : undefined;
        return json({ total_count: 2, jobs }, 200, headers);
      });
      assert.equal((await remote.verify(exact, RUN)).kind, "waiting");
      assert(
        !calls.some(({ url }) =>
          url.pathname === `${GATE_SCOPE}/actions/runs/${RUN.id}`
        ),
      );
      healthy = true;
      assert.equal((await remote.verify(exact, RUN)).kind, "passed");
      assert(!calls.some(({ method }) => method !== "GET"));
    });
  }
});

Deno.test("private gate observes a default tip that moves during the final dispatch admission read", async () => {
  const exact = await request();
  let moved = false;
  const defaultRef = `${GATE_SCOPE}/git/ref/heads/${DEFAULT_TIP.branch}`;
  const { remote, calls } = fixture(exact, ({ url }) => {
    if (moved && url.pathname === defaultRef) {
      return json({
        ref: `refs/heads/${DEFAULT_TIP.branch}`,
        object: { type: "commit", sha: sha("4") },
      });
    }
  });
  const result = await remote.dispatch(exact, () => {
    moved = true;
    return allowWrite();
  }, DEFAULT_TIP);
  assert.deepEqual(result, {
    ok: false,
    error: { kind: "conflict", detail: "default_tip_changed" },
    notSent: true,
  });
  assert.equal(calls.at(-1)?.url.pathname, defaultRef);
  assert(!calls.some(({ method }) => method === "POST"));
});
