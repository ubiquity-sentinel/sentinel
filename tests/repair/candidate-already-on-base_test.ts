import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import type { BaseTaskReviewPortV1 } from "../../src/github/base-review-evidence.ts";
import { httpRespond, makePort, refWire } from "../github/helpers.ts";
import { gitRun } from "../state/helpers.ts";
import { exactOpenPr } from "./loop-candidate-fixtures.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

type Rig = Awaited<ReturnType<typeof reviewFirstRig>>;

function ambiguousCreate(rig: Rig, onRetry?: () => void) {
  const create = rig.github.createPullRequest.bind(rig.github);
  let requests = 0;
  rig.github.createPullRequest = async (input) => {
    requests++;
    if (requests > 1) {
      onRetry?.();
      return await create(input);
    }
    const { port, transport } = makePort({
      script: [
        httpRespond(
          "GET",
          "/git/ref/heads/" + rig.branch,
          200,
          refWire(rig.head, rig.ref),
        ),
        httpRespond("GET", "/pulls?head=", 200, []),
        httpRespond("POST", "/pulls", 422, { message: "Validation Failed" }),
        httpRespond("GET", "/pulls?head=", 200, []),
      ],
    });
    const result = await port.createPullRequest(input);
    assert.deepEqual(
      result,
      portOk({ outcome: "ambiguous", number: null, head: null }),
    );
    assert.equal(
      transport.requests.filter(({ method }) => method === "POST").length,
      1,
    );
    return result;
  };
  return () => requests;
}

function observeBase(rig: Rig, requests: () => number, initial: GitSha) {
  const readRef = rig.github.readRef.bind(rig.github);
  let tip = initial;
  rig.github.readRef = (ref) =>
    ref === "refs/heads/development" && requests() > 0
      ? Promise.resolve(portOk({ ref, sha: tip }))
      : readRef(ref);
  return (next: GitSha) => {
    tip = next;
  };
}

function assertNoDelivery(snapshot: Awaited<ReturnType<Rig["snapshot"]>>) {
  assert.deepEqual(snapshot.reviews, []);
  assert.deepEqual(snapshot.releaseRequests, []);
  assert.equal(snapshot.work[0]?.target.pr, null);
}

async function exactAncestry(rig: Rig, ancestor: GitSha, descendant: GitSha) {
  const result = await gitRun(
    `${rig.ctx.tmp}/target`,
    ["merge-base", "--is-ancestor", ancestor, descendant],
    rig.ctx.env,
  );
  assert.ok(result.code === 0 || result.code === 1, result.stderr);
  return portOk(result.ok);
}

