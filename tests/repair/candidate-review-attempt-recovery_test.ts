import assert from "node:assert/strict";
import {
  issueCandidateKey,
  type IssueCandidateReviewStoreV1,
} from "../../src/contracts/issue-candidate-review.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { humanMergeProvenanceRef } from "../../src/repair/human-merge.ts";
import { candidateReviewAttempt } from "../../src/repair/issue-candidate-markers.ts";
import { REPO, SHA1 } from "../state/helpers.ts";
import type {
  ColdOwnerFixtureInput,
  ColdOwnerFixtureOutput,
} from "./candidate-review-cold-owner-fixture.ts";
import { reviewFirstRig } from "./review-first-rig.ts";

type Rig = Awaited<ReturnType<typeof reviewFirstRig>>;

async function reviewCharges(rig: Rig) {
  const snapshot = await rig.snapshot();
  return snapshot.reservations.filter((row) => row.purpose === "review_request")
    .sort((left, right) => left.attempt - right.attempt);
}

Deno.test("candidate review defers a busy checkout before writing its attempt or reservation", async () => {
  const complete = Promise.withResolvers<void>();
  const rig = await reviewFirstRig("candidate-checkout-busy", {
    waitForNativeCompletion: complete.promise,
  });
  const release = rig.acquireReviewCheckout();
  assert.ok(release);
  try {
    await rig.runPass();
    const record = (await rig.snapshot()).work[0];
    const candidateStore = (rig.store as typeof rig.store & {
      issueCandidateReviews?: IssueCandidateReviewStoreV1;
    }).issueCandidateReviews;
    assert.ok(candidateStore);
    const key = await issueCandidateKey({
      repository: REPO,
      taskId: rig.taskId,
      issueNumber: rig.issueNumber,
      taskDigest: rig.taskDigest,
      base: rig.base,
      head: rig.head,
      tree: rig.tree,
      controllerRevision: SHA1,
    });
    const intent = await candidateStore.read(REPO, key, "intent");
    assert.ok(intent.ok);
    assert.deepEqual(
      {
        attempt: candidateReviewAttempt(record),
        intent: intent.value?.phase ?? null,
        reservations: (await reviewCharges(rig)).length,
        starts: rig.starts.length,
      },
      { attempt: null, intent: null, reservations: 0, starts: 0 },
    );

    release();
    await rig.runPass();
    const running = rig.github.issueCandidateReview?.nextCompletion?.();
    assert.ok(running);
    assert.equal(rig.starts.length, 1);
    const pending = await reviewCharges(rig);
    assert.deepEqual(pending.map(({ outcome }) => outcome), ["reserved"]);
    await rig.runPass();
    assert.deepEqual(await reviewCharges(rig), pending);
    assert.equal(rig.starts.length, 1);

    complete.resolve();
    await running;
    const other = rig.acquireReviewCheckout();
    assert.ok(other);
    try {
      await rig.runPass();
    } finally {
      other();
    }
    assert.equal(rig.starts.length, 1);
    const charges = await reviewCharges(rig);
    assert.deepEqual(charges.map(({ id, outcome }) => [id, outcome]), [
      [pending[0].id, "submitted"],
    ]);
    assert.equal((await rig.snapshot()).reviews.length, 1);
  } finally {
    release();
    complete.resolve();
    await rig.github.drainReviews({
      deadline: rig.clock.now() + 20_000,
      interrupt: true,
    });
    await rig.ctx.cleanup();
  }
});

