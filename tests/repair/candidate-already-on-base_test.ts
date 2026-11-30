import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { candidateBaseReviewMarker } from "../../src/repair/base-satisfaction-marker.ts";
import {
  type BaseTaskReviewOptionsV1,
  BaseTaskReviewService,
} from "../../src/github/base-review-service.ts";
import { GitReviewSnapshot } from "../../src/github/review-snapshot.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import { httpRespond, makePort, refWire, REVIEWER } from "../github/helpers.ts";
import { gitRun, REPO } from "../state/helpers.ts";
import { check } from "./ci-first-rig.ts";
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

function installBaseReviewer(
  rig: Rig,
  tip: GitSha,
  verdict: "already_satisfied_at_base" | "not_fulfilled",
) {
  let green = false;
  let closed = false;
  let starts = 0;
  let closes = 0;
  let closedReads = 0;
  const comments = new Map<
    number,
    { id: number; body: string; author: string }
  >();
  const client: BaseTaskReviewOptionsV1["client"] = {
    async readIssue(number) {
      const source = await rig.github.readIssue(number);
      assert.ok(source.ok && source.value);
      if (closed) closedReads++;
      return portOk({
        ...source.value,
        state: closed ? "closed" : "open",
        closedAt: closed ? rig.clock.now() : null,
        relations: { openBlockers: [], subIssueCount: 0 },
      });
    },
    readRef: (ref) => rig.github.readRef(ref),
    readChecks: (head) => client.readBaseReviewChecks(head, ["validate"]),
    readBaseReviewChecks(head, names) {
      assert.equal(head, tip);
      return Promise.resolve(portOk({
        head,
        checks: green ? names.map((name) => check(name, head, "success")) : [],
      }));
    },
    createBaseReviewComment(_number, body) {
      const comment = { id: comments.size + 1, body, author: REVIEWER };
      comments.set(comment.id, comment);
      return Promise.resolve(portOk(comment));
    },
    readBaseReviewComment(_number, id) {
      const comment = comments.get(id);
      assert.ok(comment);
      return Promise.resolve(portOk(comment));
    },
    async closeIssue(number) {
      closes++;
      const source = await client.readIssue(number);
      assert.ok(source.ok && source.value);
      closed = true;
      return portOk({
        ...source.value,
        state: "closed",
        closedAt: rig.clock.now(),
      });
    },
  };
  const snapshot = new GitReviewSnapshot({
    repositoryDir: `${rig.ctx.tmp}/target`,
    trustedPath: "/usr/local/bin:/usr/bin:/bin",
  });
  const baseTaskReview = new BaseTaskReviewService({
    client,
    repository: REPO,
    baseBranch: "development",
    publisher: REVIEWER,
    clock: rig.clock,
    state: rig.store,
    ownerRunId: "fixture-base-review",
    provider: "openai",
    snapshot,
    reviewer: {
      prepare(input) {
        assert.equal(input.snapshot.base, tip);
        assert.equal(input.snapshot.head, tip);
        assert.deepEqual(input.snapshot.files, []);
        assert.equal(input.task?.digest, rig.taskDigest);
        const session = new ScriptedCodexSession();
        session.plan = () => starts++;
        session.live = (native) => {
          native.emit(
            "item/completed",
            agentMessage(
              native.turnId,
              "base-review-result",
              JSON.stringify({
                verdict: "clean",
                summary: "Examined the exact base tree.",
                findings: [],
                taskAcceptance: {
                  issueNumber: rig.issueNumber,
                  taskDigest: rig.taskDigest,
                  verdict,
                  evidence: [
                    "Checked the task independently on the base checkout.",
                  ],
                },
              }),
            ),
          );
          native.emit("turn/completed", turnCompleted(native.turnId));
        };
        return makeReviewer(session, {
          now: () => rig.clock.now(),
          sessionCwd: Deno.cwd(),
        }).prepare(input);
      },
    },
  });
  Object.assign(rig.github, { baseTaskReview });
  return {
    passCi() {
      green = true;
    },
    counts: () => ({ starts, closes, closedReads }),
  };
}

for (const verdict of ["already_satisfied_at_base", "not_fulfilled"] as const) {
  Deno.test(`reviewed candidate on base after a 422 requires its own ${verdict} verdict`, async () => {
    const rig = await reviewFirstRig("reviewed-candidate-on-base");
    try {
      const creates = ambiguousCreate(rig);
      const tip = verdict === "already_satisfied_at_base"
        ? rig.head
        : rig.corrected;
      observeBase(rig, creates, tip);
      let ancestryAvailable = true;
      Object.assign(rig.github, {
        readCommitAncestry(ancestor: GitSha, descendant: GitSha) {
          assert.equal(ancestor, rig.head);
          assert.equal(descendant, tip);
          return ancestryAvailable
            ? exactAncestry(rig, ancestor, descendant)
            : Promise.resolve(
              portError("unavailable", "fixture ancestry unavailable"),
            );
        },
      });
      const baseReview = installBaseReviewer(rig, tip, verdict);
      await rig.runPass();
      const held = await rig.snapshot();
      assert.equal(creates(), 1);
      assert.equal(held.work[0]?.intent, null);
      assert.equal(held.work[0]?.wait?.reason, "manual");
      assert.equal(candidateBaseReviewMarker(held.work[0]!)?.includedBase, tip);
      assert.equal(
        held.work[0]?.target.candidateState?.preserved?.head,
        rig.head,
      );
      assert.equal(baseReview.counts().starts, 0);
      assertNoDelivery(held);

      baseReview.passCi();
      if (tip !== rig.head) {
        ancestryAvailable = false;
        await rig.runPass();
        assert.equal(baseReview.counts().starts, 0);
        assert.equal(creates(), 1);
        assert.equal(
          candidateBaseReviewMarker((await rig.snapshot()).work[0]!)
            ?.includedBase,
          tip,
        );
        ancestryAvailable = true;
        const originalTask = await rig.github.readIssue(rig.issueNumber);
        assert.ok(originalTask.ok && originalTask.value);
        const originalBody = originalTask.value.body;
        await rig.setTaskBody("Display the title in the account overview.");
        await rig.runPass();
        assert.equal(baseReview.counts().starts, 0);
        assert.equal(creates(), 1);
        await rig.setTaskBody(originalBody);
      }
      await rig.runPass();
      await rig.runPass();
      await rig.runPass();
      const finished = await rig.snapshot();
      assert.equal(creates(), 1);
      assert.equal(rig.starts.length, 1);
      assert.equal(baseReview.counts().starts, 1);
      assert.equal(chargedReviews(finished).length, 2);
      assert.equal(rig.github.pushes.length, 1);
      assert.equal(rig.github.candidatePullRequests.size, 0);
      assertNoDelivery(finished);
      if (verdict === "already_satisfied_at_base") {
        assert.equal(finished.work[0]?.nextStep, "done");
        assert.equal(baseReview.counts().closes, 1);
        assert.ok(baseReview.counts().closedReads > 0);
      } else {
        assert.equal(finished.work[0]?.nextStep, "blocked");
        assert.match(
          finished.work[0]?.blocker?.message ?? "",
          /base review did not confirm/,
        );
        assert.equal(baseReview.counts().closes, 0);
      }
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (
  const failure of ["unrelated", "lookup", "ancestry", "tip", "task"] as const
) {
  Deno.test(`reviewed candidate on base refuses an unproved ${failure} after a 422`, async () => {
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
      assert.equal(
        candidateBaseReviewMarker(snapshot.work[0]!)?.includedBase,
        undefined,
      );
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