for (const base of ["head", "descendant"] as const) {
  Deno.test(`review first parks a refused PR create when its reviewed head is on the base (${base})`, async () => {
    const rig = await reviewFirstRig("reviewed-candidate-on-base");
    try {
      const creates = ambiguousCreate(rig);
      const tip = base === "head" ? rig.head : rig.corrected;
      observeBase(rig, creates, tip);
      let ancestryReads = 0;
      let baseReviews = 0;
      const baseTaskReview: BaseTaskReviewPortV1 = {
        async inspect() {
          const issue = await rig.github.readIssue(rig.issueNumber);
          assert.ok(issue.ok && issue.value);
          const { number: issueNumber, title, body } = issue.value;
          return portOk({ issueNumber, title, body, digest: rig.taskDigest });
        },
        run() {
          baseReviews++;
          return Promise.resolve(
            portError("unavailable", "native result lost"),
          );
        },
        close: () => rig.github.closeIssue(rig.issueNumber),
      };
      Object.assign(rig.github, {
        baseTaskReview,
        readCommitAncestry(ancestor: GitSha, descendant: GitSha) {
          ancestryReads++;
          return exactAncestry(rig, ancestor, descendant);
        },
      });

      await rig.runPass();
      const parked = await rig.snapshot();
      await rig.elapsed();
      const replayed = await rig.snapshot();
      await rig.setTaskBody("Display the title in the account overview.");
      const pull = {
        ...exactOpenPr(17, rig.head, rig.branch, tip),
        author: "fixture-other",
        body: `Resolves #${rig.issueNumber}`,
      };
      rig.github.candidatePullRequests.set(pull.number, pull);
      await rig.elapsed();
      const edited = await rig.snapshot();

      const reason = "reviewed candidate is already included in the base";
      assert.deepEqual({
        blockers: [parked, replayed, edited].map((state) => {
          const work = state.work[0]!;
          return [work.nextStep, work.blocker?.message];
        }),
        creates: creates(),
        baseReviews,
        issueClosures: rig.github.calls.filter((call) =>
          call.startsWith("closeIssue:")
        ).length,
      }, {
        blockers: Array(3).fill(["blocked", reason]),
        creates: 1,
        baseReviews: 0,
        issueClosures: 0,
      });
      assert.equal(ancestryReads, base === "head" ? 0 : 1);
      assert.equal(parked.work[0]?.intent, null);
      assert.equal(parked.work[0]?.target.base, rig.base);
      assert.equal(
        parked.work[0]?.target.candidateState?.preserved?.head,
        rig.head,
      );
      assert.equal(
        parked.work[0]?.target.candidateState?.publishedHead,
        rig.head,
      );
      assert.deepEqual(replayed.work[0], parked.work[0]);
      assert.deepEqual(edited.work[0], parked.work[0]);
      assert.deepEqual(replayed.reservations, parked.reservations);
      assert.deepEqual(edited.reservations, parked.reservations);
      assert.equal(edited.reservations.length, 2);
      assert.equal(chargedReviews(edited).length, 1);
      assert.equal(rig.starts.length, 1);
      assert.equal(rig.model.requests.length, 0);
      assert.equal(rig.github.pushes.length, 1);
      assert.deepEqual([...rig.github.candidatePullRequests.values()], [pull]);
      assertNoDelivery(edited);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (
  const failure of ["unrelated", "lookup", "ancestry", "tip", "task"] as const
) {
  Deno.test(`review first leaves a refused PR create unparked without ${failure} proof`, async () => {
    const rig = await reviewFirstRig("reviewed-base-inclusion-negative");
    try {
      const creates = ambiguousCreate(rig, () => {
        if (failure === "task") setTip(rig.base);
      });
      const setTip = observeBase(
        rig,
        creates,
        failure === "unrelated" ? rig.movedBase : rig.corrected,
      );
      const find = rig.github.findPullRequestByHeadRef.bind(rig.github);
      rig.github.findPullRequestByHeadRef = (branch) =>
        failure === "lookup" && creates() > 0
          ? Promise.resolve(
            portError("unavailable", "fixture PR lookup unavailable"),
          )
          : find(branch);
      let ancestryReads = 0;
      Object.assign(rig.github, {
        async readCommitAncestry(ancestor: GitSha, descendant: GitSha) {
          ancestryReads++;
          assert.equal(ancestor, rig.head);
          if (failure === "ancestry") {
            return portError("unavailable", "fixture ancestry unavailable");
          }
          if (failure === "tip") setTip(rig.movedBase);
          if (failure === "task" && ancestryReads === 1) {
            await rig.setTaskBody("Display the title in the account overview.");
          }
          return await exactAncestry(rig, ancestor, descendant);
        },
      });
      const first = await rig.run();
      assert.notEqual(first.status, "state_error", JSON.stringify(first));
      if (failure === "task" || failure === "unrelated") await rig.runPass();
      const snapshot = await rig.snapshot();
      assert.notEqual(snapshot.work[0]?.nextStep, "blocked");
      if (failure === "task" || failure === "unrelated") {
        assert.equal(creates(), 2);
        assert.equal(rig.github.candidatePullRequests.size, 1);
        assert.equal(rig.starts.length, failure === "task" ? 2 : 1);
      } else {
        assert.equal(creates(), 1);
        assert.equal(snapshot.work[0]?.intent?.kind, "pull_request");
        assertNoDelivery(snapshot);
        assert.equal(ancestryReads, failure === "lookup" ? 0 : 1);
      }
    } finally {
      await rig.ctx.cleanup();
    }
  });
}
