import assert from "node:assert/strict";
import {
  agentJobReviewRoundVerdict,
  agentJobTask,
  reviewAgentJobHead,
  type ReviewAgentJobHeadInput,
} from "../../ops/agent-jobs-native-review.ts";
import { gitOk } from "../../ops/agent-jobs-git.ts";
import {
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewRowV1,
} from "../../src/contracts/issue-candidate-review.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { CandidateReviewService } from "../../src/github/candidate-review-service.ts";
import { prioritySeverity } from "../../src/github/review-normalize.ts";
import type { ReviewResultV1 } from "../../src/github/review-result-contracts.ts";
import { PRIVATE_GATE_CORRECTION_TAG } from "../../src/repair/ci-correction-policy.ts";
import { markCandidateReviewAttempt } from "../../src/repair/issue-candidate-markers.ts";
import { MAX_CORRECTION_FINDINGS } from "../../src/repair/review-feedback.ts";
import {
  classifyReviewTerminalDisposition,
  type ReviewTerminalDispositionV1,
  TASK_ACCEPTANCE_NOT_FULFILLED_DETAIL,
} from "../../src/repair/review-gate.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  snapshotFixture,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import {
  reservation,
  reviewReceipt,
  SHA1,
  SHA2,
  SHA3,
  T0,
  workRecord,
} from "../state/helpers.ts";

const job = {
  id: "review-fixture",
  repository: "operator/public-fixture",
  base: "main",
  baseSha: "a".repeat(40),
  prompt: "Update the visible title",
  minutes: 5,
  model: null,
  setup: [],
  pr: false,
  runner: "linux-x64" as const,
};
const runTag = "120-2";

Deno.test("operator job native task preserves the original prompt and binds every dispatch field", async () => {
  const task = await agentJobTask(job, runTag);
  assert.equal(task.body, job.prompt);
  assert.match(task.title, /protocol slot/);
  assert.equal(task.digest, (await agentJobTask(job, runTag)).digest);
  for (
    const changed of [
      { ...job, id: "another-job" },
      { ...job, repository: "operator/other-fixture" },
      { ...job, base: "release" },
      { ...job, baseSha: "b".repeat(40) },
      { ...job, prompt: job.prompt + "\n" },
    ]
  ) assert.notEqual(task.digest, (await agentJobTask(changed, runTag)).digest);
  assert.notEqual(task.digest, (await agentJobTask(job, "120-1")).digest);
  await assert.rejects(agentJobTask({ ...job, baseSha: undefined }, runTag));
  await assert.rejects(
    agentJobTask({ ...job, prompt: "x".repeat(16_385) }, runTag),
  );
});

