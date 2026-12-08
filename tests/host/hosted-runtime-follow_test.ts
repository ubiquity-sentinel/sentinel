import assert from "node:assert/strict";
import {
  ciRun,
  D,
  executionIntent,
  FollowFake,
  installation,
  L,
  matrixWaveIndex,
  matrixWaveReservation,
  OLDER,
  P,
  response,
  retriedInstallation,
  supervisorRun,
} from "./hosted-runtime-follow-fixtures.ts";
import { FOLLOW_MATRIX_WAVE_DEADLINE_MS } from "../../src/host/hosted-runtime-follow-matrix.ts";
import {
  FOLLOW_SCAN_RETRY,
  FollowError,
  HostedRuntimeFollowApi,
} from "../../src/host/hosted-runtime-follow-api.ts";
import { sha256Hex } from "../../src/state/state-records.ts";

Deno.test("follow selects the ancestry-maximal green SHA despite reversed CI ordering", async () => {
  const api = new FollowFake();
  api.ci.get(OLDER)!.unshift(ciRun(OLDER, 99));
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced");
  assert.equal(result.launcherSha, OLDER);
  assert.equal(api.launcher, OLDER);
  assert.equal(result.journal.ciRunId, 20);
  assert.equal(result.journal.ciAttempt, 1);
  assert.equal(result.journal.installedRevision, P);
  assert.equal(result.journal.observedDevelopmentSha, D);
  assert.equal(result.journal.previousLauncherSha, L);
  assert.equal(api.mutations, 1);
  assert.equal(result.safeToDispatch, true);
  assert.deepEqual(api.journals, [result.journal]);
});

Deno.test("follow exhausts CI run and attempt-job pagination", async () => {
  const api = new FollowFake();
  api.ci.set(
    D,
    Array.from({ length: 101 }, (_, index) =>
      ciRun(D, 1000 + index, {
        conclusion: index === 100 ? "success" : "failure",
      })),
  );
  api.jobs.set(
    1100,
    Array.from({ length: 101 }, (_, index) => ({
      id: 9000 + index,
      run_id: 1100,
      run_attempt: 1,
      head_sha: D,
      name: index === 100 ? "test-local" : `shard-${index}`,
      status: "completed",
      conclusion: "success",
    })),
  );
  const result = await api.follow();
  assert.equal(result.launcherSha, D);
  assert.equal(result.journal.ciRunId, 1100);
  assert.ok(
    api.requests.some((request) =>
      request.url.includes("head_sha=") && request.url.includes("page=2")
    ),
  );
  assert.ok(
    api.requests.some((request) =>
      request.url.includes("/jobs?") && request.url.includes("page=2")
    ),
  );
});

Deno.test("follow selects the newest green first-parent descendant when both revisions are green", async () => {
  const api = new FollowFake();
  api.ci.set(D, [ciRun(D, 5, { updated_at: "2020-01-01T00:00:00Z" })]);
  api.ci.set(OLDER, [
    ciRun(OLDER, 999, { updated_at: "2030-01-01T00:00:00Z" }),
  ]);
  const result = await api.follow();
  assert.equal(result.journal.candidateSha, D);
  assert.equal(api.launcher, D);
});

Deno.test("follow rechecks the latest CI attempt before its sole CAS", async () => {
  const api = new FollowFake();
  let reads = 0;
  api.intercept = (_request, url) =>
    url.pathname.endsWith("/actions/runs/20") && ++reads === 2
      ? response(
        ciRun(OLDER, 20, {
          run_attempt: 2,
          status: "in_progress",
          conclusion: null,
        }),
      )
      : undefined;
  assert.equal((await api.follow()).journal.reason, "ci_changed");
  assert.equal(api.mutations, 0);
});