async function runFreshOwner(rig: Rig, settleBy: number): Promise<void> {
  const issue = await rig.github.readIssue(rig.issueNumber);
  assert.ok(issue.ok && issue.value);
  const input: ColdOwnerFixtureInput = {
    temporary: rig.ctx.tmp,
    remoteUrl: rig.ctx.remoteUrl,
    base: rig.base,
    head: rig.head,
    tree: rig.tree,
    issue: issue.value,
    settleBy,
  };
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--frozen",
      "--cached-only",
      "--allow-read=.,/usr,/bin,/usr/local/bin/deno",
      // The bounded Git reader probes its owned POSIX process group.
      "--allow-run",
      "--allow-write",
      "--allow-env=PATH,NODE_V8_COVERAGE",
      new URL("./candidate-review-cold-owner-fixture.ts", import.meta.url).href,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(input)));
  await writer.close();
  const output = await child.output();
  assert.equal(output.code, 0, new TextDecoder().decode(output.stderr));
  const lines = new TextDecoder().decode(output.stdout).trimEnd().split("\n");
  const { pull, now }: ColdOwnerFixtureOutput = JSON.parse(lines.at(-1)!);
  rig.clock.advance(now - rig.clock.now());
  // The fixture GitHub port lives in each process. Retain the numbered PR
  // and branch the cold owner created so the standing COMMENT can be posted
  // and read back by the original fixture's real publisher adapter.
  rig.github.candidatePullRequests.set(pull.number, pull);
  rig.github.candidateRefs.set(rig.ref, pull.head);
  await rig.runPass();
}