async function fixture(run: (input: ReviewAgentJobHeadInput) => Promise<void>) {
  const root = await Deno.makeTempDir({
    dir: Deno.cwd(),
    prefix: "agent-job-native-review-",
  });
  const sourcePath = `${root}/repo`;
  try {
    await gitOk(["init", "--quiet", "-b", "main", sourcePath]);
    await Deno.writeTextFile(`${sourcePath}/title.txt`, "Before\n");
    await gitOk(["add", "title.txt"], { cwd: sourcePath });
    await gitOk(["commit", "--quiet", "-m", "base"], { cwd: sourcePath });
    const baseSha = await gitOk(["rev-parse", "HEAD"], { cwd: sourcePath });
    await Deno.writeTextFile(`${sourcePath}/title.txt`, "After\n");
    await gitOk(["commit", "--quiet", "-am", "candidate"], { cwd: sourcePath });
    const headSha = await gitOk(["rev-parse", "HEAD"], { cwd: sourcePath });
    await run({
      job: { ...job, baseSha },
      sourcePath,
      headSha,
      runTag,
      workRoot: `${root}/review-1`,
      deadlineAtMs: Date.now() + 60_000,
      round: 1,
      history: [],
      baseUrl: "http://127.0.0.1:1",
      modelToken: "fixture",
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function nativeSession(result: ReviewResultV1): ScriptedCodexSession {
  const session = new ScriptedCodexSession();
  session.plan = (scripted) => {
    scripted.emit(
      "item/completed",
      agentMessage(scripted.turnId, "review-result", JSON.stringify(result)),
    );
    scripted.emit("turn/completed", turnCompleted(scripted.turnId));
  };
  return session;
}

async function issueCandidateReviewFixture(
  published = false,
  pr: number | null = null,
) {
  const now = Date.now();
  const snapshot = await snapshotFixture();
  const statement = {
    issueNumber: 1,
    title: "Update the account view",
    body: "Show the account title.",
  };
  const task = {
    ...statement,
    digest: await reviewTaskStatementDigest(statement),
  };
  const unclaimed = workRecord("issue-candidate-native", {
    source: { kind: "issue", id: "1", revision: SHA1 },
    target: {
      base: snapshot.base,
      head: snapshot.head,
      branch: "sentinel/repair/issue-candidate-native",
      checkpoint: null,
      pr,
      candidateState: {
        preserved: {
          operationKey: `impl:${"a".repeat(64)}`,
          base: snapshot.base,
          head: snapshot.head,
          ref: `refs/heads/sentinel-candidates/${"b".repeat(64)}`,
        },
        publishedHead: published ? snapshot.head : null,
      },
    },
  });
  const charge = reservation("d".repeat(64), {
    taskId: unclaimed.id,
    purpose: "review_request",
    head: snapshot.head,
  });
  const binding = {
    repository: unclaimed.repository,
    taskId: unclaimed.id,
    issueNumber: task.issueNumber,
    taskDigest: task.digest,
    base: snapshot.base,
    head: snapshot.head,
    tree: SHA2,
    controllerRevision: SHA3,
  };
  const key = await issueCandidateKey(binding);
  const record = markCandidateReviewAttempt(
    unclaimed,
    { key, round: 1 },
    T0 + 1_000,
  );
  const intent: IssueCandidateIntentV1 = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "intent",
    binding,
    requestId: `issue-review:${key}`,
    reservationId: charge.id,
    round: 1,
    requestedAt: T0 + 2_000,
  };
  const session = nativeSession({
    verdict: "clean",
    summary: "The account title is present.",
    findings: [],
    taskAcceptance: {
      issueNumber: task.issueNumber,
      taskDigest: task.digest,
      verdict: "fulfilled",
      evidence: ["The title renders in the account view."],
    },
  });
  const rows = new Map<string, IssueCandidateReviewRowV1>([[
    `${key}/intent`,
    intent,
  ]]);
  const events: string[] = [];
  const readyWrites: IssueCandidateReadyV1[] = [];
  const controls = {
    record,
    loseRunningReadback: false,
    loseSettlementAck: false,
    mergePullBeforeStart: false,
    failReadyWrites: 0,
    expireOnReadyFailure: false,
    now,
  };
  const service = new CandidateReviewService({
    repository: record.repository,
    baseBranch: "main",
    controllerRevision: SHA3,
    ownerRunId: "candidate-review-owner",
    clock: { now: () => controls.now },
    pauseBeforeRetry: (milliseconds) => {
      controls.now += milliseconds;
      return Promise.resolve();
    },
    client: {
      readIssue: () =>
        Promise.resolve(portOk({
          number: statement.issueNumber,
          title: statement.title,
          body: statement.body,
          state: "open",
          author: "fixture-owner",
          labels: [],
          createdAt: T0,
          updatedAt: T0,
          closedAt: null,
        })),
      readCommitTree: (head) => {
        assert.equal(head, binding.head);
        return Promise.resolve(portOk(binding.tree));
      },
      readPullRequest: (number) => {
        assert.equal(number, pr);
        assert.equal(session.opened, 1);
        return Promise.resolve(portOk({
          number,
          title: "Repair account view",
          body: "Resolves #1",
          state: controls.mergePullBeforeStart ? "merged" : "open",
          head: binding.head,
          base: SHA1,
          mergeSha: controls.mergePullBeforeStart ? SHA3 : null,
          headRef: record.target.branch!,
          baseRef: "main",
          author: "fixture-owner",
          createdAt: T0,
          updatedAt: T0,
          mergedAt: controls.mergePullBeforeStart ? T0 : null,
          reviewDecision: "none",
        }));
      },
    },
    state: {
      readRepair: () =>
        Promise.resolve(portOk({
          status: "found",
          head: SHA1,
          ref: null,
          snapshot: {
            version: "v1",
            kind: "repair_state_snapshot",
            stateHead: null,
            sequence: 1,
            updatedAt: T0 + 2_000,
            incidents: [],
            evidence: [],
            work: [controls.record],
            reservations: [charge],
            reviews: [],
            replays: [],
            releaseRequests: [],
            githubCooldowns: [],
            attemptMemory: [],
            lessons: [],
          },
        })),
      readRelease: () =>
        Promise.resolve(
          portOk({ status: "absent", currentHead: null, ref: null }),
        ),
    },
    store: {
      read: (_repository, address, phase) => {
        const row = rows.get(`${address}/${phase}`) ?? null;
        if (phase === "running" && row !== null) {
          events.push("read running");
          if (controls.loseRunningReadback) {
            return Promise.resolve(portOk(null));
          }
        }
        return Promise.resolve(portOk(row));
      },
      append: async (row) => {
        if (row.phase === "ready") {
          readyWrites.push(row);
          if (controls.failReadyWrites > 0) {
            controls.failReadyWrites--;
            if (controls.expireOnReadyFailure) {
              controls.now = now + 120_000;
            }
            return portError("unavailable", "fixture declined ready write");
          }
        }
        const address = `${await issueCandidateKey(row.binding)}/${row.phase}`;
        if (rows.has(address)) return portOk("duplicate");
        rows.set(address, row);
        events.push(`save ${row.phase}`);
        return portOk("applied");
      },
    },
    snapshot: { capture: () => Promise.resolve(portOk(snapshot)) },
    reviewer: makeReviewer(session),
    restoreCandidate: ({ base, head }) => {
      assert.deepEqual({ base, head }, {
        base: binding.base,
        head: binding.head,
      });
      events.push("restore");
      return Promise.resolve(portOk(undefined));
    },
    custody: {
      registerCandidateReview: () => {
        events.push("register");
        return Promise.resolve();
      },
      armCandidateReview: () => {
        assert.equal(session.turnStarts(), 0);
        events.push("arm");
        return Promise.resolve();
      },
      settledCandidateReview: () => {
        assert.equal(session.closed, 1);
        events.push("settled");
        if (controls.loseSettlementAck) {
          return Promise.reject(new Error("fixture lost settlement ack"));
        }
        return Promise.resolve();
      },
    },
  });
  const input = {
    record,
    intent,
    task,
    latestStartAt: now + 60_000,
    settleBy: now + 120_000,
  };
  return { service, input, session, rows, events, controls, readyWrites };
}

Deno.test("issue candidate native review starts after durable readback and reuses only its exact tree", async () => {
  const fixture = await issueCandidateReviewFixture();
  const { service, input, session, rows, events, controls } = fixture;
  const reviewed = await service.run(input);
  if (!reviewed.ok) throw new Error(reviewed.error.detail);
  assert.deepEqual(events, [
    "restore",
    "register",
    "save running",
    "read running",
    "arm",
    "save ready",
    "settled",
  ]);
  assert.equal(
    reviewed.value.execution.actual.nativeReview?.enteredItemId,
    "entered-1",
  );
  assert.equal(
    reviewed.value.execution.actual.nativeReview?.exitedItemId,
    "review-result",
  );
  assert.equal(reviewed.value.execution.invocationId, input.intent.requestId);
  assert.equal(
    reviewed.value.result.taskAcceptance?.taskDigest,
    input.task.digest,
  );
  assert.deepEqual(await service.run(input), reviewed);
  assert.equal(session.turnStarts(), 1);
  const binding = { ...input.intent.binding, tree: SHA1 };
  const key = await issueCandidateKey(binding);
  const intent: IssueCandidateIntentV1 = {
    ...input.intent,
    binding,
    requestId: `issue-review:${key}`,
  };
  rows.set(`${key}/intent`, intent);
  const record = markCandidateReviewAttempt(
    input.record,
    { key, round: 1 },
    T0 + 2_000,
  );
  controls.record = record;
  const changed = await service.run({ ...input, record, intent });
  assert.ok(!changed.ok && changed.error.kind === "conflict");
  assert.equal(session.turnStarts(), 1);
});

Deno.test("issue candidate native review can requalify a held head after its branch push", async () => {
  const { service, input, session } = await issueCandidateReviewFixture(
    true,
    77,
  );
  assert.equal((await service.run(input)).ok, true);
  assert.equal(session.turnStarts(), 1);
});

Deno.test("issue candidate native review holds an exact PR that merged during preparation", async () => {
  const { service, input, session, controls, events } =
    await issueCandidateReviewFixture(true, 77);
  controls.mergePullBeforeStart = true;
  const refused = await service.run(input);
  assert.ok(!refused.ok && refused.error.kind === "conflict");
  assert.equal(session.turnStarts(), 0);
  assert.deepEqual(events, ["restore", "register"]);
});

Deno.test("issue candidate native review retains the exact verdict if its broker acknowledgment is lost", async () => {
  const { service, input, session, controls } =
    await issueCandidateReviewFixture();
  controls.loseSettlementAck = true;
  const reviewed = await service.run(input);
  assert.equal(reviewed.ok, true);
  assert.deepEqual(await service.run(input), reviewed);
  assert.equal(session.turnStarts(), 1);
});

Deno.test("issue candidate native review retries the same result when the first ready write is declined", async () => {
  const { service, input, session, controls, readyWrites } =
    await issueCandidateReviewFixture();
  controls.failReadyWrites = 1;
  const reviewed = await service.run(input);
  if (!reviewed.ok) throw new Error(reviewed.error.detail);
  assert.deepEqual(readyWrites, [reviewed.value, reviewed.value]);
  assert.equal(reviewed.value.reservationId, input.intent.reservationId);
  assert.equal(session.turnStarts(), 1);
});

Deno.test("issue candidate native review recovers only retained result bytes after an exhausted write deadline", async () => {
  const { service, input, session, controls, rows, readyWrites } =
    await issueCandidateReviewFixture();
  controls.failReadyWrites = 1;
  controls.expireOnReadyFailure = true;
  const unavailable = await service.run(input);
  assert.ok(!unavailable.ok);
  const running = [...rows.values()].find((row) => row.phase === "running");
  assert.ok(running !== undefined);
  const recovered = await service.recover({
    running,
    deadline: input.settleBy + 60_000,
  });
  assert.ok(recovered.ok && recovered.value !== null);
  assert.deepEqual(readyWrites, [recovered.value, recovered.value]);
  assert.deepEqual(await service.run(input), recovered);
  assert.equal(session.turnStarts(), 1);
});

Deno.test("issue candidate native review does not arm or restart without running readback", async () => {
  const { service, input, session, events, controls } =
    await issueCandidateReviewFixture();
  controls.loseRunningReadback = true;
  const denied = await service.run(input);
  assert.ok(!denied.ok);
  assert.deepEqual(events, [
    "restore",
    "register",
    "save running",
    "read running",
  ]);
  controls.loseRunningReadback = false;
  const resumed = await service.run(input);
  assert.ok(!resumed.ok);
  assert.equal(session.turnStarts(), 0);
});

async function expectedBinding(input: ReviewAgentJobHeadInput) {
  return {
    baseSha: input.job.baseSha!,
    headSha: input.headSha,
    taskDigest: (await agentJobTask(input.job, input.runTag)).digest,
  };
}

function assertIssueDecision(
  result: ReviewResultV1,
  expected: ReviewTerminalDispositionV1,
) {
  const reviewer = "sentinel-fixture";
  const record = workRecord("native-review-parity", {
    target: {
      base: SHA2,
      branch: "sentinel/parity",
      head: SHA1,
      pr: 12,
      checkpoint: null,
    },
    nextStep: "delivery",
  });
  const acceptance = result.taskAcceptance;
  const completed = result.verdict !== "unavailable";
  const findings = result.findings.map(({ priority, path, body }, index) => ({
    id: `finding-${index}`,
    severity: prioritySeverity(priority),
    path,
    message: body,
    fingerprint: "a".repeat(64),
    resolved: false,
    resolutionEvidence: null,
  }));
  const receipt = reviewReceipt("native-parity", {
    expectedReviewer: reviewer,
    observedReviewer: completed ? reviewer : null,
    outcome: completed ? "completed" : "unavailable",
    resultId: completed ? "native-result" : null,
    completedAt: completed ? T0 + 1_500 : null,
    findings,
    unresolvedSeverities: [
      ...new Set(findings.map(({ severity }) => severity)),
    ],
    taskAcceptance: acceptance,
  });
  const task = {
    issueNumber: 1,
    title: job.prompt,
    body: "",
    digest: acceptance?.taskDigest ?? "f".repeat(64),
  };
  assert.deepEqual(
    classifyReviewTerminalDisposition(receipt, record, reviewer, task),
    expected,
  );
}

async function reviewResult(
  input: ReviewAgentJobHeadInput,
  verdict:
    | "fulfilled"
    | "not_fulfilled"
    | "already_satisfied_at_base"
    | "uncertain",
  priority?: 0 | 1,
): Promise<ReviewResultV1> {
  const task = await agentJobTask(input.job, input.runTag);
  return {
    verdict: priority === undefined ? "clean" : "findings",
    summary: "Observed the exact committed title",
    findings: priority === undefined ? [] : [{
      priority,
      path: "title.txt",
      lineStart: 1,
      lineEnd: 1,
      title: "Fix incorrect candidate title",
      body: "Keep the title consistent with the request.",
    }],
    taskAcceptance: {
      issueNumber: task.issueNumber,
      taskDigest: task.digest,
      verdict,
      evidence: ["Read the committed title"],
    },
  };
}

Deno.test("operator job retains native settled current-head evidence and permits P1", async () => {
  await fixture(async (input) => {
    const session = nativeSession(await reviewResult(input, "fulfilled", 1));
    const receipt = await reviewAgentJobHead(input, () => session);
    const binding = await expectedBinding(input);
    assert.deepEqual(session.sent, [
      "initialize",
      "thread/start",
      "review/start",
    ]);
    assert.equal(session.closed, 1);
    assert.equal(receipt.disposition, "accepted");
    assert.equal(receipt.result?.findings[0].priority, 1);
    assert.equal(receipt.execution?.resultId, "review-result");
    assert.equal(receipt.execution?.invocationId, receipt.requestId);
    assert.equal(
      receipt.execution?.actual.nativeReview?.reviewThreadId,
      "thread-1",
    );
    assert.equal(
      await agentJobReviewRoundVerdict(receipt, binding),
      "accepted",
    );
    assert.equal(
      await agentJobReviewRoundVerdict(
        receipt,
        { ...binding, ownerRunId: "agent-job:another-run:review-fixture" },
      ),
      null,
    );
    assertIssueDecision(receipt.result!, { kind: "qualified_new_repair" });
    assert.equal(
      await agentJobReviewRoundVerdict({
        ...receipt,
        resultSha256: "0".repeat(64),
      }, binding),
      null,
    );
    assert.equal(
      await agentJobReviewRoundVerdict(
        { ...receipt, execution: null },
        binding,
      ),
      null,
    );
    assert.equal(
      await agentJobReviewRoundVerdict(receipt, {
        ...binding,
        headSha: job.baseSha,
      }),
      null,
    );
  });
});

Deno.test("operator job feeds P0 and exact task rejection back through bounded issue-mode feedback", async () => {
  await fixture(async (input) => {
    const result = await reviewResult(input, "fulfilled", 0);
    const finding = result.findings[0]!;
    finding.title = PRIVATE_GATE_CORRECTION_TAG.trimEnd();
    const expectedFeedback =
      `- [P0] title.txt: ${finding.title}\n\n${finding.body}\n\ntitle.txt:1-1`;
    const p0 = nativeSession(result);
    const first = await reviewAgentJobHead(input, () => p0);
    assert.equal(first.disposition, "correct", first.detail);
    assertIssueDecision(first.result!, {
      kind: "refused",
      reason: "blocking findings",
    });
    assert.equal(
      first.feedback,
      "Unresolved findings of the review that rejected this candidate " +
        "(fix these in the current checkout):\n" + expectedFeedback,
    );
    await Deno.writeTextFile(`${input.sourcePath}/title.txt`, "Other title\n");
    await gitOk(["commit", "--quiet", "-am", "correction"], {
      cwd: input.sourcePath,
    });
    const next = {
      ...input,
      headSha: await gitOk(["rev-parse", "HEAD"], { cwd: input.sourcePath }),
      workRoot: input.workRoot + "-next",
      round: 2,
      history: [first],
    };
    const notFulfilled = nativeSession(
      await reviewResult(next, "not_fulfilled"),
    );
    const second = await reviewAgentJobHead(next, () => notFulfilled);
    assert.equal(second.disposition, "correct");
    assertIssueDecision(second.result!, {
      kind: "refused",
      reason: TASK_ACCEPTANCE_NOT_FULFILLED_DETAIL,
    });
    assert.match(
      second.feedback,
      /Task acceptance not fulfilled.*original operator job/,
    );
    assert.ok(second.feedback.includes(expectedFeedback), second.feedback);
    const binding = await expectedBinding(next);
    assert.equal(await agentJobReviewRoundVerdict(second, binding), "correct");
    assert.equal(
      await agentJobReviewRoundVerdict(
        { ...second, disposition: "accepted" },
        binding,
      ),
      null,
    );
  });
});

Deno.test("operator correction feedback prioritizes a P0 after the lower findings fill the prompt", async () => {
  await fixture(async (input) => {
    const result = await reviewResult(input, "fulfilled", 0);
    const blocking = result.findings[0];
    const lower = Array.from(
      { length: MAX_CORRECTION_FINDINGS },
      (_, index) => ({
        ...blocking,
        priority: index % 2 === 0 ? 1 as const : 2 as const,
        title: `Lower priority finding ${index + 1}`,
      }),
    );
    result.findings = [...lower, blocking];
    const receipt = await reviewAgentJobHead(
      input,
      () => nativeSession(result),
    );
    assert.equal(receipt.disposition, "correct");
    assert.deepEqual(receipt.result?.findings, result.findings);
    const feedbackLines = receipt.feedback.match(/^- \[P[0-3]\].*$/gm) ?? [];
    assert.equal(feedbackLines.length, MAX_CORRECTION_FINDINGS);
    assert.match(
      feedbackLines[0],
      /^- \[P0\] title\.txt: Fix incorrect candidate title$/,
    );
    assert.match(feedbackLines[1], /Lower priority finding 1$/);
  });
});

Deno.test("operator base assessment and unsettled or inconsistent native reviews fail safely", async () => {
  await fixture(async (input) => {
    const base = { ...input, headSha: input.job.baseSha! };
    const satisfied = nativeSession(
      await reviewResult(base, "already_satisfied_at_base"),
    );
    const assessment = await reviewAgentJobHead(base, () => satisfied);
    assert.equal(assessment.disposition, "already_satisfied");
    assertIssueDecision(assessment.result!, {
      kind: "qualified_already_satisfied",
    });
    assert.equal(
      await agentJobReviewRoundVerdict(assessment, await expectedBinding(base)),
      "already_satisfied",
    );

    const baseFulfilled = nativeSession(await reviewResult(base, "fulfilled"));
    const received = await reviewAgentJobHead({
      ...base,
      workRoot: input.workRoot + "-base-fulfilled",
    }, () => baseFulfilled);
    assert.equal(received.disposition, "blocked");
    assert.equal(
      await agentJobReviewRoundVerdict(received, await expectedBinding(base)),
      "blocked",
    );

    const unsettled = nativeSession(await reviewResult(input, "fulfilled"));
    unsettled.settled = false;
    const closed = await reviewAgentJobHead({
      ...input,
      workRoot: input.workRoot + "-unsettled",
    }, () => unsettled);
    assert.equal(closed.disposition, "blocked");
    assert.equal(closed.execution, null);

    const wrong = await reviewResult(input, "fulfilled", 0);
    const unbound = nativeSession({ ...wrong, taskAcceptance: null });
    const rejected = await reviewAgentJobHead({
      ...input,
      workRoot: input.workRoot + "-invalid-task",
    }, () => unbound);
    assert.equal(rejected.disposition, "blocked");
    assert.equal(rejected.feedback, "");

    const unavailable: ReviewResultV1 = {
      verdict: "unavailable",
      summary: "Evidence was insufficient",
      findings: [],
      taskAcceptance: null,
    };
    const incomplete = await reviewAgentJobHead({
      ...input,
      workRoot: input.workRoot + "-unavailable",
    }, () => nativeSession(unavailable));
    assert.equal(incomplete.disposition, "blocked");
    assertIssueDecision(unavailable, {
      kind: "refused",
      reason: "incomplete receipt",
    });
  });
});

Deno.test("operator native review ends a hanging handshake within the job deadline", async () => {
  await fixture(async (input) => {
    const session = new ScriptedCodexSession();
    session.send = (method) => {
      session.sent.push(method);
      return new Promise(() => {});
    };
    const deadlineAtMs = Date.now() + 3_000;
    const receipt = await reviewAgentJobHead(
      { ...input, deadlineAtMs },
      () => session,
    );
    assert.deepEqual(session.sent, ["initialize"]);
    assert.equal(session.closed, 1);
    assert.equal(receipt.disposition, "blocked");
    assert.equal(receipt.execution, null);
    assert.ok(Date.now() < deadlineAtMs + 1_000);
  });
});
