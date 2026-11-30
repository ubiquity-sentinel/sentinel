import assert from "node:assert/strict";
import {
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidatePhaseV1,
  type IssueCandidateReviewRowV1,
} from "../../src/contracts/issue-candidate-review.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { CandidateReviewService } from "../../src/github/candidate-review-service.ts";
import { CLOSE_BOUND_MS } from "../../src/github/codex-reviewer.ts";
import { markCandidateReviewAttempt } from "../../src/repair/issue-candidate-markers.ts";
import {
  REPO,
  reservation,
  SHA1,
  SHA2,
  SHA3,
  T0,
  workRecord,
} from "../state/helpers.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  snapshotFixture,
  turnCompleted,
} from "./codex-reviewer-helpers.ts";

function checkout() {
  let occupied = false;
  return () => {
    if (occupied) return null;
    occupied = true;
    return () => {
      occupied = false;
    };
  };
}

async function fixture(
  name: string,
  acquire = checkout(),
  captureGate?: Promise<void>,
  rejectReady = false,
) {
  const snapshot = await snapshotFixture();
  const repository = { ...REPO, name };
  const statement = {
    issueNumber: 1,
    title: "Render the account title",
    body: "Show the account title.",
  };
  const task = {
    ...statement,
    digest: await reviewTaskStatementDigest(statement),
  };
  const candidate = workRecord("candidate-" + name, {
    repository,
    source: { kind: "issue", id: "1", revision: SHA1 },
    target: {
      base: snapshot.base,
      head: snapshot.head,
      branch: "sentinel/repair/candidate-" + name,
      checkpoint: null,
      pr: null,
      candidateState: {
        preserved: {
          operationKey: `impl:${"a".repeat(64)}`,
          base: snapshot.base,
          head: snapshot.head,
          ref: `refs/heads/sentinel-candidates/${"b".repeat(64)}`,
        },
        publishedHead: null,
      },
    },
  });
  const binding = {
    repository,
    taskId: candidate.id,
    issueNumber: task.issueNumber,
    taskDigest: task.digest,
    base: snapshot.base,
    head: snapshot.head,
    tree: SHA2,
    controllerRevision: SHA3,
  };
  const key = await issueCandidateKey(binding);
  const record = markCandidateReviewAttempt(candidate, { key, round: 1 }, T0);
  const charge = reservation("d".repeat(64), {
    repository,
    taskId: record.id,
    purpose: "review_request",
    head: snapshot.head,
  });
  const intent: IssueCandidateIntentV1 = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "intent",
    binding,
    reservationId: charge.id,
    requestId: `issue-review:${key}`,
    round: 1,
    requestedAt: T0,
  };
  const rows = new Map<IssueCandidatePhaseV1, IssueCandidateReviewRowV1>([[
    "intent",
    intent,
  ]]);
  const session = new ScriptedCodexSession();
  const enteredCapture = Promise.withResolvers<void>();
  let captures = 0;
  let finished = false;
  const finishNative = () => {
    if (finished || session.turnStarts() === 0) return;
    finished = true;
    const result = {
      verdict: "clean",
      summary: "The account title is present.",
      findings: [],
      taskAcceptance: {
        issueNumber: task.issueNumber,
        taskDigest: task.digest,
        verdict: "fulfilled",
        evidence: ["The requested account title now renders."],
      },
    };
    session.emit(
      "item/completed",
      agentMessage(
        session.turnId,
        "fixture-native-exit",
        JSON.stringify(result),
      ),
    );
    session.emit("turn/completed", turnCompleted(session.turnId));
  };
  const service = new CandidateReviewService({
    repository,
    baseBranch: "main",
    controllerRevision: SHA3,
    ownerRunId: "fixture-review-owner",
    clock: { now: Date.now },
    acquireReviewCheckout: acquire,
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
      readCommitTree: () => Promise.resolve(portOk(binding.tree)),
      readPullRequest: () => Promise.resolve(portOk(null)),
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
            updatedAt: T0,
            incidents: [],
            evidence: [],
            work: [record],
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
      read: (_repository, _key, phase) =>
        Promise.resolve(portOk(rows.get(phase) ?? null)),
      append: (row) => {
        if (rejectReady && row.phase === "ready") {
          return Promise.resolve(
            portError("invalid", "fixture declined ready save"),
          );
        }
        rows.set(row.phase, row);
        return Promise.resolve(portOk("applied"));
      },
    },
    snapshot: {
      capture: async () => {
        captures++;
        enteredCapture.resolve();
        await captureGate;
        return portOk(snapshot);
      },
    },
    reviewer: makeReviewer(session, { sessionCwd: `/fixture-review/${name}` }),
    restoreCandidate: () => Promise.resolve(portOk(undefined)),
  });
  const now = Date.now();
  return {
    service,
    session,
    rows,
    captureCount: () => captures,
    captureEntered: enteredCapture.promise,
    finishNative,
    input: {
      record,
      intent,
      task,
      latestStartAt: now + 60_000,
      settleBy: now + 120_000,
    },
  };
}

async function submit(cell: Awaited<ReturnType<typeof fixture>>) {
  const acquired = cell.service.acquireCheckout();
  if (!acquired.ok) return acquired;
  using checkout = acquired.value;
  return await checkout.submit(cell.input);
}