Deno.test("follow CAS cannot overwrite a concurrent launcher advance after the fresh head reads", async () => {
  const api = new FollowFake();
  api.intercept = (request, url) => {
    if (request.method === "POST" && url.pathname === "/graphql") {
      api.launcher = D;
    }
    return undefined;
  };
  const result = await api.follow();
  assert.equal(result.journal.reason, "ref_conflict");
  assert.equal(result.safeToDispatch, false);
  assert.equal(api.launcher, D);
  assert.equal(api.mutations, 1);
});

Deno.test("follow defers when the captured launcher is outside the first-parent chain", async () => {
  const api = new FollowFake();
  api.parents.set(OLDER, [P]);
  const result = await api.follow();
  assert.equal(result.journal.reason, "launcher_diverged");
  assert.equal(api.launcher, L);
  assert.equal(api.mutations, 0);
});

Deno.test("follow advances across an integration merge that carries the launcher as its second parent", async () => {
  // development was fast-forwarded to a merge made on the feature branch, so
  // the launcher is an ancestor of the tip but off its first-parent line.
  const api = new FollowFake();
  const side = "5".repeat(40);
  api.installed = L;
  api.parents.set(OLDER, [side, L]);
  api.parents.set(side, [P]);
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced", result.journal.reason);
  assert.equal(result.launcherSha, OLDER);
  assert.equal(api.launcher, OLDER);
  assert.equal(api.mutations, 1);
});

Deno.test("follow rejects green commits that do not descend from the installed revision", async () => {
  const api = new FollowFake();
  api.installed = "9".repeat(40);
  const result = await api.follow();
  assert.equal(result.journal.decision, "deferred");
  assert.equal(result.journal.reason, "no_eligible_candidate");
  assert.equal(api.mutations, 0);
});

Deno.test("follow reports an atomic expected-old-SHA CAS conflict without retry", async () => {
  const api = new FollowFake();
  api.mutation = "conflict";
  const result = await api.follow();
  assert.equal(result.journal.decision, "deferred");
  assert.equal(result.journal.reason, "ref_conflict");
  assert.equal(api.mutations, 1);
  assert.equal(api.launcher, L);
  assert.equal(result.safeToDispatch, true);
});

Deno.test("follow readback mismatch fails closed", async () => {
  const api = new FollowFake();
  api.mutation = "mismatch";
  const result = await api.follow();
  assert.equal(result.journal.decision, "failed");
  assert.equal(result.journal.reason, "readback_mismatch");
  assert.equal(result.exitCode, 1);
  assert.equal(result.safeToDispatch, false);
  assert.equal(api.pauses.length, 5);
  assert.ok(api.pauses.every((pause) => pause === 5_000));
});

Deno.test("follow waits out an eventually consistent launcher readback", async () => {
  const api = new FollowFake();
  let staleReads = 0;
  api.intercept = (request, url) => {
    if (
      request.method === "GET" && api.mutations > 0 && staleReads < 2 &&
      url.pathname.endsWith("/git/ref/heads/sentinel-supervisor")
    ) {
      staleReads++;
      return response({
        ref: "refs/heads/sentinel-supervisor",
        object: { type: "commit", sha: L },
      });
    }
    return undefined;
  };
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced");
  assert.equal(result.journal.reason, "ci_green_descendant");
  assert.equal(result.launcherSha, OLDER);
  assert.equal(result.safeToDispatch, true);
  assert.equal(staleReads, 2);
  assert.deepEqual(api.pauses.slice(-2), [5_000, 5_000]);
});

Deno.test("follow never retries an ambiguous ref mutation", async () => {
  const api = new FollowFake();
  api.mutation = "lost";
  const result = await api.follow();
  assert.equal(result.journal.decision, "failed");
  assert.equal(result.safeToDispatch, false);
  assert.equal(api.launcher, OLDER);
  assert.equal(api.mutations, 1);
  assert.ok(!JSON.stringify(result).includes("private material"));
});

