import assert from "node:assert/strict";
import { portOk } from "../../src/contracts/ports.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { shareCandidateReviewCheckout } from "../../src/host/issue-review-checkout.ts";
import {
  BASE,
  HEAD,
  makeReviewer,
  prepareRequest,
  ScriptedCodexSession,
  snapshotFixture,
} from "../github/codex-reviewer-helpers.ts";

const prChange = { base: BASE, head: HEAD };
const baseOnly = { base: BASE, head: BASE };

function targetCheckout() {
  const session = new ScriptedCodexSession();
  let captures = 0;
  const checkout = shareCandidateReviewCheckout({
    async capture({ base, head }) {
      captures++;
      return portOk(
        await snapshotFixture({
          base,
          head,
          mergeBase: base,
          ...(base === head ? { files: [] } : {}),
        }),
      );
    },
  }, makeReviewer(session));
  return { checkout, session, captureCount: () => captures };
}

async function taskStatement() {
  const task = {
    issueNumber: 21,
    title: "Keep display titles consistent",
    body: "Read the display title from its committed source.",
  };
  return { ...task, digest: await reviewTaskStatementDigest(task) };
}

Deno.test("issue review checkout: candidate ownership fences ordinary PR and base-only reviews independently per target", async () => {
  const first = targetCheckout();
  const second = targetCheckout();
  const priorPr = await first.checkout.snapshot.capture(prChange);
  const priorBase = await first.checkout.snapshot.capture(baseOnly);
  assert.ok(priorPr.ok && priorBase.ok);
  const prRequest = prepareRequest(priorPr.value);
  const baseRequest = prepareRequest(priorBase.value, {
    task: await taskStatement(),
  });
  const releaseFirst = first.checkout.acquireCandidate();
  assert.ok(releaseFirst);
  const releaseSecond = second.checkout.acquireCandidate();
  assert.ok(releaseSecond);
  let available = 0;
  const unsubscribe = first.checkout.onAvailable(() => available++);
  try {
    assert.equal(first.checkout.acquireCandidate(), null);
    assert.equal((await first.checkout.snapshot.capture(prChange)).ok, false);
    assert.equal((await first.checkout.snapshot.capture(baseOnly)).ok, false);
    assert.equal((await first.checkout.reviewer.prepare(prRequest)).ok, false);
    assert.equal(
      (await first.checkout.reviewer.prepare(baseRequest)).ok,
      false,
    );
    assert.equal(first.captureCount(), 2);
    assert.equal(first.session.opened, 0);

    releaseSecond();
    const reopenedSecond = await second.checkout.snapshot.capture(prChange);
    assert.ok(reopenedSecond.ok);
    assert.equal(first.checkout.acquireCandidate(), null);
    assert.equal(available, 0);

    releaseFirst();
    releaseFirst();
    assert.equal(available, 1);
    assert.equal((await first.checkout.reviewer.prepare(prRequest)).ok, false);
    assert.equal(
      (await first.checkout.reviewer.prepare(baseRequest)).ok,
      false,
    );
    assert.equal(first.session.opened, 0);

    const freshBase = await first.checkout.snapshot.capture(baseOnly);
    assert.ok(freshBase.ok);
    const ordinary = await first.checkout.reviewer.prepare(
      prepareRequest(freshBase.value, { task: baseRequest.task }),
    );
    assert.ok(ordinary.ok, JSON.stringify(ordinary));
    assert.equal((await ordinary.value.close()).settled, true);
    assert.equal(first.session.closed, 1);
  } finally {
    unsubscribe();
    releaseFirst();
    releaseSecond();
  }
});

Deno.test("issue review checkout: prepared ordinary native session holds the target until transport close actually settles", async () => {
  const { checkout, session } = targetCheckout();
  const captured = await checkout.snapshot.capture(prChange);
  assert.ok(captured.ok);
  const prepared = await checkout.reviewer.prepare(
    prepareRequest(captured.value),
  );
  assert.ok(prepared.ok, JSON.stringify(prepared));
  const closeEntered = Promise.withResolvers<void>();
  const closeSettled = Promise.withResolvers<void>();
  session.closeHook = () => {
    closeEntered.resolve();
    return closeSettled.promise;
  };
  let available = 0;
  const unsubscribe = checkout.onAvailable(() => available++);
  let closing: ReturnType<typeof prepared.value.close> | null = null;
  try {
    assert.equal(checkout.acquireCandidate(), null);
    closing = prepared.value.close();
    await closeEntered.promise;
    assert.equal(checkout.acquireCandidate(), null);
    assert.equal(available, 0);

    closeSettled.resolve();
    assert.equal((await closing).settled, true);
    assert.equal((await prepared.value.close()).settled, true);
    assert.equal(session.closed, 1);
    assert.equal(available, 1);
    const release = checkout.acquireCandidate();
    assert.ok(release);
    release();
    assert.ok((await checkout.snapshot.capture(prChange)).ok);
  } finally {
    unsubscribe();
    closeSettled.resolve();
    await (closing ?? prepared.value.close());
  }
});