Deno.test("candidate submits two simultaneous native reviews on distinct checkouts and defers a shared checkout", async () => {
  const lease = checkout();
  const left = await fixture("left", lease);
  const right = await fixture("right");
  const shared = await fixture("contender", lease);
  const completions: string[] = [];
  const unsubscribe = left.service.onCompletion((id) => completions.push(id));
  try {
    const acquired = left.service.acquireCheckout();
    assert.ok(acquired.ok);
    const submitted = acquired.value.submit(left.input);
    acquired.value[Symbol.dispose]();
    assert.deepEqual(await submitted, portOk("submitted"));
    assert.equal((await acquired.value.submit(left.input)).ok, false);
    assert.deepEqual(await submit(right), portOk("submitted"));
    assert.equal(left.session.turnStarts(), 1);
    assert.equal(right.session.turnStarts(), 1);
    assert.ok(left.rows.has("running") && right.rows.has("running"));
    assert.ok(!left.rows.has("ready") && !right.rows.has("ready"));
    assert.ok(left.service.owns(left.input.intent.requestId));
    assert.equal((await submit(shared)).ok, false);
    assert.equal(left.captureCount(), 1);
    assert.equal(shared.captureCount(), 0);
    assert.equal(shared.session.opened, 0);
    const completeLeft = left.service.nextCompletion();
    assert.ok(completeLeft);
    left.finishNative();
    await completeLeft;
    assert.deepEqual(completions, [left.input.intent.requestId]);
    assert.equal(left.service.nextCompletion(), null);
    assert.ok(!left.service.owns(left.input.intent.requestId));
    assert.ok(right.service.owns(right.input.intent.requestId));
    assert.deepEqual(await submit(left), portOk("pending"));
    assert.equal(left.session.turnStarts(), 1);
    assert.deepEqual(await submit(shared), portOk("submitted"));
    for (const cell of [left, right, shared]) {
      cell.finishNative();
      const report = await cell.service.drain({
        deadline: Date.now() + CLOSE_BOUND_MS,
        interrupt: false,
      });
      assert.equal(report.ok, true);
      assert.equal(report.operations[0]?.outcome, "recoverable");
      assert.equal(
        report.operations[0]?.operationKey,
        cell.input.intent.requestId,
      );
      assert.equal(cell.session.closed, 1);
      const ready = cell.rows.get("ready");
      assert.ok(ready?.phase === "ready");
      assert.equal(
        ready.execution.actual.nativeReview?.enteredItemId,
        "entered-1",
      );
      assert.equal(
        ready.execution.actual.nativeReview?.exitedItemId,
        "fixture-native-exit",
      );
    }
  } finally {
    unsubscribe();
    for (const cell of [left, right, shared]) {
      cell.finishNative();
      await cell.service.drain({
        deadline: Date.now() + CLOSE_BOUND_MS,
        interrupt: true,
      });
    }
  }
});

Deno.test("candidate drain closes admission while snapshot work is still owned", async () => {
  const release = Promise.withResolvers<void>();
  const cell = await fixture("preparing", checkout(), release.promise);
  const submitted = submit(cell);
  await cell.captureEntered;
  const drained = cell.service.drain({
    deadline: Date.now() + CLOSE_BOUND_MS,
    interrupt: true,
  });
  release.resolve();
  assert.equal((await submitted).ok, false);
  const report = await drained;
  assert.equal(report.ok, true);
  assert.equal(report.interrupted, false);
  assert.equal(cell.session.opened, 0);
  assert.equal(cell.service.nextCompletion(), null);
});

Deno.test("candidate drain interrupts one owned turn and awaits its settled close", async () => {
  const cell = await fixture("interrupted");
  assert.deepEqual(await submit(cell), portOk("submitted"));
  const report = await cell.service.drain({
    deadline: Date.now() + CLOSE_BOUND_MS,
    interrupt: true,
  });
  assert.equal(report.ok, true);
  assert.equal(report.interrupted, true);
  assert.equal(report.operations[0]?.phase, "running");
  assert.equal(report.operations[0]?.processSettled, true);
  assert.equal(cell.session.closed, 1);
  assert.equal(cell.service.nextCompletion(), null);
  assert.equal((await submit(cell)).ok, false);
});

Deno.test("candidate drain reports a completed verdict whose ready save failed", async () => {
  const cell = await fixture("failed-ready-save", checkout(), undefined, true);
  assert.deepEqual(await submit(cell), portOk("submitted"));
  cell.finishNative();
  const report = await cell.service.drain({
    deadline: Date.now() + CLOSE_BOUND_MS,
    interrupt: false,
  });
  assert.equal(cell.session.closed, 1);
  assert.equal(cell.rows.has("ready"), false);
  assert.equal(report.operations[0]?.processSettled, true);
  assert.equal(report.operations[0]?.durable, false);
  assert.equal(report.operations[0]?.outcome, "faulted");
  assert.equal(report.ok, false);
});

Deno.test("candidate checkout stays owned when native process settlement is unproved", async () => {
  const lease = checkout();
  const cell = await fixture("unsettled", lease);
  const contender = await fixture("contender", lease);
  cell.session.settled = false;
  assert.deepEqual(await submit(cell), portOk("submitted"));
  const completion = cell.service.nextCompletion();
  assert.ok(completion);
  cell.finishNative();
  await completion;
  const report = await cell.service.drain({
    deadline: Date.now() + CLOSE_BOUND_MS,
    interrupt: true,
  });
  assert.equal(report.ok, false);
  assert.equal(report.operations[0]?.processSettled, false);
  assert.equal(cell.session.closed, 1);
  assert.ok(cell.service.owns(cell.input.intent.requestId));
  assert.equal(contender.service.acquireCheckout().ok, false);
  assert.equal(contender.session.turnStarts(), 0);
});
