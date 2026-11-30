import assert from "node:assert/strict";
import { applyHostedRetirements } from "../../ops/hosted-autonomy-closures.ts";
import { applyRetiredPullClosures } from "../../ops/hosted-autonomy-retired-pulls.ts";
import { deriveReservationId } from "../../src/budget/budget-rolling.ts";
import {
  portError,
  portOk,
  type ReviewObservationRequestV1,
  type ReviewSubmissionV1,
} from "../../src/contracts/ports.ts";
import { BaseTaskReviewService } from "../../src/github/base-review-service.ts";
import type { BaseReviewCommentV1 } from "../../src/github/base-review-comments.ts";
import { GitHubCodexReviewTransport } from "../../src/github/codex-review-transport.ts";
import type { HttpTransportV1 } from "../../src/github/http.ts";
import { shareCandidateReviewCheckout } from "../../src/host/issue-review-checkout.ts";
import { holdNoChange } from "../../src/repair/base-satisfaction-marker.ts";
import {
  OPERATION_MARGIN_MS,
  REVIEW_BOUND_MS,
  REVIEW_POLL_MS,
} from "../../src/repair/loop-bounds.ts";
import { implementationIntent } from "../../src/repair/loop-implementation.ts";
import {
  REPO,
  reservation,
  SHA1,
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
} from "../github/codex-reviewer-helpers.ts";
import {
  API,
  DurableReviewStore,
  jsonResponse,
} from "../github/codex-review-transport-helpers.ts";
import { makePort, pullWire, REVIEWER } from "../github/helpers.ts";
import {
  BRANCH,
  check,
  ciFirstRig,
  reviewCharges,
  taskRecord,
} from "./ci-first-rig.ts";
import {
  issueRecord,
  makeMemoryRig,
  RelationsFakeGithub,
  seededSnapshot,
} from "./loop-rig.ts";

function checkoutFixture(now: () => number) {
  const session = new ScriptedCodexSession();
  const checkout = shareCandidateReviewCheckout({
    async capture({ base, head }) {
      return portOk(
        await snapshotFixture({
          base,
          head,
          mergeBase: base,
          ...(head === base ? { files: [] } : {}),
        }),
      );
    },
  }, {
    prepare(request) {
      const { task, snapshot } = request;
      assert.ok(task);
      session.plan = (scripted) => {
        scripted.emit(
          "item/completed",
          agentMessage(
            scripted.turnId,
            "checkout-accounting-result",
            JSON.stringify({
              verdict: "clean",
              summary: "The exact task was reviewed.",
              findings: [],
              taskAcceptance: {
                issueNumber: task.issueNumber,
                taskDigest: task.digest,
                verdict: snapshot.head === snapshot.base
                  ? "already_satisfied_at_base"
                  : "fulfilled",
                evidence: ["Reviewed the committed source."],
              },
            }),
          ),
        );
        scripted.emit("turn/completed", turnCompleted(scripted.turnId));
      };
      return makeReviewer(session, { now }).prepare(request);
    },
  });
  return { checkout, session };
}

function ordinaryTransport(
  rig: Awaited<ReturnType<typeof ciFirstRig>>["rig"],
  store: DurableReviewStore,
  beforeReviews?: () => void,
) {
  const { checkout, session } = checkoutFixture(() => rig.clock.now());
  const http: HttpTransportV1 = (request) => {
    const path = new URL(request.url).pathname;
    if (path === `/repos/${REPO.owner}/${REPO.name}/pulls/7`) {
      return Promise.resolve(jsonResponse(
        200,
        pullWire({
          number: 7,
          head: { ref: BRANCH, sha: SHA3 },
          base: { ref: "development", sha: SHA1 },
        }),
      ));
    }
    if (path.endsWith("/pulls/7/comments")) {
      return Promise.resolve(jsonResponse(200, []));
    }
    if (request.method === "GET" && path.endsWith("/pulls/7/reviews")) {
      beforeReviews?.();
    }
    return store.handle(request);
  };
  const options = { repository: REPO, clock: rig.clock, apiBaseUrl: API, http };
  const { client } = makePort(options);
  const transport = new GitHubCodexReviewTransport({
    ...checkout,
    client,
    repository: REPO,
    publisher: REVIEWER,
    clock: rig.clock,
    ownerRunId: "fixture-checkout-accounting",
  });
  const { port } = makePort({ ...options, review: transport });
  let requests = 0;
  rig.github.requestReview = (request) => {
    requests++;
    return port.requestReview(request as ReviewSubmissionV1);
  };
  rig.github.observeReview = (request) =>
    port.observeReview(request as ReviewObservationRequestV1);
  return { checkout, session, transport, requests: () => requests };
}

