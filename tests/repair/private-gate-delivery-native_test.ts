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
  type ScriptEntry,
  SHA1,
  SHA2,
  SHA3,
  SHA4,
  SHA5,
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
const proof = { workId: "sample-issue", tree: SHA4 };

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
    ...rulesRead([], []),
    ...checksRead([], false, []),
    ...checksRead(latest, true, options.liveStatuses ?? []).map((entry) =>
      entry.urlPart.includes("/check-runs?")
        ? {
          ...entry,
          urlPart: entry.urlPart.replace("&page=", "&filter=all&page="),
        }
        : entry
    ),
    {
      ...httpRespond("GET", ORIGINAL + "/actions/jobs/501", 200, {
        id: 501,
        head_sha: SHA1,
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "validate" }],
        runner_id: 2,
      }),
      repeat: true,
    },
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
  assert.ok(
    transport.requests[putIndex - 1]?.url.endsWith(
      BASE_REF_PATH.replace(ORIGINAL, `/repos/${REPO.owner}/${REPO.name}`),
    ),
  );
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