Deno.test("follow defaults off and only exact on enables the native-token ref write", async () => {
  for (const flag of ["off", "", "true", "ON"]) {
    const api = new FollowFake();
    const result = await api.follow(flag);
    assert.equal(result.journal.decision, "dry_run");
    assert.equal(result.journal.candidateSha, OLDER);
    assert.equal(result.launcherSha, L);
    assert.equal(api.mutations, 0);
  }
});

Deno.test("follow excludes failed bootstrap SHAs, including retained failures after restoration", async () => {
  for (const phase of ["rolled_back", "rollback_failed"]) {
    const api = new FollowFake();
    api.ci.set(D, [ciRun(D, 30)]);
    api.installations = [installation(D, phase)];
    const result = await api.follow();
    assert.equal(result.journal.candidateSha, OLDER);
    assert.equal(api.launcher, OLDER);
  }
});

Deno.test("follow defers when every successor has a failed bootstrap journal", async () => {
  const api = new FollowFake();
  api.installations = [installation(OLDER)];
  const result = await api.follow();
  assert.equal(result.journal.decision, "deferred");
  assert.equal(api.mutations, 0);
});

Deno.test("follow defers while a persisted installation or rollback intent is unresolved", async () => {
  for (
    const phase of [
      "requested",
      "bootstrapping",
      "rollback_pending",
      "rollback_verifying",
    ]
  ) {
    const api = new FollowFake();
    api.installations = [installation(OLDER, phase)];
    assert.equal(
      (await api.follow()).journal.reason,
      "installation_unresolved",
    );
    assert.equal(api.mutations, 0);
  }
});

Deno.test("follow reads a retried bootstrap journal: unresolved while retrying, never followed once failed (#191)", async () => {
  const retrying = new FollowFake();
  retrying.installations = [retriedInstallation(OLDER, "bootstrapping")];
  assert.equal(
    (await retrying.follow()).journal.reason,
    "installation_unresolved",
  );
  assert.equal(retrying.mutations, 0);
  for (const phase of ["rolled_back", "rollback_failed"]) {
    const api = new FollowFake();
    api.ci.set(D, [ciRun(D, 30)]);
    api.installations = [retriedInstallation(D, phase)];
    const result = await api.follow();
    assert.equal(result.journal.candidateSha, OLDER);
    assert.equal(api.launcher, OLDER);
  }
});

Deno.test("follow rejects malformed installation history rather than skipping its failed-bootstrap guard", async () => {
  const api = new FollowFake();
  api.installations = [installation(D)];
  api.installations[0].bootstrapProof = { outcome: "failed" };
  assert.equal(
    (await api.follow()).journal.reason,
    "invalid_installation_journal",
  );
  assert.equal(api.mutations, 0);
});

Deno.test("follow never treats incomplete CI pagination as an older-candidate fallback", async () => {
  const api = new FollowFake();
  api.intercept = (_request, url) =>
    url.pathname.endsWith("/353613034/runs")
      ? response({ total_count: 2, workflow_runs: [ciRun(D, 30)] })
      : undefined;
  const result = await api.follow();
  assert.equal(result.journal.reason, "incomplete_pagination");
  assert.equal(api.mutations, 0);
  // Persistent inconsistency is re-listed from page 1 a bounded number of
  // times with backoff, then refused exactly as before.
  assert.equal(ciListings(api), FOLLOW_SCAN_RETRY.listAttempts);
  assert.deepEqual(api.pauses, [1_000, 2_000, 4_000, 8_000]);
});

function ciListings(api: FollowFake): number {
  return api.requests.filter((request) =>
    new URL(request.url).pathname.endsWith("/353613034/runs")
  ).length;
}

Deno.test("follow re-lists a transiently inconsistent CI listing and proceeds", async () => {
  const api = new FollowFake();
  let missed = false;
  api.intercept = (_request, url) => {
    if (!url.pathname.endsWith("/353613034/runs") || missed) return undefined;
    missed = true;
    return response({ total_count: 2, workflow_runs: [ciRun(D, 30)] });
  };
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced");
  assert.equal(api.launcher, OLDER);
  assert.equal(api.mutations, 1);
  assert.deepEqual(api.pauses, [1_000]);
  // D: one inconsistent and one complete listing; OLDER: one listing.
  assert.equal(ciListings(api), 3);
});

