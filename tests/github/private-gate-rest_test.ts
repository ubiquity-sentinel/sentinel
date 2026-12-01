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
import { REVIEW_BOUND_MS } from "../../src/repair/loop-bounds.ts";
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
    if (resource === `/actions/workflows/${WORKFLOW_ID}/runs`) {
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
    if (path === `/actions/workflows/${WORKFLOW_ID}/runs`) {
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

const COMMENT_ID = 707;
const COMMENT_LIST = `${TARGET_SCOPE}/issues/10/comments`;
const COMMENT = `${TARGET_SCOPE}/issues/comments/${COMMENT_ID}`;
const MARKER = `<!-- sentinel-private-gate:v1:${TARGET.id}:10:${HEAD} -->`;

function commentWire(body: string, id = COMMENT_ID) {
  return {
    id,
    body,
    issue_url: `https://api.github.com${TARGET_SCOPE}/issues/10`,
    user: { id: APP.id, login: APP.login, type: "Bot" },
    performed_via_github_app: { id: APP.appId },
  };
}

async function commentRestart(
  t: Deno.TestContext,
  scenario: "ordinary" | "duplicate" | "stale replacement" | "never applied",
  checkDispatch = false,
) {
  const initial = await request();
  let exact = initial;
  let dispatches = 0;
  let refuseTip = false;
  let staged = false;
  let nextCommentId = COMMENT_ID;
  const replacementId = COMMENT_ID + (scenario === "duplicate" ? 2 : 1);
  let attempt = RUN.attempt;
  let now = 100;
  const comments = new Map<number, ReturnType<typeof commentWire>>();
  let staleList = false;
  let omitAfterRecovery = false;
  let loseBeforeApply = false;
  let losePatch = false;
  const { remote, calls } = fixture(exact, ({ url, method, body }) => {
    if (
      refuseTip &&
      url.pathname === `${GATE_SCOPE}/git/ref/heads/${DEFAULT_TIP.branch}`
    ) {
      return json({}, 503);
    }
    if (url.pathname === `${GATE_SCOPE}/git/ref/heads/${exact.ref}`) {
      if (!staged) return json({}, 404);
      return json({
        ref: `refs/heads/${exact.ref}`,
        object: { sha: COMMIT, type: "commit" },
      });
    }
    if (
      url.pathname ===
        `${GATE_SCOPE}/actions/workflows/${WORKFLOW_ID}/dispatches`
    ) {
      dispatches++;
      if (checkDispatch) {
        throw new Error("fixture loses an issued dispatch reply");
      }
      return json({ workflow_run_id: RUN.id });
    }
    if (
      url.pathname === `${GATE_SCOPE}/actions/workflows/${WORKFLOW_ID}/runs` &&
      dispatches === 0
    ) {
      return json({ total_count: 0, workflow_runs: [] });
    }
    if (url.pathname === COMMENT_LIST && method === "GET") {
      const listed = staleList ? [] : [...comments.values()].reverse();
      staleList = omitAfterRecovery;
      omitAfterRecovery = false;
      return json(listed);
    }
    const runPath = `${GATE_SCOPE}/actions/runs/${RUN.id}`;
    const attemptPath = `${runPath}/attempts/${attempt}`;
    const run = runWire(exact.ref, { run_attempt: attempt });
    if ([runPath, attemptPath].includes(url.pathname)) return json(run);
    if (url.pathname === attemptPath + "/jobs") {
      return json({
        total_count: 2,
        jobs: [
          jobWire(exact.ref, 11, "validate", { run_attempt: attempt }),
          jobWire(exact.ref, 12, "test", { run_attempt: attempt }),
        ],
      });
    }
    if (
      url.pathname === `${GATE_SCOPE}/actions/workflows/${WORKFLOW_ID}/runs`
    ) {
      return json({ total_count: 1, workflow_runs: [run] });
    }
    if (url.pathname.startsWith(TARGET_SCOPE + "/issues/comments/")) {
      const id = Number(url.pathname.split("/").at(-1));
      let comment = comments.get(id);
      if (!comment) return json({}, 404);
      if (method === "PATCH") {
        comment = commentWire(JSON.parse(body ?? "{}").body, id);
        comments.set(id, comment);
        if (losePatch) {
          losePatch = false;
          throw new Error("fixture loses the applied comment PATCH response");
        }
      }
      if (method === "DELETE") {
        comments.delete(id);
        return new Response(null, { status: 204 });
      }
      return json(comment);
    }
    if (url.pathname === COMMENT_LIST && method === "POST") {
      if (loseBeforeApply) {
        loseBeforeApply = false;
        throw new Error("fixture drops the comment POST before applying it");
      }
      const comment = commentWire(
        JSON.parse(body ?? "{}").body,
        nextCommentId++,
      );
      comments.set(comment.id, comment);
      throw new Error("fixture loses the comment POST response");
    }
  });
  const root = await Deno.makeTempDir({
    prefix: "sentinel-private-gate-restart-",
  });
  try {
    const repo = await makeRemoteCtx(root, testGitEnv(root));
    const makeStore = () =>
      new GitPrivateGateStore({
        scratchDir: `${root}/journal`,
        remoteUrl: repo.remoteUrl,
        runner: new DenoGitRunner(root),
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
    const worker = (id: string) =>
      createPrivateGateController({
        enrollment: ENROLLMENT,
        remote,
        store: makeStore(),
        clock: { now: () => now },
        pass: { id, startedAt: now },
        validate: allowWrite,
        git: {
          prepare: () =>
            Promise.resolve(
              portOk({ request: initial, defaultTip: DEFAULT_TIP }),
            ),
          stage: () => {
            staged = true;
            return allowWrite();
          },
        },
      });
    if (checkDispatch) {
      refuseTip = true;
      await worker("refused").evaluate(subject, "advance");
      const refused = await makeStore().read(exact.key);
      assert(refused.ok && refused.value.value);
      assert.deepEqual(refused.value.value.abandoned, { passId: "refused" });
      assert.deepEqual(refused.value.value.sends, []);
      assert.equal(dispatches, 0);
      exact = await privateGateRequestForGeneration(initial, 1);
      staged = false;
      refuseTip = false;
    }
    assert.equal(
      (await worker("dispatch").evaluate(subject, "advance")).kind,
      "waiting",
    );
    assert.equal(
      (await worker("lost-comment").evaluate(subject, "advance")).kind,
      "waiting",
    );
    assert.equal(
      (await worker("read-only").evaluate(subject, "verify")).kind,
      "waiting",
    );
    if (scenario === "duplicate") {
      now += REVIEW_BOUND_MS;
      staleList = true;
      assert.equal(
        (await worker("second-lost-comment").evaluate(subject, "advance")).kind,
        "waiting",
      );
      assert.deepEqual([...comments.keys()], [COMMENT_ID, COMMENT_ID + 1]);

      const wrongId = COMMENT_ID + 10;
      comments.set(wrongId, commentWire(MARKER + "\nwrong body", wrongId));
      const offset = calls.length;
      assert.equal(
        (await worker("conflicting-comment").evaluate(subject, "advance")).kind,
        "waiting",
      );
      assert(calls.slice(offset).every(({ method }) => method === "GET"));
      assert.equal(comments.size, 3);
      comments.delete(wrongId);
      now += REVIEW_BOUND_MS;
    }
    const accepted = await worker("recover-comment").evaluate(
      subject,
      "advance",
    );
    assert(accepted.kind === "passed");
    assert.equal(
      accepted.receipt.url,
      `https://github.com/${GATE.fullName}${ATTEMPT}`,
    );
    assert.deepEqual(
      await worker("verify").evaluate(subject, "verify"),
      accepted,
    );
    const journal = await makeStore().read(exact.key);
    assert(journal.ok && journal.value.value);
    assert.equal(journal.value.value.commentId, COMMENT_ID);
    assert.deepEqual([...comments.keys()], [COMMENT_ID]);
    assert.equal(dispatches, 1);
    assert.equal(
      calls.filter(({ url, method }) =>
        url.pathname === COMMENT_LIST && method === "POST"
      ).length,
      scenario === "duplicate" ? 2 : 1,
    );
    if (scenario === "duplicate" || checkDispatch) {
      assert.equal(journal.value.value.sends.length, 1);
      if (checkDispatch) assert.equal(journal.value.value.sends[0].runId, null);
      return;
    }
    await t.step(
      "confirms a deleted comment and recovers exactly one replacement after a lost POST reply",
      async () => {
        comments.clear();
        const offset = calls.length;
        assert.equal(
          (await worker("replace-comment").evaluate(subject, "advance")).kind,
          "waiting",
        );
        const recovery = await worker("recover-replacement").evaluate(
          subject,
          "advance",
        );
        assert.deepEqual(recovery, accepted);
        const saved = await makeStore().read(exact.key);
        assert(saved.ok && saved.value.value);
        assert.equal(saved.value.value.commentId, replacementId);
        const replacementCalls = calls.slice(offset);
        const missing = replacementCalls.findIndex(({ url, method }) =>
          url.pathname === COMMENT && method === "GET"
        );
        const posts = replacementCalls.filter(({ url, method }) =>
          url.pathname === COMMENT_LIST && method === "POST"
        );
        assert(missing >= 0 && missing < replacementCalls.indexOf(posts[0]));
        assert.equal(posts.length, 1);
        assert.equal(dispatches, 1);
      },
    );
    await t.step(
      "a lost replacement is recovered before rebinding to a newer attempt",
      async () => {
        comments.clear();
        const strandedId = nextCommentId;
        loseBeforeApply = scenario === "never applied";
        assert.equal(
          (await worker("lost-replacement").evaluate(subject, "advance")).kind,
          "waiting",
        );
        const before = await makeStore().readComment(BINDING);
        assert(before.ok && before.value.value);
        assert.equal(before.value.value.commentId, null);
        assert.equal(before.value.value.replaces, replacementId);
        assert.equal(before.value.value.settled, false);

        attempt++;
        now += REVIEW_BOUND_MS;
        const offset = calls.length;
        const earlierBody = comments.get(strandedId)?.body;
        if (scenario === "stale replacement") {
          staleList = true;
          losePatch = true;
        }
        if (scenario === "ordinary") omitAfterRecovery = true;
        let recovered = await worker("rerun").evaluate(subject, "advance");
        if (
          scenario === "ordinary" || scenario === "stale replacement" ||
          scenario === "never applied"
        ) {
          assert.equal(recovered.kind, "waiting");
          const pending = await makeStore().readComment(BINDING);
          assert(
            pending.ok && pending.value.value?.previousBodies?.length === 1,
          );
          if (scenario === "ordinary") {
            assert.equal(pending.value.value.commentId, strandedId);
          }
          recovered = await worker("retry-rerun").evaluate(subject, "advance");
        }
        assert.equal(recovered.kind, "passed");
        assert.equal(recovered.receipt.run.attempt, attempt);
        const latest = calls.slice(offset);
        const path = `${TARGET_SCOPE}/issues/comments/${strandedId}`;
        assert.equal(
          latest.filter(({ method }) => method === "POST").length,
          scenario === "never applied" ? 1 : 0,
        );
        const readAt = latest.findIndex(({ url, method }) =>
          url.pathname === path && method === "GET"
        );
        const patchAt = latest.findIndex(({ url, method }) =>
          url.pathname === path && method === "PATCH"
        );
        if (scenario === "never applied") {
          assert.equal(patchAt, -1);
        } else {
          assert(readAt >= 0 && patchAt > readAt);
        }
        const row = await makeStore().readComment(BINDING);
        assert(row.ok && row.value.value);
        assert.equal(row.value.value.commentId, strandedId);
        assert.equal(row.value.value.run.attempt, attempt);
        assert.equal(row.value.value.settled, true);
        assert.deepEqual(
          await worker("verify-new").evaluate(subject, "verify"),
          recovered,
        );
        if (scenario === "stale replacement") {
          assert(earlierBody);
          const olderId = COMMENT_ID - 1;
          comments.set(olderId, commentWire(earlierBody, olderId));
          assert.deepEqual(
            await worker("late-copy").evaluate(subject, "advance"),
            recovered,
          );
          assert.deepEqual([...comments.keys()], [olderId]);
          assert(comments.get(olderId)?.body.includes(recovered.receipt.url));
          const journal = await makeStore().read(exact.key);
          assert(journal.ok && journal.value.value?.commentId === olderId);
          assert.deepEqual(
            await worker("verify-late-copy").evaluate(subject, "verify"),
            recovered,
          );
        }
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("private gate uses exact REST proof across a Git journal restart and replaces a deleted comment", (t) =>
  commentRestart(t, "ordinary"));
Deno.test("private gate reconciles duplicate App comments after two lost creates and a stale listing", (t) =>
  commentRestart(t, "duplicate"));
Deno.test("private gate keeps the earlier claim while a lost replacement is missing from the listing", (t) =>
  commentRestart(t, "stale replacement"));

Deno.test("private gate replaces an earlier claim whose create never applied", (t) =>
  commentRestart(t, "never applied"));

Deno.test("private gate abandons a refused generation and retains a lost POST on its successor", (t) =>
  commentRestart(t, "ordinary", true));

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

Deno.test("private gate recovers a lost comment create and refuses an invalid body on a bound ID", async () => {
  const exact = await request();
  const forged = {
    ...commentWire(MARKER, 999),
    user: { id: 2, login: "example-user", type: "User" },
  };
  const state: { saved?: ReturnType<typeof commentWire> } = {};
  let writes = 0;
  const { remote, calls } = fixture(exact, ({ url, method, body }) => {
    if (url.pathname === COMMENT_LIST && method === "GET") {
      return json(state.saved === undefined ? [forged] : [forged, state.saved]);
    }
    if (url.pathname === COMMENT && method === "GET") return json(state.saved);
    if (
      (url.pathname === COMMENT_LIST && method === "POST") ||
      (url.pathname === COMMENT && method === "PATCH")
    ) {
      writes++;
      state.saved = commentWire(JSON.parse(body ?? "{}").body);
      // The effect commits, then the HTTP response is lost.
      throw new Error("sensitive fixture error passed from transport");
    }
  });
  const passed = await remote.verify(exact, RUN);
  assert.equal(passed.kind, "passed");

  const create = await remote.publishComment(
    exact,
    passed.receipt,
    null,
    allowWrite,
  );
  assert.deepEqual(create, {
    ok: false,
    error: { kind: "unavailable", detail: "github_unavailable" },
  });
  assert.equal(writes, 1);
  const body = state.saved?.body ?? "";
  assert(body.startsWith(MARKER));
  assert(body.includes(`Tested base \`${BASE}\``));
  assert(body.includes(`Tree \`${TREE.slice(0, 12)}\``));
  assert(body.includes(passed.receipt.url));
  assert.deepEqual(
    await remote.publishComment(exact, passed.receipt, null, allowWrite),
    {
      ok: true,
      value: COMMENT_ID,
    },
  );
  assert.equal(writes, 1);

  state.saved = commentWire(MARKER + "\nold base");
  assert.equal(
    (await remote.publishComment(exact, passed.receipt, COMMENT_ID, allowWrite))
      .ok,
    false,
  );
  assert.equal(writes, 1);
  assert.deepEqual(
    calls.filter(({ method }) => method !== "GET").map(({ method }) => method),
    ["POST"],
  );
});

Deno.test("private gate accepts comment publication only after an independent body and author readback", async () => {
  const exact = await request();
  let saved: ReturnType<typeof commentWire> | undefined;
  const { remote, calls } = fixture(exact, ({ url, method, body }) => {
    if (url.pathname === COMMENT_LIST && method === "GET") return json([]);
    if (url.pathname === COMMENT_LIST && method === "POST") {
      return json(saved = commentWire(JSON.parse(body ?? "{}").body), 201);
    }
    if (url.pathname === COMMENT && method === "GET" && saved) {
      return json({ ...saved, body: MARKER + "\nchanged" });
    }
  });
  const passed = await remote.verify(exact, RUN);
  assert.equal(passed.kind, "passed");
  assert.equal(
    (await remote.publishComment(exact, passed.receipt, null, allowWrite)).ok,
    false,
  );
  assert(
    calls.some(({ url, method }) =>
      url.pathname === COMMENT && method === "GET"
    ),
  );
});

Deno.test("private gate refuses conflicting comment IDs, App identity, duplicate markers and stale delivery", async () => {
  const exact = await request();
  const initial = fixture(exact).remote;
  const passed = await initial.verify(exact, RUN);
  assert.equal(passed.kind, "passed");
  const commentBindings = [
    { rows: [commentWire(MARKER)], knownId: 123 },
    {
      rows: [
        {
          ...commentWire(MARKER),
          user: { id: 123, login: APP.login, type: "Bot" },
        },
      ],
      knownId: null,
    },
    {
      rows: [
        {
          ...commentWire(MARKER),
          performed_via_github_app: { id: 123 },
        },
      ],
      knownId: null,
    },
    { rows: [commentWire(MARKER), commentWire(MARKER, 909)], knownId: null },
    { rows: [], knownId: null, stalePull: true },
    { rows: [], knownId: null, staleRun: true },
  ];
  for (const bind of commentBindings) {
    const { remote, calls } = fixture(exact, ({ url, method }) => {
      if (url.pathname === COMMENT_LIST && method === "GET") {
        return json(bind.rows);
      }
      if (url.pathname === `${TARGET_SCOPE}/pulls/10` && bind.stalePull) {
        return json({
          ...pullWire(),
          base: { ...pullWire().base, sha: COMMIT },
        });
      }
      if (
        url.pathname === `${GATE_SCOPE}/actions/runs/${RUN.id}` && bind.staleRun
      ) {
        return json(runWire(exact.ref, { run_attempt: 2 }));
      }
    });
    assert.equal(
      (await remote.publishComment(
        exact,
        passed.receipt,
        bind.knownId,
        allowWrite,
      )).ok,
      false,
    );
    assert(calls.every(({ method }) => method === "GET"));
  }
});

Deno.test("private gate uses executed jobs for its outcome and preserves the exact aggregate for the comment", async (t) => {
  const exact = await request();
  for (
    const [workflow, failed] of [
      ["cancelled", true],
      ["success", true],
      ["timed_out", false],
    ] as const
  ) {
    await t.step(workflow, async () => {
      let conclusion = String(workflow);
      const state: { standing: ReturnType<typeof commentWire> | null } = {
        standing: null,
      };
      const { remote, calls } = fixture(exact, ({ url, method, body }) => {
        if (
          [GATE_SCOPE + ATTEMPT, `${GATE_SCOPE}/actions/runs/${RUN.id}`]
            .includes(url.pathname)
        ) return json(runWire(exact.ref, { conclusion }));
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
        if (url.pathname === COMMENT_LIST) {
          if (method === "GET") {
            return json(state.standing ? [state.standing] : []);
          }
          state.standing = commentWire(JSON.parse(body ?? "{}").body);
          return json(state.standing, 201);
        }
        if (url.pathname === COMMENT && method === "GET") {
          return json(state.standing);
        }
      });

      const result = await remote.verify(exact, RUN);
      assert.equal(result.kind, failed ? "failed" : "passed");
      assert.equal(result.receipt.aggregateConclusion, workflow);
      conclusion = "failure";
      assert.equal(
        (await remote.publishComment(exact, result.receipt, null, allowWrite))
          .ok,
        false,
      );
      assert(!calls.some(({ method }) => method === "POST"));
      conclusion = workflow;
      assert.deepEqual(
        await remote.publishComment(exact, result.receipt, null, allowWrite),
        { ok: true, value: COMMENT_ID },
      );
      assert.match(
        state.standing?.body ?? "",
        new RegExp(`gate ${result.kind}\\.`),
      );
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
