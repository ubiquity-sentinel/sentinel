import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import type { GitHubPort } from "../../src/contracts/ports.ts";
import { createActionsTargetFlow } from "../../src/host/actions-target-flow.ts";
import { isIssueCandidateHeld } from "../../src/repair/issue-candidate-markers.ts";
import { FakeGithub } from "../repair/helpers.ts";
import { chargedReviews, reviewFirstRig } from "../repair/review-first-rig.ts";
import { SHA1, SHA2 } from "../state/helpers.ts";

Deno.test("hosted target flow: native candidate completion wakes publication while another target advances during review", async () => {
  const completion = Promise.withResolvers<void>();
  const rig = await reviewFirstRig("hosted-review-first-wake", {
    waitForNativeCompletion: completion.promise,
  });
  const primary = rig.configs[0];
  const other = {
    ...primary,
    repository: { ...primary.repository, name: "sample-target" },
  };
  const configs = [primary, other];
  const unrelatedIssue = 62;
  const otherPort = new FakeGithub({
    baseSha: SHA2,
    openIssues: [{ number: unrelatedIssue, title: "Fix the test label" }],
  });
  const drains: string[] = [];
  const prepared: string[] = [];
  const candidatePort: GitHubPort = rig.github;
  const flow = createActionsTargetFlow({
    state: rig.store,
    clock: rig.clock,
    configs,
    controllerSha: SHA1,
    githubCooldown: rig.githubCooldown,
    incidents: rig.incidents,
    replay: rig.replay,
    model: rig.model,
    budget: new RollingStartBudget({
      clock: rig.clock,
      state: rig.store,
      configs,
    }),
    ciMinutes: INACTIVE_CI_MINUTES,
    deadline: rig.clock.now() + 60 * 60_000,
    stepLimit: 16,
    modelStartsEnabled: true,
    externalImplementations: true,
    issueReviewFirst: true,
    prepareTarget: (config) => {
      prepared.push(config.repository.name);
      return Promise.resolve();
    },
    composeGithub(config) {
      const name = config.repository.name;
      const port = name === primary.repository.name ? candidatePort : otherPort;
      const drain = port.drainReviews.bind(port);
      port.drainReviews = (request) => {
        drains.push(name);
        return drain(request);
      };
      return port;
    },
  });

  const advanceToWait = async () => {
    for (let advance = 0; advance < 2 * 17; advance++) {
      if (!await flow.advance()) return;
    }
    assert.fail("both bounded target cycles should yield");
  };

  try {
    assert.ok(candidatePort.issueCandidateReview?.acquireCheckout);
    assert.ok(candidatePort.issueCandidateReview.nextCompletion);
    assert.ok(candidatePort.onReviewCompletion);
    await advanceToWait();
    assert.deepEqual(
      prepared,
      configs.map(({ repository }) => repository.name),
    );
    assert.equal(rig.starts.length, 1);
    const { binding, session } = rig.starts[0];
    assert.equal(session.turnStarts(), 1);
    assert.equal(session.closed, 0, "the native result is still in flight");
    const before = await rig.snapshot();
    assert.ok(
      isIssueCandidateHeld(before.work.find(({ id }) => id === rig.taskId)!),
    );
    const sibling = before.work.find(({ related, repository }) =>
      related.issueNumber === unrelatedIssue &&
      repository.name === other.repository.name
    );
    assert.ok(
      sibling?.target.branch,
      "another target persisted its own issue and branch",
    );
    assert.equal(rig.github.candidatePullRequests.size, 0);
    assert.equal(rig.comments.size, 0);
    assert.deepEqual(drains, []);

    const wake = flow.waitForCandidateCompletion();
    completion.resolve();
    assert.equal(await wake, true);
    await advanceToWait();

    const after = await rig.snapshot();
    const task = after.work.find(({ id }) => id === rig.taskId)!;
    const pr = rig.github.candidatePullRequests.get(task.target.pr!);
    assert.ok(pr);
    assert.equal(pr.state, "open");
    assert.equal(pr.body, `Resolves #${rig.issueNumber}`);
    assert.equal(pr.head, rig.head);
    assert.equal(task.nextStep, "delivery");
    assert.equal(task.wait?.reason, "ci_pending");
    assert.equal(otherPort.candidatePullRequests.size, 0);
    const bound = await rig.boundRow(binding);
    assert.ok(bound.ok && bound.value?.phase === "bound");
    assert.equal(bound.value.pullRequestNumber, pr.number);
    const ready = await rig.readyRow(binding);
    assert.ok(ready.ok && ready.value?.phase === "ready");
    assert.deepEqual(rig.comments.get(bound.value.reviewId), {
      head: rig.head,
      resultId: ready.value.execution.resultId,
    });
    assert.equal(rig.starts.length, 1);
    assert.equal(chargedReviews(after).length, 1);
    assert.equal(session.closed, 1);
    assert.equal(await flow.waitForCandidateCompletion(), false);
    assert.equal(rig.github.reviewRequestIdentities.length, 0);
    assert.deepEqual(rig.model.requests, []);

    const result = await flow.finish();
    assert.deepEqual(
      result.addressed,
      configs.map(({ repository }) => repository.owner + "/" + repository.name),
    );
    assert.deepEqual(
      [...drains].sort(),
      configs.map(({ repository }) => repository.name).sort(),
    );
  } finally {
    completion.resolve();
    try {
      await flow.finish();
    } finally {
      await rig.ctx.cleanup();
    }
  }
});