Deno.test("follow listing retry pauses never outlive the overall deadline", async () => {
  let requests = 0;
  const api = new HostedRuntimeFollowApi(
    () => {
      requests++;
      return Promise.resolve({
        status: 200,
        headers: new Headers(),
        bodyText: JSON.stringify({ total_count: 1, workflow_runs: [] }),
      });
    },
    "synthetic",
    50,
    undefined,
    () => new Promise<void>(() => {}),
  );
  try {
    await assert.rejects(
      api.list("/actions/workflows/supervisor.yml/runs", "workflow_runs"),
      (error) =>
        error instanceof FollowError && error.reason === "follow_deadline",
    );
    assert.equal(requests, 1);
  } finally {
    api.dispose();
  }
});

Deno.test("follow page bound and truncated state tree defer rather than accepting partial reads", async () => {
  const api = new FollowFake();
  api.ci.set(
    D,
    Array.from({ length: 101 }, (_, index) => ciRun(D, index + 100)),
  );
  assert.equal(
    (await api.follow("on", { maxPages: 1 })).journal.reason,
    "pagination_limit",
  );
  api.treeTruncated = true;
  assert.equal((await api.follow()).journal.reason, "incomplete_state_tree");
  assert.equal(api.mutations, 0);
});

Deno.test("follow rejects non-push, foreign repository, pending and unsuccessful required jobs", async () => {
  for (
    const changes of [{ event: "pull_request" }, { head_branch: "other" }, {
      status: "in_progress",
    }, { head_repository: { id: 999, full_name: "fork/sentinel" } }]
  ) {
    const api = new FollowFake();
    api.ci.set(D, [ciRun(D, 30, changes)]);
    assert.equal((await api.follow()).journal.candidateSha, OLDER);
  }
  for (const conclusion of ["failure", "cancelled", "skipped", null]) {
    const api = new FollowFake();
    api.jobs.set(20, [{
      id: 2000,
      run_id: 20,
      run_attempt: 1,
      head_sha: OLDER,
      name: "test-local",
      status: "completed",
      conclusion,
    }]);
    assert.equal((await api.follow()).journal.decision, "deferred");
  }
});

Deno.test("follow binds required jobs to the latest explicit run attempt", async () => {
  const api = new FollowFake();
  api.ci.set(OLDER, [ciRun(OLDER, 20, { run_attempt: 2 })]);
  api.jobs.set(20, [{
    id: 2000,
    run_id: 20,
    run_attempt: 1,
    head_sha: OLDER,
    name: "test-local",
    status: "completed",
    conclusion: "success",
  }]);
  assert.equal((await api.follow()).journal.reason, "ci_job_identity_mismatch");
  assert.equal(api.mutations, 0);
});

Deno.test("follow refuses branch and release-state drift immediately before CAS", async () => {
  for (const moved of ["development", "release", "launcher"]) {
    const api = new FollowFake();
    let jobReads = 0;
    api.intercept = (_request, url) => {
      if (url.pathname.endsWith("/20/attempts/1/jobs") && ++jobReads === 2) {
        if (moved === "development") api.development = "d".repeat(40);
        if (moved === "release") api.stateHead = "e".repeat(40);
        if (moved === "launcher") api.launcher = "f".repeat(40);
      }
      return undefined;
    };
    assert.equal((await api.follow()).journal.reason, "heads_changed");
    assert.equal(api.mutations, 0);
  }
});

Deno.test("follow refuses an active supervisor and bounded first-parent scans", async () => {
  const api = new FollowFake();
  api.supervisorRuns = [supervisorRun(L, 88)];
  assert.equal((await api.follow()).journal.reason, "supervisor_in_flight");
  api.supervisorRuns = [];
  assert.equal(
    (await api.follow("on", { maxDepth: 1 })).journal.reason,
    "first_parent_depth_limit",
  );
  assert.equal(api.mutations, 0);
});

