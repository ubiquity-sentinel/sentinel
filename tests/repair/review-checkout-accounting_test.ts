import assert from "node:assert/strict";
import { portOk, type ReviewSubmissionV1 } from "../../src/contracts/ports.ts";
import { BaseTaskReviewService } from "../../src/github/base-review-service.ts";
import type { BaseReviewCommentV1 } from "../../src/github/base-review-comments.ts";
import { GitHubCodexReviewTransport } from "../../src/github/codex-review-transport.ts";
import type { HttpTransportV1 } from "../../src/github/http.ts";
import { shareCandidateReviewCheckout } from "../../src/host/issue-review-checkout.ts";
import { holdNoChange } from "../../src/repair/base-satisfaction-marker.ts";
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

for (const contention of ["capture", "after capture"] as const) {
  Deno.test(`review checkout accounting: ordinary PR contention at ${contention}`, async () => {
    const { rig } = await ciFirstRig("review-checkout-accounting", {
      checks: {},
    });
    const { checkout, session } = checkoutFixture(() => rig.clock.now());
    const store = new DurableReviewStore();
    let lease: (() => void) | null = contention === "capture"
      ? checkout.acquireCandidate()
      : null;
    let raced = false;
    if (contention === "capture") assert.ok(lease);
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
      if (
        contention === "after capture" && !raced && request.method === "GET" &&
        path.endsWith("/pulls/7/reviews")
      ) {
        raced = true;
        lease = checkout.acquireCandidate();
      }
      return store.handle(request);
    };
    const options = {
      repository: REPO,
      clock: rig.clock,
      apiBaseUrl: API,
      http,
    };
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
    rig.github.requestReview = (request) =>
      port.requestReview(request as ReviewSubmissionV1);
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

Deno.test("review checkout accounting: base-only contention refunds the unstarted review and retains the original hold", async () => {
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
  try {
    await rig.run();
    const after = await rig.snapshot();
    const charges = after.reservations.filter((row) =>
      row.purpose === "review_request"
    );
    assert.equal(session.turnStarts(), 0);
    assert.equal(comments.size, 0);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].outcome, "confirmed_not_submitted");
    assert.ok(charges[0].proofRef);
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
      ["confirmed_not_submitted", "submitted"],
    );
  } finally {
    lease();
  }
});
