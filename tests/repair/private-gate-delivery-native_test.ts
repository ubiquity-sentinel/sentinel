import assert from "node:assert/strict";
import type {
  PrivateGateDeliveryPortV1,
  PrivateGateReceiptV1,
  PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import {
  type ReviewTaskAcceptanceV1,
  reviewTaskStatementDigest,
} from "../../src/contracts/review-receipt.ts";
import {
  checkRunWire,
  commitStatusWire,
  FakeReviewService,
  httpRespond,
  issueWire,
  makePort,
  mergeResponseWire,
  rulesetWire,
  type ScriptEntry,
  SHA1,
  SHA2,
  SHA3,
  SHA4,
  SHA5,
  statusChecksRuleWire,
  structuredCompletedFixture,
  T0,
} from "../github/helpers.ts";
import {
  BASE_REF_PATH,
  baseTipRead,
  blockedReason,
  checksRead,
  CLEAN_OPERATION_KEY,
  CLOCK,
  commentsRead,
  commitPath,
  completedCleanReceipt,
  mergeRequest,
  pullEntry,
  putCount,
  reviewsRead,
  rulesRead,
} from "../github/merge-helpers.ts";

const REPO = { owner: "example-org", name: "target", installationId: 13 };
const ISSUE = 7;
const ORIGINAL = "/repos/ubiquity-sentinel/sentinel";
const MERGE = ORIGINAL + "/pulls/1/merge";
const acceptance: ReviewTaskAcceptanceV1 = {
  issueNumber: ISSUE,
  taskDigest: await reviewTaskStatementDigest({
    issueNumber: ISSUE,
    title: "an issue",
    body: "issue body",
  }),
  verdict: "fulfilled",
  evidence: ["the exact candidate fulfills the task"],
};
const completion = await structuredCompletedFixture({
  repository: REPO,
  operationKey: CLEAN_OPERATION_KEY,
  result: {
    verdict: "clean",
    summary: "no issues found",
    findings: [],
    taskAcceptance: acceptance,
  },
});
const request = mergeRequest({
  review: completedCleanReceipt({
    repository: REPO,
    taskAcceptance: acceptance,
  }),
});
const proof = {
  workId: "sample-issue",
  tree: SHA4,
  reference: { requestKey: "b".repeat(64), runId: 4, attempt: 1 },
};

function gateReceipt(subject: PrivateGateSubjectV1): PrivateGateReceiptV1 {
  return {
    version: 1,
    request: {
      version: 1,
      binding: {
        ...subject,
        target: { fullName: `${REPO.owner}/${REPO.name}`, id: 1 },
        gate: { fullName: "example-org/ci-gate", id: 2 },
        workflowId: 3,
        workflowPath: ".github/workflows/ci.yml",
        workflowBlob: SHA1,
        event: "workflow_dispatch",
        expectedJobs: ["validate"],
        tree: SHA4,
      },
      key: "b".repeat(64),
      ref: `sentinel-gates/${"b".repeat(64)}`,
      commit: SHA2,
    },
    run: { id: 4, runNumber: 5, attempt: 1 },
    outcome: "passed",
    jobs: [{ id: 6, name: "validate", runnerId: 7, conclusion: "success" }],
    url: "https://github.com/example-org/ci-gate/actions/runs/4",
  };
}

function commitRead(
  head: typeof SHA1,
  tree: typeof SHA1,
  parents: typeof SHA1[],
): ScriptEntry {
  return {
    ...httpRespond("GET", commitPath(head), 200, {
      sha: head,
      tree: { sha: tree },
      parents: parents.map((sha) => ({ sha })),
    }),
    repeat: true,
  };
}

function nativePort(options: {
  tip?: typeof SHA1;
  landedTree?: typeof SHA1;
  liveRuns?: unknown[];
  liveStatuses?: unknown[];
  editedIssueBody?: string;
  optedOutIssue?: boolean;
  requiredCheck?: boolean;
  actionsJobs?: Record<number, unknown>;
} = {}) {
  const latest = options.liveRuns ?? [];
  const service = new FakeReviewService();
  service.readResult = completion.service;
  const pull = { body: `Resolves #${ISSUE}` };
  const script: ScriptEntry[] = [
    pullEntry(pull),
    pullEntry(pull),
    pullEntry(pull),
    reviewsRead([completion.review]),
    commentsRead([]),
    ...rulesRead(
      options.requiredCheck
        ? [statusChecksRuleWire({
          parameters: {
            required_status_checks: [{ context: "validate" }],
            strict_required_status_checks_policy: false,
          },
        })]
        : [],
      options.requiredCheck ? [rulesetWire()] : [],
    ),
    ...checksRead(options.requiredCheck ? latest : [], false, []),
    ...checksRead(latest, true, options.liveStatuses ?? []).map((entry) =>
      entry.urlPart.includes("/check-runs?")
        ? {
          ...entry,
          urlPart: entry.urlPart.replace("&page=", "&filter=all&page="),
        }
        : entry
    ),
    ...Object.entries(options.actionsJobs ?? { 501: actionsJob(501) }).map((
      [id, job],
    ) => ({
      ...httpRespond(
        "GET",
        ORIGINAL + `/actions/jobs/${id}`,
        job === null ? 404 : 200,
        job,
      ),
      repeat: true,
    })),
    httpRespond("GET", `/issues/${ISSUE}`, 200, issueWire()),
    {
      ...httpRespond(
        "GET",
        `/issues/${ISSUE}`,
        200,
        issueWire({
          ...(options.editedIssueBody === undefined
            ? {}
            : { body: options.editedIssueBody }),
          ...(options.optedOutIssue
            ? { labels: [{ name: "Sentinel:Skip" }] }
            : {}),
        }),
      ),
      repeat: true,
    },
    baseTipRead(options.tip ?? SHA2),
    commitRead(SHA1, SHA4, [SHA2]),
    commitRead(SHA3, options.landedTree ?? SHA4, [SHA2, SHA1]),
    httpRespond("PUT", MERGE, 200, mergeResponseWire(SHA3)),
  ].map((entry) => ({
    ...entry,
    urlPart: entry.urlPart.replace(
      ORIGINAL,
      `/repos/${REPO.owner}/${REPO.name}`,
    ),
  }));
  const { port, transport } = makePort({
    clock: CLOCK,
    script,
    repository: REPO,
    review: service,
  });
  const calls: PrivateGateSubjectV1[] = [];
  const gate: PrivateGateDeliveryPortV1 = {
    evaluate(subject, mode) {
      assert.equal(mode, "verify");
      calls.push(subject);
      return Promise.resolve({ kind: "passed", receipt: gateReceipt(subject) });
    },
  };
  Object.assign(port, { privateGate: gate });
  return { port, transport, calls };
}

function actionsJob(
  id: number,
  overrides: Record<string, unknown> = {},
) {
  const started = new Date(T0).toISOString();
  const completed = new Date(T0 + 2_000).toISOString();
  return {
    id,
    run_id: 71,
    run_attempt: 1,
    name: "validate",
    head_sha: SHA1,
    status: "completed",
    conclusion: "failure",
    runner_id: 3,
    started_at: started,
    completed_at: completed,
    steps: [{
      name: "validate",
      status: "completed",
      conclusion: "failure",
      started_at: started,
      completed_at: completed,
    }],
    ...overrides,
  };
}

const actionsCheck = (id: number, overrides: Record<string, unknown> = {}) =>
  checkRunWire({
    id,
    name: "validate",
    app: { slug: "github-actions" },
    conclusion: "failure",
    started_at: new Date(T0 + id).toISOString(),
    ...overrides,
  });

Deno.test("enrolled required contexts substitute only never-started jobs and genuine later success", async (t) => {
  const failed = actionsCheck(501);
  const later = actionsCheck(502, { conclusion: "success" });
  for (
    const [name, runs, jobs, expected] of [
      ["two runner-zero failures", [failed, actionsCheck(502)], {
        501: actionsJob(501, { runner_id: 0, steps: [] }),
        502: actionsJob(502, { runner_id: 0, steps: [] }),
      }, "merged"],
      [
        "started required failure",
        [failed],
        { 501: actionsJob(501) },
        "checks_failed",
      ],
      ["later genuine attempt", [failed, later], {
        501: actionsJob(501),
        502: actionsJob(502, { run_attempt: 2, conclusion: "success" }),
      }, "merged"],
      ["unrelated later workflow run", [failed, later], {
        501: actionsJob(501),
        502: actionsJob(502, {
          run_id: 72,
          run_attempt: 2,
          conclusion: "success",
        }),
      }, "checks_failed"],
      ["later skipped job", [
        failed,
        actionsCheck(502, { conclusion: "skipped" }),
      ], {
        501: actionsJob(501),
      }, "checks_failed"],
      [
        "later queued job",
        [
          failed,
          actionsCheck(502, {
            status: "queued",
            conclusion: null,
            started_at: null,
            completed_at: null,
          }),
        ],
        { 501: actionsJob(501) },
        "checks_pending",
      ],
      ["unreadable job", [failed], { 501: null }, "checks_pending"],
    ] as const
  ) {
    await t.step(name, async () => {
      const { port, transport } = nativePort({
        requiredCheck: true,
        liveRuns: [...runs],
        actionsJobs: jobs,
        liveStatuses: [
          commitStatusWire({ context: "validate", state: "success" }),
        ],
      });
      const output = await port.mergePullRequest(
        request,
        undefined,
        undefined,
        proof,
      );
      assert.ok(output.ok, JSON.stringify(output));
      if (expected === "merged") assert.equal(output.value.outcome, "merged");
      else assert.equal(blockedReason(output), expected);
      assert.equal(putCount(transport), expected === "merged" ? 1 : 0);
    });
  }
});

Deno.test("private gate native entrypoint refuses an enrolled caller with no gate proof", async () => {
  const { port, transport, calls } = nativePort();
  const blocked = await port.mergePullRequest(request);
  assert.equal(blockedReason(blocked), "checks_pending");
  assert.equal(putCount(transport), 0);
  assert.deepEqual(calls, []);
});

Deno.test("private gate native entrypoint re-verifies and lands only its tested tree", async () => {
  const { port, transport, calls } = nativePort();
  const merged = await port.mergePullRequest(
    request,
    undefined,
    undefined,
    proof,
  );
  assert.deepEqual(merged, {
    ok: true,
    value: { outcome: "merged", head: SHA1, mergeSha: SHA3 },
  });
  assert.deepEqual(calls, [{
    workId: proof.workId,
    pullNumber: 1,
    issueNumber: ISSUE,
    taskDigest: acceptance.taskDigest,
    base: SHA2,
    head: SHA1,
    baseRef: "development",
    headRef: "sentinel/fix-1",
  }]);
  assert.equal(putCount(transport), 1);
  const putIndex = transport.requests.findIndex((read) =>
    read.method === "PUT"
  );
  assert.equal(
    JSON.parse(transport.requests[putIndex].body!).merge_method,
    "merge",
  );
  assert.ok(
    transport.requests[putIndex - 1]?.url.endsWith(
      BASE_REF_PATH.replace(ORIGINAL, `/repos/${REPO.owner}/${REPO.name}`),
    ),
  );
});

Deno.test("an enrolled native merge refuses a different authorized run on the same tree", async () => {
  const { port, transport } = nativePort();
  const output = await port.mergePullRequest(request, undefined, undefined, {
    ...proof,
    reference: { requestKey: "b".repeat(64), runId: 91, attempt: 1 },
  });
  assert.equal(blockedReason(output), "checks_pending");
  assert.equal(putCount(transport), 0);
});

Deno.test("an enrolled native merge refuses an unbound tree proof for an open pull", async () => {
  const { port, transport } = nativePort();
  const output = await port.mergePullRequest(request, undefined, undefined, {
    workId: proof.workId,
    tree: proof.tree,
  });
  assert.equal(blockedReason(output), "checks_pending");
  assert.equal(putCount(transport), 0);
});

Deno.test("private gate native entrypoint refuses moved base and stale gate tree", async () => {
  const moved = nativePort({ tip: SHA5 });
  assert.equal(
    blockedReason(
      await moved.port.mergePullRequest(
        request,
        undefined,
        undefined,
        proof,
      ),
    ),
    "base_mismatch",
  );
  assert.equal(putCount(moved.transport), 0);
  const stale = nativePort();
  assert.equal(
    blockedReason(
      await stale.port.mergePullRequest(
        request,
        undefined,
        undefined,
        { ...proof, tree: SHA5 },
      ),
    ),
    "checks_pending",
  );
  assert.equal(putCount(stale.transport), 0);
});

Deno.test("private gate native entrypoint requests all target runs and preserves an older failure", async () => {
  const { port, transport } = nativePort({
    actionsJobs: {
      501: actionsJob(501),
      502: actionsJob(502, { run_id: 72, conclusion: "success" }),
    },
    liveRuns: [
      checkRunWire({
        id: 501,
        name: "validate",
        app: { slug: "github-actions" },
        conclusion: "failure",
        started_at: new Date(T0 + 1).toISOString(),
      }),
      checkRunWire({
        id: 502,
        name: "validate",
        app: { slug: "github-actions" },
        conclusion: "success",
        started_at: new Date(T0 + 2).toISOString(),
      }),
    ],
    liveStatuses: [commitStatusWire({
      context: "validate",
      state: "success",
      created_at: new Date(T0 + 2).toISOString(),
      updated_at: new Date(T0 + 3).toISOString(),
    })],
  });
  assert.equal(
    blockedReason(
      await port.mergePullRequest(request, undefined, undefined, proof),
    ),
    "checks_failed",
  );
  assert.equal(putCount(transport), 0);
  const filters = transport.requests.map(({ url }) => new URL(url))
    .filter(({ pathname }) => pathname.endsWith("/check-runs"))
    .map(({ searchParams }) => searchParams.get("filter"));
  assert.deepEqual(filters, [null, "all"]);
});

Deno.test("private gate native entrypoint refuses a task edit during gate verification", async () => {
  const { port, transport, calls } = nativePort({
    editedIssueBody: "updated task",
  });
  const merged = await port.mergePullRequest(
    request,
    undefined,
    undefined,
    proof,
  );
  assert.equal(blockedReason(merged), "review_required");
  assert.equal(calls.length, 1);
  assert.equal(putCount(transport), 0);
});

Deno.test("private gate native entrypoint refuses a late issue opt-out", async () => {
  const { port, transport, calls } = nativePort({ optedOutIssue: true });
  const merged = await port.mergePullRequest(
    request,
    undefined,
    undefined,
    proof,
  );
  assert.equal(blockedReason(merged), "review_required");
  assert.equal(calls.length, 1);
  assert.equal(putCount(transport), 0);
});

Deno.test("private gate native entrypoint does not book a landed commit with a different tree", async () => {
  const { port, transport } = nativePort({ landedTree: SHA5 });
  const landed = await port.mergePullRequest(
    request,
    undefined,
    undefined,
    proof,
  );
  assert.deepEqual(landed, {
    ok: true,
    value: {
      outcome: "merged_off_tip",
      head: SHA1,
      mergeSha: SHA3,
      parents: [SHA2, SHA1],
    },
  });
  assert.equal(putCount(transport), 1);
});