Deno.test("follow skips a candidate whose workflow files differ from the launcher and advances to an older one", async () => {
  // The native dispatcher token cannot move a ref onto changed workflow
  // files: the newest green D changes them, so the follow takes OLDER.
  const api = new FollowFake();
  api.ci.set(D, [ciRun(D, 5)]);
  api.ci.set(OLDER, [ciRun(OLDER, 6)]);
  api.workflowTrees.set(D, "d".repeat(40));
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced");
  assert.equal(result.journal.candidateSha, OLDER);
  assert.equal(api.launcher, OLDER);
  assert.equal(api.mutations, 1);
});

Deno.test("follow defers without a ref write when every candidate changes workflow files", async () => {
  const api = new FollowFake();
  api.ci.set(D, [ciRun(D, 5)]);
  api.ci.set(OLDER, [ciRun(OLDER, 6)]);
  api.workflowTrees.set(D, "d".repeat(40));
  api.workflowTrees.set(OLDER, "d".repeat(40));
  const result = await api.follow();
  assert.equal(result.journal.decision, "deferred");
  assert.equal(result.journal.reason, "workflow_change_needs_owner_advance");
  assert.equal(api.mutations, 0);
  assert.equal(api.launcher, L);
  assert.equal(result.exitCode, 0, "a deferral never fails the dispatcher");
  assert.equal(result.safeToDispatch, true, "the current launcher still runs");
});

Deno.test("follow proceeds past a completed but unsettled recorded execution (#m22)", async () => {
  // Dispatch finalize cannot settle its own run while GitHub's jobs API lags.
  // A completed run at the exact recorded identity must not block the follow.
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const api = new FollowFake();
    api.execution = executionIntent(88);
    api.supervisorRuns = [
      supervisorRun(L, 88, { status: "completed", conclusion }),
    ];
    const result = await api.follow();
    assert.equal(result.journal.decision, "advanced", conclusion);
    assert.equal(result.journal.reason, "ci_green_descendant", conclusion);
    assert.equal(result.journal.candidateSha, OLDER, conclusion);
    assert.equal(result.launcherSha, OLDER, conclusion);
    assert.equal(api.launcher, OLDER, conclusion);
    assert.equal(api.mutations, 1, conclusion);
    assert.deepEqual(result.journal.staleExecution, {
      runId: 88,
      runAttempt: 1,
    }, conclusion);
  }
  const dry = new FollowFake();
  dry.execution = executionIntent(88);
  dry.supervisorRuns = [
    supervisorRun(L, 88, { status: "completed", conclusion: "failure" }),
  ];
  const dryRun = await dry.follow("off");
  assert.equal(dryRun.journal.decision, "dry_run");
  assert.equal(dryRun.journal.candidateSha, OLDER);
  assert.equal(dry.mutations, 0);
});

Deno.test("follow still refuses an execution whose run is active, mismatched or unavailable (#m22)", async () => {
  const variants: Array<[string, (api: FollowFake) => void]> = [
    ["in_progress", (api) => {
      api.supervisorRuns = [
        supervisorRun(L, 88, { status: "in_progress", conclusion: null }),
      ];
    }],
    ["queued", (api) => {
      api.supervisorRuns = [supervisorRun(L, 88)];
    }],
    ["completed-other-head", (api) => {
      api.supervisorRuns = [
        supervisorRun(D, 88, { status: "completed", conclusion: "failure" }),
      ];
    }],
    ["completed-other-attempt", (api) => {
      api.supervisorRuns = [
        supervisorRun(L, 88, {
          status: "completed",
          conclusion: "failure",
          run_attempt: 2,
        }),
      ];
    }],
    ["completed-other-path", (api) => {
      api.supervisorRuns = [
        supervisorRun(L, 88, {
          status: "completed",
          conclusion: "failure",
          path: ".github/workflows/backend-ci.yml",
        }),
      ];
    }],
    ["not-found", (api) => {
      api.intercept = (_request, url) =>
        url.pathname.endsWith("/actions/runs/88")
          ? response({ message: "Not Found" }, 404)
          : undefined;
    }],
  ];
  for (const [name, arrange] of variants) {
    const api = new FollowFake();
    api.execution = executionIntent(88);
    arrange(api);
    const result = await api.follow();
    assert.equal(result.journal.decision, "deferred", name);
    assert.equal(result.journal.reason, "execution_in_flight", name);
    assert.equal(result.safeToDispatch, true, name);
    assert.equal(api.mutations, 0, name);
  }
});

