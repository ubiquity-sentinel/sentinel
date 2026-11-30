import assert from "node:assert/strict";
import { portError } from "../../src/contracts/ports.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

Deno.test("review first: a task edit after push corrects the preserved branch before PR creation", async () => {
  const rig = await reviewFirstRig("review-first-pushed-no-pr-correction", {
    laterVerdicts: ["p0", "accepted"],
  });
  try {
    let editedDigest: string | undefined;
    const push = rig.github.pushHead.bind(rig.github);
    rig.github.pushHead = async (...args) => {
      const result = await push(...args);
      if (result.ok && args[1] === rig.head && editedDigest === undefined) {
        assert.equal(rig.github.candidatePullRequests.size, 0);
        editedDigest = await rig.setTaskBody(
          "Display the title from the committed checkout on the home page.",
        );
      }
      return result;
    };
    const create = rig.github.createPullRequest.bind(rig.github);
    rig.github.createPullRequest = (request) => {
      assert.equal(request.expectedHeadRef, rig.corrected);
      return create(request);
    };
    let associationAvailable = false;
    let refusedReads = 0;
    const find = rig.github.findPullRequestByHeadRef.bind(rig.github);
    rig.github.findPullRequestByHeadRef = (branch) => {
      if (
        !associationAvailable && branch === rig.branch && rig.starts.length >= 2
      ) {
        refusedReads++;
        return Promise.resolve(
          portError("unavailable", "PR listing unavailable"),
        );
      }
      return find(branch);
    };

    await rig.runPass();
    for (let pass = 0; pass < 3 && refusedReads === 0; pass++) {
      await rig.elapsed();
    }
    assert.ok(refusedReads);
    assert.equal(rig.github.candidatePullRequests.size, 0);
    assert.equal(rig.model.requests.length, 0);
    const beforeCorrection = await rig.snapshot();
    assert.equal(
      beforeCorrection.work[0]?.target.candidateState?.publishedHead,
      rig.head,
    );

    associationAvailable = true;
    for (
      let pass = 0;
      pass < 4 && rig.github.candidatePullRequests.size === 0;
      pass++
    ) {
      await rig.elapsed();
    }

    const repaired = await rig.snapshot();
    assert.ok(editedDigest);
    assert.equal(rig.model.requests.length, 1);
    assert.equal(rig.model.requests[0]?.checkoutBase, rig.head);
    assert.equal(rig.model.requests[0]?.reviewFindings?.[0]?.severity, "P0");
    assert.deepEqual(
      rig.starts.map(({ binding }) => [binding.head, binding.taskDigest]),
      [
        [rig.head, rig.taskDigest],
        [rig.head, editedDigest],
        [rig.corrected, editedDigest],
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
    const pull = repaired.work[0]?.target.pr;
    assert.ok(pull);
    assert.equal(
      rig.github.candidatePullRequests.get(pull)?.head,
      rig.corrected,
    );
    assert.equal(chargedReviews(repaired).length, 3);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});
