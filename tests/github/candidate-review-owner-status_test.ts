/** The Actions client may prove owner absence only for an authenticated repair job. */
import assert from "node:assert/strict";
import { asGitSha, asWorkItemId } from "../../src/contracts/brands.ts";
import {
  issueCandidateKey,
  parseIssueCandidateReviewRowV1,
} from "../../src/contracts/issue-candidate-review.ts";
import { HOSTED_ACTIONS_CLOCK_TOLERANCE_MS } from "../../src/contracts/hosted-supervisor.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { GitHubApiClient } from "../../src/github/client.ts";
import { REPO as TARGET } from "../state/helpers.ts";
import {
  API_BASE,
  ATTEMPT_PATH,
  attemptBody,
  intent,
  JOB_FINISHED,
  JOB_ID,
  jobBody,
  jobsBody,
  LAUNCHER,
  makeRig,
  OBSERVED,
  PR_BASE,
  PR_HEAD,
  response,
  REVISION,
  RUN_ATTEMPT,
  RUN_ID,
  scriptAttemptAndJobs,
  STEP_STARTED,
  T0,
} from "./hosted-execution-helpers.ts";

async function running(requestedAt = STEP_STARTED) {
  const owner = intent();
  const binding = {
    repository: TARGET,
    taskId: asWorkItemId("issue-owner-status-fixture"),
    issueNumber: 31,
    taskDigest: "a".repeat(64),
    base: PR_BASE,
    head: PR_HEAD,
    tree: asGitSha("b".repeat(40)),
    controllerRevision: REVISION,
  };
  const key = await issueCandidateKey(binding);
  const requestId = `issue-review:${key}`;
  const latestStartAt = Math.max(STEP_STARTED, requestedAt) + 200;
  const row = parseIssueCandidateReviewRowV1({
    version: "v2",
    kind: "issue_candidate_review",
    phase: "running",
    binding,
    reservationId: "c".repeat(64),
    requestId,
    round: 1,
    requestedAt,
    attempt: {
      key,
      previousKey: null,
      latestStartAt,
      settleBy: Math.max(JOB_FINISHED, latestStartAt) + 500,
    },
    ownerExecution: owner,
    execution: {
      ownerRunId: owner.id,
      invocationId: requestId,
      threadId: "candidate-owner-thread",
      submittedProvider: "openai",
      model: null,
      reasoning: null,
      nativeReview: { mode: "review/start", targetDigest: "d".repeat(64) },
      startMayOccur: true,
    },
  });
  assert.ok(row.phase === "running" && row.ownerExecution);
  return row;
}

const UNTIL = OBSERVED + 10_000;

Deno.test("candidate review owner status accepts an intent allocated before its completed owning job", async () => {
  const rig = makeRig();
  // The previous invocation saved the intent. This repair job owned the
  // later running claim and had time to start before latestStartAt.
  const review = await running(T0 - HOSTED_ACTIONS_CLOCK_TOLERANCE_MS - 1);
  scriptAttemptAndJobs(rig, attemptBody(), jobsBody([jobBody()]));
  const status = await rig.client.readCandidateReviewOwnerStatus(review, UNTIL);
  assert.deepEqual(status, portOk("ended"));
});

Deno.test("candidate review owner status refuses a job that ended before the intent existed", async () => {
  const rig = makeRig();
  const review = await running(
    JOB_FINISHED + HOSTED_ACTIONS_CLOCK_TOLERANCE_MS + 1,
  );
  scriptAttemptAndJobs(rig, attemptBody(), jobsBody([jobBody()]));
  const status = await rig.client.readCandidateReviewOwnerStatus(review, UNTIL);
  assert.equal(status.ok, false);
});

Deno.test("candidate review owner status keeps an in-progress repair job live", async () => {
  const rig = makeRig();
  scriptAttemptAndJobs(
    rig,
    attemptBody({ status: "in_progress", conclusion: null }),
    jobsBody([{
      ...jobBody({ status: "in_progress", conclusion: null }),
      completed_at: null,
    }]),
  );
  const status = await rig.client.readCandidateReviewOwnerStatus(
    await running(),
    UNTIL,
  );
  assert.deepEqual(status, portOk("live"));
});