Deno.test("follow applies installation and supervisor gates after a stale execution (#m22)", async () => {
  const unresolved = new FollowFake();
  unresolved.execution = executionIntent(88);
  unresolved.supervisorRuns = [
    supervisorRun(L, 88, { status: "completed", conclusion: "failure" }),
  ];
  unresolved.installations = [installation(OLDER, "bootstrapping")];
  const deferred = await unresolved.follow();
  assert.equal(deferred.journal.reason, "installation_unresolved");
  assert.deepEqual(deferred.journal.staleExecution, {
    runId: 88,
    runAttempt: 1,
  });

  const active = new FollowFake();
  active.execution = executionIntent(88);
  active.supervisorRuns = [
    supervisorRun(L, 88, { status: "completed", conclusion: "failure" }),
    supervisorRun(L, 89),
  ];
  assert.equal((await active.follow()).journal.reason, "supervisor_in_flight");
  assert.equal(active.mutations, 0);
});

Deno.test("follow proceeds when the maintenance-index ref is verified absent (#287)", async () => {
  const api = new FollowFake();
  const result = await api.follow();
  assert.equal(result.journal.decision, "advanced");
  assert.equal(api.mutations, 1);
  assert.equal(api.launcher, OLDER);
  assert.ok(
    api.requests.some((request) =>
      new URL(request.url).pathname.endsWith(
        "/git/matching-refs/heads/sentinel-state/maintenance-index",
      )
    ),
  );
});

Deno.test("follow fails closed on unreadable maintenance-index refs (#287)", async (t) => {
  const cases = [
    ["transport", new Error("unavailable maintenance index")],
    ...[401, 403, 404, 429, 500].map((status) =>
      [String(status), response({ message: "Unavailable" }, status)] as const
    ),
    ["malformed", response({})],
    ["null", response(null)],
    [
      "wrong ref",
      response([{
        ref: "refs/heads/sentinel-state/maintenance-index-other",
        object: { type: "commit", sha: P },
      }]),
    ],
  ] as const;
  for (const [name, outcome] of cases) {
    await t.step(name, async () => {
      const api = new FollowFake();
      api.intercept = (_request, url) => {
        if (!url.pathname.endsWith("/maintenance-index")) return;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      };
      const result = await api.follow();
      assert.equal(result.journal.decision, "deferred");
      assert.equal(api.mutations, 0);
      assert.equal(api.launcher, L);
    });
  }
});