for (const preLease of [false, true]) {
  Deno.test(`review checkout accounting: a busy retry retains the reservation for an earlier native start ${preLease ? "with" : "without"} a pre-admission lease`, async () => {
    const { rig, record } = await ciFirstRig("review-checkout-reused-start", {
      checks: {},
    });
    const store = new DurableReviewStore();
    const first = ordinaryTransport(rig, store);
    const drain = (transport: GitHubCodexReviewTransport) =>
      transport.drain({
        deadline: rig.clock.now() + 25 * 60_000,
        interrupt: false,
      });
    try {
      const write = rig.store.writeRepair.bind(rig.store);
      rig.store.writeRepair = (next, head) => {
        if (reviewCharges(next)[0]?.outcome === "submitted") {
          return Promise.resolve(portError("unavailable", "lost charge write"));
        }
        return write(next, head);
      };
      const firstOutcome = await rig.run();
      rig.store.writeRepair = write;
      await drain(first.transport);
      assert.equal(firstOutcome.status, "state_error");
      assert.equal(first.session.turnStarts(), 1);
      assert.equal(first.session.closed, 1);
      assert.equal(store.creates, 1);
      assert.equal(store.submits, 1, "the earlier native verdict was durable");

      const saved = await rig.store.readRepair();
      assert.ok(saved.ok && saved.value.status === "found");
      const { snapshot, head } = saved.value;
      const [charge] = reviewCharges(snapshot);
      assert.equal(charge?.outcome, "reserved");
      assert.equal(taskRecord(snapshot).intent?.requestId, charge.id);

      const now = rig.clock.now();
      const retired = applyHostedRetirements(
        snapshot,
        head,
        [{ id: record.id, issueNumber: 1 }],
        now,
      );
      const retiredWrite = await write(retired, head);
      assert.ok(retiredWrite.ok && retiredWrite.value.status === "applied");
      const reopened = applyRetiredPullClosures(
        retired,
        retiredWrite.value.head,
        new Map([[record.id, "reopened"]]),
        now,
      );
      const reopenedWrite = await write(reopened, retiredWrite.value.head);
      assert.ok(reopenedWrite.ok && reopenedWrite.value.status === "applied");
      assert.equal(taskRecord(reopened).intent, null);
      assert.equal(taskRecord(reopened).counters.reviewRounds, 0);

      const busy = ordinaryTransport(rig, store);
      if (preLease) {
        Object.assign(rig.github, {
          tryAcquireOrdinaryReviewCheckout: busy.checkout.acquireOrdinary,
        });
      }
      const lease = busy.checkout.acquireCandidate();
      assert.ok(lease);
      try {
        const outcome = await rig.run();
        assert.notEqual(outcome.status, "state_error", JSON.stringify(outcome));
        if (preLease) {
          const untouched = await rig.snapshot();
          assert.deepEqual(reviewCharges(untouched), [charge]);
          assert.equal(taskRecord(untouched).intent, null);
          assert.equal(busy.requests(), 0);
          lease();
          const afterRelease = await rig.run();
          assert.notEqual(
            afterRelease.status,
            "state_error",
            JSON.stringify(afterRelease),
          );
          rig.clock.advance(REVIEW_POLL_MS);
          await rig.run();
        }
        assert.equal(
          busy.requests(),
          1,
          "the transport reconciles the earlier operation once",
        );
        assert.equal(busy.session.turnStarts(), 0);
        assert.equal(store.creates, 1);
        assert.equal(store.submits, 1);
        const recovered = await rig.snapshot();
        const charges = reviewCharges(recovered);
        assert.deepEqual(charges.map(({ id }) => id), [charge.id]);
        assert.equal(charges[0].outcome, preLease ? "submitted" : "ambiguous");
        assert.equal(recovered.reviews.length, 1);
        assert.equal(recovered.reviews[0].outcome, "completed");
        assert.equal(recovered.reviews[0].pullRequest.head, SHA3);
      } finally {
        lease();
        await drain(busy.transport);
      }
    } finally {
      await drain(first.transport);
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("review checkout accounting: a reused reservation stays charged past the submission cutoff", async () => {
  const { rig, record } = await ciFirstRig("review-checkout-reused-cutoff", {
    checks: {},
  });
  try {
    const identity = {
      repository: record.repository,
      taskId: record.id,
      head: SHA3,
      attempt: 1,
      purpose: "review_request" as const,
    };
    const charge = reservation(await deriveReservationId(identity), {
      ...identity,
      createdAt: rig.clock.now(),
    });
    const saved = await rig.store.readRepair();
    assert.ok(saved.ok && saved.value.status === "found");
    const { snapshot, head } = saved.value;
    const written = await rig.store.writeRepair({
      ...snapshot,
      stateHead: head,
      sequence: snapshot.sequence + 1,
      updatedAt: rig.clock.now(),
      reservations: [...snapshot.reservations, charge],
    }, head);
    assert.ok(written.ok && written.value.status === "applied");

    const runMs = 60 * 60_000;
    const write = rig.store.writeRepair.bind(rig.store);
    let advanced = false;
    let settlementIntent: string | null | undefined;
    rig.store.writeRepair = async (next, head) => {
      const result = await write(next, head);
      if (!result.ok || result.value.status !== "applied") return result;
      const intent = taskRecord(next).intent;
      if (!advanced && intent?.requestId === charge.id) {
        advanced = true;
        rig.clock.advance(runMs - OPERATION_MARGIN_MS - REVIEW_BOUND_MS + 1);
      }
      if (
        settlementIntent === undefined &&
        reviewCharges(next).some((row) =>
          row.id === charge.id && row.outcome === "ambiguous"
        )
      ) {
        settlementIntent = intent?.requestId ?? null;
      }
      return result;
    };

    const result = await rig.run(runMs);
    assert.notEqual(result.status, "state_error", JSON.stringify(result));
    assert.equal(advanced, true);
    assert.ok(!rig.github.calls.includes("requestReview"));
    const after = await rig.snapshot();
    const [retained] = reviewCharges(after);
    assert.equal(reviewCharges(after).length, 1);
    assert.equal(retained.id, charge.id);
    assert.equal(retained.outcome, "ambiguous");
    assert.equal(retained.proofRef, null);
    assert.equal(settlementIntent, charge.id);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("review checkout accounting: cold repair completes a written refund and reaches a peer", async () => {
  const { rig, record } = await ciFirstRig("review-checkout-cold-refund", {
    checks: {},
  });
  try {
    const write = rig.store.writeRepair.bind(rig.store);
    let advanced = false;
    let cleanupRefused = false;
    rig.store.writeRepair = async (next, head) => {
      const [review] = reviewCharges(next);
      if (
        review?.outcome === "confirmed_not_submitted" &&
        taskRecord(next).intent === null
      ) {
        cleanupRefused = true;
        return portError("unavailable", "interrupted refund cleanup");
      }
      const written = await write(next, head);
      if (!advanced && review?.outcome === "reserved") {
        advanced = true;
        rig.clock.advance(61 * 60_000);
      }
      return written;
    };
    const interrupted = await rig.run();
    rig.store.writeRepair = write;
    assert.equal(
      interrupted.status,
      "state_error",
      JSON.stringify(interrupted),
    );
    assert.equal(cleanupRefused, true);
    assert.ok(!rig.github.calls.includes("requestReview"));

    const saved = await rig.store.readRepair();
    assert.ok(saved.ok && saved.value.status === "found");
    const { snapshot, head } = saved.value;
    const [refund] = reviewCharges(snapshot);
    assert.equal(refund?.outcome, "confirmed_not_submitted");
    assert.equal(taskRecord(snapshot).intent?.requestId, refund.id);
    assert.equal(taskRecord(snapshot).counters.reviewRounds, 0);

    const now = rig.clock.now();
    const peer = workRecord("issue-62", {
      repository: record.repository,
      source: { kind: "issue", id: "62", revision: record.target.base },
      related: { incidentId: null, issueNumber: 62 },
      target: {
        base: record.target.base,
        branch: null,
        checkpoint: null,
        head: null,
        pr: null,
      },
      createdAt: now,
      updatedAt: now,
    });
    const written = await write({
      ...snapshot,
      stateHead: head,
      sequence: snapshot.sequence + 1,
      updatedAt: now,
      work: [...snapshot.work, peer],
    }, head);
    assert.ok(written.ok && written.value.status === "applied");

    const coldOutcome = await rig.run();
    assert.notEqual(
      coldOutcome.status,
      "state_error",
      JSON.stringify(coldOutcome),
    );
    const recovered = await rig.snapshot();
    assert.deepEqual(reviewCharges(recovered), [refund]);
    assert.equal(taskRecord(recovered).intent, null);
    assert.equal(taskRecord(recovered).counters.reviewRounds, 1);
    assert.ok(taskRecord(recovered, peer.id).target.branch, "peer progressed");
    assert.ok(
      rig.github.reviewRequestIdentities.every((request) =>
        request.prNumber !== record.target.pr
      ),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

for (const contention of ["capture", "after capture"] as const) {
  Deno.test(`review checkout accounting: ordinary PR contention at ${contention}`, async () => {
    const { rig } = await ciFirstRig("review-checkout-accounting", {
      checks: {},
    });
    const store = new DurableReviewStore();
    let raced = false;
    const { checkout, session, transport } = ordinaryTransport(
      rig,
      store,
      () => {
        if (contention === "after capture" && !raced) {
          raced = true;
          lease = checkout.acquireCandidate();
        }
      },
    );
    let lease: (() => void) | null = contention === "capture"
      ? checkout.acquireCandidate()
      : null;
    if (contention === "capture") assert.ok(lease);
    try {
      await rig.run();
      const snapshot = await rig.snapshot();
      const charges = reviewCharges(snapshot);
      assert.equal(charges.length, 1);
      if (contention === "after capture") {
        assert.equal(raced, true);
        assert.equal(
          lease,
          null,
          "the contender cannot invalidate a captured checkout before PR preparation",
        );
      } else {
        assert.equal(session.turnStarts(), 0);
        assert.equal(store.creates, 0);
        assert.equal(charges[0].outcome, "confirmed_not_submitted");
        assert.ok(charges[0].proofRef);
        assert.equal(taskRecord(snapshot).intent, null);
        lease?.();
        lease = null;
        rig.clock.advance(5 * 60_000);
        await rig.run();
        assert.deepEqual(
          reviewCharges(await rig.snapshot()).map((row) => row.outcome).sort(),
          [
            "confirmed_not_submitted",
            "submitted",
          ],
        );
      }
      assert.equal(session.turnStarts(), 1);
      assert.equal(store.creates, 1);
    } finally {
      lease?.();
      await transport.drain({
        deadline: rig.clock.now() + 25 * 60_000,
        interrupt: true,
      });
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("review checkout accounting: an occupied ordinary checkout writes no reservation or intent before admission", async () => {
  const { rig, record } = await ciFirstRig("review-checkout-before-admission", {
    checks: {},
  });
  const store = new DurableReviewStore();
  const { checkout, session, transport } = ordinaryTransport(rig, store);
  Object.assign(rig.github, {
    tryAcquireOrdinaryReviewCheckout: checkout.acquireOrdinary,
  });
  const lease = checkout.acquireCandidate();
  assert.ok(lease);
  try {
    const result = await rig.run();
    assert.notEqual(result.status, "state_error", JSON.stringify(result));
    const busy = await rig.snapshot();
    assert.deepEqual(reviewCharges(busy), []);
    assert.deepEqual(taskRecord(busy), record);
    assert.equal(store.creates, 0);
    assert.equal(session.turnStarts(), 0);

    lease();
    await rig.run();
    assert.equal(reviewCharges(await rig.snapshot())[0]?.outcome, "submitted");
    assert.equal(store.creates, 1);
    assert.equal(session.turnStarts(), 1);
  } finally {
    lease();
    await transport.drain({
      deadline: rig.clock.now() + 25 * 60_000,
      interrupt: true,
    });
    await rig.ctx.cleanup();
  }
});

Deno.test(
  "review checkout accounting: base-only contention refunds the unstarted review and retains the original hold",
  () => assertBaseOnlyContention(false),
);

Deno.test(
  "review checkout accounting: base-only contention writes no reservation or review intent before admission and retains the original hold",
  () => assertBaseOnlyContention(true),
);

async function assertBaseOnlyContention(preLease: boolean) {
  const github = new RelationsFakeGithub({ baseSha: SHA1 });
  const rig = makeMemoryRig(github);
  const issue = issueRecord(31, {
    title: "Inspect committed behavior",
    body: "Check the exact base behavior.",
    relations: { openBlockers: [], subIssueCount: 0 },
  });
  github.latest.set(issue.number, issue);
  const origin = "a".repeat(64);
  const initial = workRecord("issue-31", {
    source: { kind: "issue", id: "31", revision: SHA1 },
    related: { issueNumber: 31, incidentId: null },
    counters: { attempts: 1, retries: 0, reviewRounds: 0 },
  });
  const held = holdNoChange({
    ...initial,
    intent: implementationIntent(origin, initial, T0),
  }, T0);
  await rig.state.writeRepair(
    seededSnapshot([held], {
      reservations: [reservation(origin, {
        taskId: held.id,
        outcome: "submitted",
        settledAt: T0,
      })],
    }),
    null,
  );
  const { checkout, session } = checkoutFixture(() => rig.clock.now());
  const lease = checkout.acquireCandidate();
  assert.ok(lease);
  const comments = new Map<number, BaseReviewCommentV1>();
  const baseReview = new BaseTaskReviewService({
    ...checkout,
    repository: REPO,
    baseBranch: "development",
    publisher: REVIEWER,
    clock: rig.clock,
    state: rig.state,
    ownerRunId: "fixture-base-checkout",
    provider: "openai",
    client: {
      readRef: github.readRef.bind(github),
      readIssue: github.readIssue.bind(github),
      readChecks: github.readChecks.bind(github),
      readBaseReviewChecks: (head, names) =>
        Promise.resolve(
          portOk({
            head,
            checks: names.map((name) => check(name, head, "success")),
          }),
        ),
      createBaseReviewComment: (number, body) => {
        assert.equal(number, issue.number);
        const comment = { id: comments.size + 1, author: REVIEWER, body };
        comments.set(comment.id, comment);
        return Promise.resolve(portOk(comment));
      },
      readBaseReviewComment: (_, id) => {
        const comment = comments.get(id);
        assert.ok(comment);
        return Promise.resolve(portOk(comment));
      },
      closeIssue: () =>
        Promise.reject(
          new Error("a pre-start deferral must not close the issue"),
        ),
    },
  });
  Object.assign(github, { baseTaskReview: baseReview });
  if (preLease) {
    Object.assign(github, {
      tryAcquireOrdinaryReviewCheckout: checkout.acquireOrdinary,
    });
  }
  try {
    await rig.run();
    const after = await rig.snapshot();
    const charges = after.reservations.filter((row) =>
      row.purpose === "review_request"
    );
    assert.equal(session.turnStarts(), 0);
    assert.equal(comments.size, 0);
    if (preLease) {
      assert.deepEqual(charges, []);
      assert.deepEqual(after.work[0], held);
    } else {
      assert.equal(charges.length, 1);
      assert.equal(charges[0].outcome, "confirmed_not_submitted");
      assert.ok(charges[0].proofRef);
    }
    assert.equal(after.work[0].wait?.until, held.wait?.until);
    assert.deepEqual(after.work[0].intent, held.intent);

    lease();
    rig.clock.advance(5 * 60_000);
    await rig.run();
    const retried = await rig.snapshot();
    assert.equal(session.turnStarts(), 1);
    assert.ok(retried.work[0].intent?.resultId);
    assert.equal(retried.work[0].wait?.until, held.wait?.until);
    assert.deepEqual(
      retried.reservations.filter((row) => row.purpose === "review_request")
        .map((row) => row.outcome).sort(),
      preLease ? ["submitted"] : ["confirmed_not_submitted", "submitted"],
    );
  } finally {
    lease();
  }
}