for (const conclusion of ["cancelled", "timed_out"] as const) {
  Deno.test(`candidate review owner status authenticates an ended ${conclusion} repair job`, async () => {
    const rig = makeRig();
    scriptAttemptAndJobs(
      rig,
      attemptBody({ conclusion }),
      jobsBody([jobBody({ conclusion })]),
    );
    const status = await rig.client.readCandidateReviewOwnerStatus(
      await running(),
      UNTIL,
    );
    assert.deepEqual(status, portOk("ended"));
  });
}

for (
  const [name, attempt, jobs] of [
    ["foreign run", attemptBody({ runId: RUN_ID + 1 }), jobsBody([jobBody()])],
    [
      "foreign attempt",
      attemptBody({ attempt: RUN_ATTEMPT + 1 }),
      jobsBody([jobBody()]),
    ],
    [
      "foreign launcher revision",
      attemptBody({ headSha: PR_HEAD }),
      jobsBody([jobBody()]),
    ],
    [
      "foreign repository",
      attemptBody({ repo: "example/other" }),
      jobsBody([jobBody()]),
    ],
    [
      "foreign repair job",
      attemptBody(),
      jobsBody([jobBody({ runId: RUN_ID + 1 })]),
    ],
    [
      "repair job from another attempt",
      attemptBody(),
      jobsBody([jobBody({ attempt: RUN_ATTEMPT + 1 })]),
    ],
    [
      "repair job from another revision",
      attemptBody(),
      jobsBody([jobBody({ headSha: REVISION })]),
    ],
    ["absent repair job", attemptBody(), jobsBody([jobBody({ name: "plan" })])],
    [
      "multiple repair jobs",
      attemptBody(),
      jobsBody([jobBody(), jobBody({ id: JOB_ID + 1 })]),
    ],
    ["incomplete job listing", attemptBody(), jobsBody([jobBody()], 2)],
    [
      "repair job without a terminal conclusion",
      attemptBody(),
      jobsBody([jobBody({ conclusion: null })]),
    ],
  ] as const
) {
  Deno.test(`candidate review owner status cannot establish absence from ${name}`, async () => {
    const rig = makeRig();
    scriptAttemptAndJobs(rig, attempt, jobs);
    const status = await rig.client.readCandidateReviewOwnerStatus(
      await running(),
      UNTIL,
    );
    assert.equal(status.ok, false);
  });
}

Deno.test("candidate review owner status refuses a mismatched durable controller revision", async () => {
  const rig = makeRig();
  const review = await running();
  assert.ok(review.ownerExecution);
  const status = await rig.client.readCandidateReviewOwnerStatus({
    ...review,
    ownerExecution: { ...review.ownerExecution, revision: LAUNCHER },
  }, UNTIL);
  assert.equal(status.ok, false);
  assert.deepEqual(rig.http.calls, []);
});

Deno.test("candidate review owner status refuses a client outside the hosted controller scope", async () => {
  const rig = makeRig();
  const client = new GitHubApiClient({
    repository: TARGET,
    apiBaseUrl: API_BASE,
    http: rig.http.transport,
    auth: {
      authorizationHeader: () => Promise.resolve(portOk("Bearer fixture")),
    },
    cooldownGate: rig.gate,
    clock: rig.clock,
  });
  const status = await client.readCandidateReviewOwnerStatus(
    await running(),
    UNTIL,
  );
  assert.equal(status.ok, false);
  assert.deepEqual(rig.http.calls, []);
});

Deno.test("candidate review owner status refuses an unavailable authenticated attempt read", async () => {
  const rig = makeRig();
  rig.http.on("GET", ATTEMPT_PATH, () => response(503, {}));
  const status = await rig.client.readCandidateReviewOwnerStatus(
    await running(),
    UNTIL,
  );
  assert.equal(status.ok, false);
});