Deno.test("follow advances with a maintenance index above 1,500,000 base64 characters", async () => {
  const small = new FollowFake();
  const large = new FollowFake();
  const id = "c".repeat(64);
  const runId = 41319256619;
  const producerCount = 3_500;
  const index = matrixWaveIndex(executionIntent(runId), [id], producerCount);
  const historicalProducers = Array.from(
    { length: producerCount - 1 },
    (_, offset) => {
      const sequence = producerCount - offset - 1;
      return {
        head: sequence.toString(16).padStart(40, "0"),
        sequence,
        execution: executionIntent(runId - offset - 1, {
          createdAt: large.now - FOLLOW_MATRIX_WAVE_DEADLINE_MS - offset - 1,
        }),
        proofFingerprint: "a".repeat(64),
      };
    },
  );
  small.matrixIndex = index;
  large.matrixIndex = {
    ...index,
    producers: [...index.producers, ...historicalProducers],
  };
  assert.ok(btoa(JSON.stringify(large.matrixIndex)).length > 1_500_000);
  for (const api of [small, large]) {
    api.repairReservations.set(
      id,
      matrixWaveReservation(id, api.now - 60_000, "submitted"),
    );
  }

  const expected = await small.follow();
  assert.equal(expected.journal.decision, "advanced");
  assert.deepEqual(await large.follow(), expected);
  assert.equal(large.mutations, 1);
  assert.equal(large.launcher, OLDER);
});

Deno.test("follow refuses a reservation blob above 1,500,000 base64 characters", async () => {
  const api = new FollowFake();
  const id = "c".repeat(64);
  api.matrixIndex = matrixWaveIndex(executionIntent(41319256619), [id]);
  const reservation = matrixWaveReservation(id, api.now - 60_000, "submitted");
  api.repairReservations.set(id, reservation);
  const blobSha = (await sha256Hex(id)).slice(0, 40);
  // Whitespace keeps the reservation valid JSON while crossing the size limit.
  const content = btoa(JSON.stringify(reservation).padEnd(1_125_001));
  assert.ok(content.length > 1_500_000);
  api.intercept = (_request, url) =>
    url.pathname.endsWith(`/git/blobs/${blobSha}`)
      ? response({ sha: blobSha, encoding: "base64", content })
      : undefined;

  const result = await api.follow();
  assert.equal(result.journal.decision, "deferred");
  assert.equal(result.journal.reason, "matrix_wave_unreadable");
  assert.equal(api.mutations, 0);
  assert.equal(api.launcher, L);
});

Deno.test("follow holds while the installed runtime's matrix wave is unsettled and proceeds once it settles", async () => {
  const api = new FollowFake();
  const reservations = Array.from(
    { length: 33 },
    (_, index) => (index + 1).toString(16).padStart(64, "0"),
  );
  api.matrixIndex = matrixWaveIndex(
    executionIntent(41319256619, {
      revision: P,
      launcherSha: L,
      createdAt: api.now - 60_000,
    }),
    reservations,
  );
  for (const id of reservations) {
    api.repairReservations.set(
      id,
      matrixWaveReservation(id, api.now - 60_000, "reserved"),
    );
  }
  const held = await api.follow();
  assert.equal(held.journal.decision, "deferred");
  assert.equal(held.journal.reason, "matrix_wave_in_flight");
  assert.equal(api.mutations, 0);
  assert.equal(api.launcher, L);
  for (const id of reservations) {
    api.repairReservations.set(
      id,
      matrixWaveReservation(id, api.now - 60_000, "submitted"),
    );
  }
  const advanced = await api.follow();
  assert.equal(advanced.journal.decision, "advanced");
  assert.equal(advanced.journal.reason, "ci_green_descendant");
  assert.equal(api.mutations, 1);
  assert.equal(api.launcher, OLDER);
});

Deno.test("follow proceeds past a matrix wave older than its deadline", async () => {
  const api = new FollowFake();
  const reservations = ["c".repeat(64)];
  api.matrixIndex = matrixWaveIndex(
    executionIntent(41319256619, {
      revision: P,
      launcherSha: L,
      createdAt: api.now - FOLLOW_MATRIX_WAVE_DEADLINE_MS - 1,
    }),
    reservations,
  );
  for (const id of reservations) {
    api.repairReservations.set(
      id,
      matrixWaveReservation(
        id,
        api.now - FOLLOW_MATRIX_WAVE_DEADLINE_MS - 1,
        "reserved",
      ),
    );
  }
  const advanced = await api.follow();
  assert.equal(advanced.journal.decision, "advanced");
  assert.equal(api.mutations, 1);
});