for (
  const fault of [
    "running-readback",
    "running-acknowledgment",
    "ready-save",
  ] as const
) {
  Deno.test(`candidate recovery: fresh owner resumes after ${fault}`, async () => {
    const rig = await reviewFirstRig(`candidate-attempt-${fault}`);
    try {
      const state = rig.store as typeof rig.store & {
        issueCandidateReviews?: IssueCandidateReviewStoreV1;
      };
      const store = state.issueCandidateReviews;
      const review = rig.github.issueCandidateReview;
      assert.ok(store && review);
      const append = store.append.bind(store);
      const read = store.read.bind(store);
      const run = review.run;
      let settleBy = 0;
      let maskRunning = false;
      review.run = (request) => {
        settleBy ||= request.settleBy;
        return run(request);
      };
      store.append = async (row) => {
        if (row.phase === "ready" && fault === "ready-save") {
          return portError("invalid", "fixture declined ready save");
        }
        const written = await append(row);
        if (row.phase === "running") {
          if (fault === "running-readback") maskRunning = true;
          if (fault === "running-acknowledgment") return portOk("ambiguous");
        }
        return written;
      };
      store.read = (repository, key, phase) => {
        if (phase === "running" && maskRunning) {
          maskRunning = false;
          return Promise.resolve(
            portError("unavailable", "fixture lost running readback"),
          );
        }
        return read(repository, key, phase);
      };
      await rig.runPass();
      assert.equal(rig.starts.length, fault === "ready-save" ? 1 : 0);
      assert.equal((await reviewCharges(rig)).length, 1);
      assert.ok(settleBy > rig.clock.now());
      assert.deepEqual(rig.github.pushes, []);

      // The new owner uses the same journal ref and no retained result map
      // from the first service.
      store.append = append;
      store.read = read;
      await runFreshOwner(rig, settleBy);
      const charges = await reviewCharges(rig);
      assert.deepEqual(
        charges.map(({ attempt, outcome }) => [attempt, outcome]),
        [
          [1, "ambiguous"],
          [2, "submitted"],
        ],
      );
      const accepted = await rig.snapshot();
      assert.equal(accepted.work[0].counters.reviewRounds, 2);
      assert.equal(rig.starts.length, fault === "ready-save" ? 1 : 0);
      assert.equal(rig.comments.size, 1);
      assert.equal(accepted.reviews.length, 1);
      assert.equal(accepted.reviews[0].resultId, "fresh-owner-exit");
      assert.equal(accepted.reviews[0].pullRequest.head, rig.head);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const finishBeforeRescan of [false, true]) {
  Deno.test(`candidate recovery: an edited task settles its outgoing ${finishBeforeRescan ? "ready" : "live"} review`, async () => {
    const complete = Promise.withResolvers<void>();
    const rig = await reviewFirstRig("candidate-edited-task", {
      waitForNativeCompletion: complete.promise,
    });
    try {
      await rig.runPass();
      assert.equal(rig.starts.length, 1);
      const first = (await reviewCharges(rig))[0];
      assert.equal(first.outcome, "reserved");
      const prior = rig.github.issueCandidateReview?.nextCompletion?.();
      assert.ok(prior);
      await rig.setTaskBody("Display the title in the account overview.");
      if (!finishBeforeRescan) {
        await rig.runPass();
        assert.deepEqual(await reviewCharges(rig), [first]);
        assert.equal(rig.starts.length, 1);
      }
      complete.resolve();
      await prior;
      await rig.runPass();
      const newer = rig.github.issueCandidateReview?.nextCompletion?.();
      if (newer) await newer;
      await rig.runPass();
      const charges = await reviewCharges(rig);
      assert.equal(rig.starts.length, 2);
      assert.equal(charges.length, 2);
      assert.equal(charges[0].id, first.id);
      assert.deepEqual(charges.map((row) => row.outcome), [
        "submitted",
        "submitted",
      ]);
      assert.equal((await rig.snapshot()).work[0].counters.reviewRounds, 2);
    } finally {
      complete.resolve();
      await rig.github.drainReviews({
        deadline: rig.clock.now() + 20_000,
        interrupt: true,
      });
      await rig.ctx.cleanup();
    }
  });
}

for (const state of ["closed", "merged"] as const) {
  Deno.test(`candidate recovery: a ${state} PR settles its late native verdict without publishing`, async () => {
    const second = Promise.withResolvers<void>();
    const rig = await reviewFirstRig("candidate-closed-outgoing-review", {
      waitForNativeCompletion: (index) =>
        index === 1 ? second.promise : undefined,
    });
    try {
      rig.setCommentPublication(false);
      await rig.runPass();
      await rig.github.issueCandidateReview?.nextCompletion?.();
      await rig.runPass();
      const before = await rig.snapshot();
      const pullNumber = before.work[0].target.pr;
      assert.ok(pullNumber !== null);
      const pull = rig.github.candidatePullRequests.get(pullNumber);
      assert.ok(pull?.state === "open");
      assert.equal(rig.starts.length, 1);

      await rig.setTaskBody("Display the title in the account overview.");
      await rig.runPass();
      assert.equal(rig.starts.length, 2);
      const running = rig.github.issueCandidateReview?.nextCompletion?.();
      assert.ok(running);
      const reserved = (await reviewCharges(rig))[1];
      assert.equal(reserved.outcome, "reserved");

      rig.github.candidatePullRequests.set(pullNumber, {
        ...pull,
        state,
        mergeSha: state === "merged" ? rig.refreshed : null,
        ...(state === "merged" ? { mergedBy: "maintainer" } : {}),
      });
      await rig.runPass();
      const terminal = (await rig.snapshot()).work[0];
      const terminalStep = state === "merged" ? "done" : "blocked";
      assert.equal(terminal.nextStep, terminalStep);
      assert.equal(terminal.target.pr, pullNumber);

      second.resolve();
      await running;
      await rig.runPass();
      const settled = await reviewCharges(rig);
      assert.equal(settled.length, 2);
      assert.equal(settled[1].id, reserved.id);
      assert.equal(settled[1].outcome, "submitted");
      const after = await rig.snapshot();
      if (state === "merged") {
        assert.deepEqual(after.work[0], terminal);
        const provenance = humanMergeProvenanceRef(
          pullNumber,
          rig.head,
          rig.refreshed,
          "maintainer",
        );
        assert.ok(
          terminal.evidence.some((evidence) => evidence.ref === provenance.ref),
        );
      } else {
        assert.equal(after.work[0].counters.reviewRounds, 2);
      }
      assert.equal(after.work[0].nextStep, terminalStep);
      assert.equal(after.work[0].target.pr, pullNumber);
      assert.equal(after.reviews.length, 0);
      assert.equal(rig.github.candidatePullRequests.size, 1);
      assert.equal(rig.comments.size, 0);
      assert.equal(rig.starts.length, 2);
    } finally {
      second.resolve();
      await rig.github.drainReviews({
        deadline: rig.clock.now() + 20_000,
        interrupt: true,
      });
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("candidate recovery: a closed PR settles an expired review whose owner ended", async () => {
  const lost = Promise.withResolvers<void>();
  const rig = await reviewFirstRig("candidate-closed-expired-review", {
    waitForNativeCompletion: (index) => index === 1 ? lost.promise : undefined,
  });
  const drain = () =>
    rig.github.drainReviews({
      deadline: rig.clock.now() + 20_000,
      interrupt: true,
    });
  try {
    rig.setCommentPublication(false);
    await rig.runPass();
    await rig.github.issueCandidateReview?.nextCompletion?.();
    await rig.runPass();
    const published = (await rig.snapshot()).work[0];
    const pullNumber = published.target.pr;
    assert.ok(pullNumber !== null);
    const pull = rig.github.candidatePullRequests.get(pullNumber);
    assert.ok(pull?.state === "open");

    await rig.setTaskBody("Display the title in the account overview.");
    await rig.runPass();
    assert.equal(rig.starts.length, 2);
    const review = rig.github.issueCandidateReview;
    const completion = review?.nextCompletion?.();
    assert.ok(review && completion);
    const active = (await rig.snapshot()).work[0];
    const cursor = candidateReviewAttempt(active);
    const state = rig.store as typeof rig.store & {
      issueCandidateReviews?: IssueCandidateReviewStoreV1;
    };
    const store = state.issueCandidateReviews;
    assert.ok(cursor && store);
    const observed = await store.read(
      active.repository,
      cursor.attemptKey,
      "running",
    );
    assert.ok(
      observed.ok && observed.value?.phase === "running" &&
        observed.value.attempt,
    );
    const running = observed.value;
    const settleBy = observed.value.attempt.settleBy;
    const [accepted, reserved] = await reviewCharges(rig);
    assert.equal(reserved.outcome, "reserved");

    lost.reject(new Error("fixture native review failed"));
    await completion;
    const report = await drain();
    assert.ok(report.ok);
    const owner = report.value.operations.find((op) =>
      op.operationKey === running.requestId
    );
    assert.ok(
      owner?.processSettled && owner.phase === "running" && !owner.durable,
    );
    let proofAvailable = true;
    review.ownerStatus = (attempt) =>
      Promise.resolve(
        proofAvailable && attempt.requestId === owner.operationKey
          ? portOk("ended")
          : portError("unavailable", "fixture owner proof unavailable"),
      );

    rig.github.candidatePullRequests.set(pullNumber, {
      ...pull,
      state: "closed",
      mergeSha: null,
    });
    await rig.runPass();
    assert.equal((await rig.snapshot()).work[0].nextStep, "blocked");
    rig.clock.advance(settleBy - rig.clock.now() - 1);
    await rig.runPass();
    assert.deepEqual((await reviewCharges(rig))[1], reserved);

    rig.clock.advance(2);
    proofAvailable = false;
    await rig.runPass();
    assert.deepEqual((await reviewCharges(rig))[1], reserved);
    proofAvailable = true;
    await rig.runPass();
    const charges = await reviewCharges(rig);
    assert.deepEqual(charges.map(({ id, outcome }) => [id, outcome]), [
      [accepted.id, "submitted"],
      [reserved.id, "ambiguous"],
    ]);
    const dead = await store.read(active.repository, cursor.attemptKey, "dead");
    assert.ok(dead.ok && dead.value?.phase === "dead");
    assert.ok(dead.value.deadAt >= settleBy);
    const after = await rig.snapshot();
    assert.equal(after.work[0].nextStep, "blocked");
    assert.equal(after.work[0].target.pr, pullNumber);
    assert.equal(after.work[0].counters.reviewRounds, 2);
    assert.equal(after.reviews.length, 0);
    assert.equal(rig.comments.size, 0);
    assert.equal(rig.starts.length, 2);
  } finally {
    lost.resolve();
    await drain();
    await rig.ctx.cleanup();
  }
});
