import assert from "node:assert/strict";
import type { IssueCandidateReviewPortV1 } from "../../src/contracts/issue-candidate-review.ts";
import { humanMergeProvenanceRef } from "../../src/repair/human-merge.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

const CHANGED_TASK =
  "Show the title from the committed checkout on the landing page.";

Deno.test("review first: an edited task on a published head gets one fresh verdict", async () => {
  const rig = await reviewFirstRig("review-first-published-task-edit");
  try {
    rig.setCommentPublication(false);
    rig.setCommentReads(false);
    await rig.runPass();
    assert.equal(rig.starts.length, 1);
    const original = await rig.snapshot();
    assert.equal(original.reviews.length, 0);
    const pr = original.work[0].target.pr;
    assert.ok(pr !== null);
    assert.equal(rig.comments.size, 0);
    const oldBinding = rig.starts[0].binding;
    const changedDigest = await rig.setTaskBody(CHANGED_TASK);
    assert.notEqual(changedDigest, oldBinding.taskDigest);

    // The first COMMENT could not be posted. Its verdict cannot authorize
    // the changed task even though the preserved head and the real PR agree.
    rig.setCommentPublication(true);
    await rig.elapsed();
    assert.equal(rig.starts.length, 2);
    const changed = rig.starts[1].binding;
    assert.deepEqual(changed, { ...oldBinding, taskDigest: changedDigest });
    const beforeReadback = await rig.snapshot();
    assert.equal(beforeReadback.reviews.length, 0);
    assert.equal(chargedReviews(beforeReadback).length, 2);
    assert.equal(beforeReadback.work[0].target.pr, pr);
    assert.equal(rig.comments.size, 1);

    rig.setCommentReads(true);
    await rig.elapsed();
    const verified = await rig.snapshot();
    assert.equal(rig.starts.length, 2);
    assert.deepEqual(verified.reservations, beforeReadback.reservations);
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(rig.comments.size, 1);
    assert.equal(verified.reviews.length, 1);
    assert.equal(verified.reviews[0].pullRequest.number, pr);
    assert.equal(verified.reviews[0].pullRequest.head, rig.head);
    assert.equal(verified.reviews[0].taskAcceptance?.taskDigest, changedDigest);
    assert.equal(rig.github.calls.includes("merge"), false);
    const ready = await rig.readyRow(oldBinding);
    assert.ok(ready.ok && ready.value?.phase === "ready");
    assert.equal(
      ready.value.result.taskAcceptance?.taskDigest,
      oldBinding.taskDigest,
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("review first: a rejected new task on the published head corrects the same PR", async () => {
  const rig = await reviewFirstRig("review-first-published-task-correction", {
    laterVerdicts: ["p0", "accepted"],
  });
  try {
    rig.setCommentPublication(false);
    await rig.runPass();
    const original = await rig.snapshot();
    const pr = original.work[0].target.pr;
    assert.ok(pr !== null);
    assert.equal(rig.starts.length, 1);
    const changedDigest = await rig.setTaskBody(CHANGED_TASK);
    rig.setCommentPublication(true);
    await rig.elapsed();
    for (let pass = 0; pass < 3 && rig.starts.length < 3; pass++) {
      await rig.elapsed();
    }
    const corrected = await rig.snapshot();
    assert.equal(rig.model.requests.length, 1);
    assert.equal(rig.model.requests[0].checkoutBase, rig.head);
    assert.equal(rig.model.requests[0].reviewFindings?.[0]?.severity, "P0");
    assert.deepEqual(
      rig.starts.map(({ binding }) => [
        binding.head,
        binding.taskDigest,
      ]),
      [
        [rig.head, rig.taskDigest],
        [rig.head, changedDigest],
        [rig.corrected, changedDigest],
      ],
    );
    assert.deepEqual(
      rig.github.pushes.map(({ sha, expected }) => [
        sha,
        expected,
      ]),
      [[rig.head, null], [rig.corrected, rig.head]],
    );
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(rig.github.candidatePullRequests.get(pr)?.head, rig.corrected);
    assert.equal(corrected.work[0].target.pr, pr);
    assert.equal(chargedReviews(corrected).length, 3);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});

for (const state of ["closed", "merged"] as const) {
  Deno.test(`review first: a PR ${state} during restoration consumes no new review`, async () => {
    const rig = await reviewFirstRig(`review-first-published-${state}`);
    try {
      rig.setCommentReads(false);
      await rig.runPass();
      const before = await rig.snapshot();
      const [pull] = rig.github.candidatePullRequests.values();
      assert.ok(pull?.state === "open");
      assert.equal(rig.starts.length, 1);
      assert.equal(before.reviews.length, 0);
      const commentCount = rig.comments.size;
      await rig.setTaskBody(CHANGED_TASK);
      rig.setCommentReads(true);

      const port = (rig.github as unknown as {
        issueCandidateReview: IssueCandidateReviewPortV1;
      }).issueCandidateReview;
      const restore = port.restore.bind(port);
      const mergeSha = state === "merged" ? rig.refreshed : null;
      port.restore = async (record) => {
        const restored = await restore(record);
        rig.github.candidatePullRequests.set(pull.number, {
          ...pull,
          state,
          mergeSha,
          ...(mergeSha === null ? {} : { mergedBy: "maintainer" }),
        });
        return restored;
      };
      await rig.elapsed();
      const after = await rig.snapshot();
      assert.equal(rig.starts.length, 1);
      assert.equal(rig.comments.size, commentCount);
      assert.deepEqual(after.reservations, before.reservations);
      assert.equal(after.reviews.length, 0);
      assert.equal(after.work[0].target.pr, pull.number);
      assert.equal(rig.github.calls.includes("merge"), false);
      if (mergeSha !== null) {
        assert.equal(after.work[0].nextStep, "done");
        assert.ok(
          after.work[0].evidence.some((item) =>
            item.ref === humanMergeProvenanceRef(
              pull.number,
              pull.head,
              mergeSha,
              "maintainer",
            ).ref
          ),
        );
      } else {
        assert.equal(after.work[0].nextStep, "blocked");
        assert.equal(
          after.work[0].blocker?.message,
          "candidate pull request closed unmerged before review binding",
        );
      }
    } finally {
      await rig.ctx.cleanup();
    }
  });
}
