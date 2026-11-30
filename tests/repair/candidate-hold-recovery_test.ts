import assert from "node:assert/strict";
import { applyHostedRetirements } from "../../ops/hosted-autonomy-closures.ts";
import { applyRetiredPullClosures } from "../../ops/hosted-autonomy-retired-pulls.ts";
import type { IssueCandidateReviewStoreV1 } from "../../src/contracts/issue-candidate-review.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import { isIssueCandidateHeld } from "../../src/repair/issue-candidate-markers.ts";
import { CHECK_POLL_MS } from "../../src/repair/loop-bounds.ts";
import { isEligible as priorIsEligible } from "../fixtures/review-first-prior-selection.ts";
import { workRecord } from "../state/helpers.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

type Rig = Awaited<ReturnType<typeof reviewFirstRig>>;

async function readState(rig: Rig) {
  const read = await rig.store.readRepair();
  assert.ok(read.ok && read.value.status === "found");
  return read.value;
}

function candidate(rig: Rig, rows: readonly WorkRecordV1[]) {
  const record = rows.find(({ id }) => id === rig.taskId);
  assert.ok(record);
  return record;
}

function unrelatedIssue(record: WorkRecordV1, now: number) {
  return workRecord("issue-peer", {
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
}

async function publishedWithoutComment(rig: Rig) {
  rig.setCommentPublication(false);
  await rig.runPass();
  const state = await readState(rig);
  const record = candidate(rig, state.snapshot.work);
  assert.ok(isIssueCandidateHeld(record));
  assert.ok(record.target.pr);
  assert.equal(record.intent, null);
  assert.equal(rig.comments.size, 0);
  return { ...state, record };
}

Deno.test("review first hold recovery: hosted close and reopen restores the hold and progresses a peer", async () => {
  const rig = await reviewFirstRig("candidate-hold-reopen");
  try {
    const { snapshot, head, record } = await publishedWithoutComment(rig);
    const now = rig.clock.now();
    const retired = applyHostedRetirements(
      snapshot,
      head,
      [{ id: record.id, issueNumber: rig.issueNumber }],
      now,
    );
    const closed = await rig.store.writeRepair(retired, head);
    assert.ok(closed.ok && closed.value.status === "applied");
    const reopened = applyRetiredPullClosures(
      retired,
      closed.value.head,
      new Map([[record.id, "reopened"]]),
      now,
    );
    const before = candidate(rig, reopened.work);
    assert.equal(before.nextStep, "work");
    assert.equal(before.wait, null);
    const peer = unrelatedIssue(record, now);
    const written = await rig.store.writeRepair(
      { ...reopened, work: [...reopened.work, peer] },
      closed.value.head,
    );
    assert.ok(written.ok && written.value.status === "applied");

    const outcome = await rig.run();

    assert.notEqual(outcome.status, "state_error", JSON.stringify(outcome));
    const after = await rig.snapshot();
    const recovered = candidate(rig, after.work);
    assert.ok(isIssueCandidateHeld(recovered));
    assert.equal(recovered.wait?.reason, "manual");
    assert.deepEqual(recovered.target, record.target);
    assert.equal(recovered.retiredPullClosure?.outcome, "reopened");
    assert.ok(after.work.find(({ id }) => id === peer.id)?.target.branch);
    assert.equal(rig.starts.length, 1);
    assert.deepEqual(chargedReviews(after), chargedReviews(snapshot));
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(rig.comments.size, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("review first hold recovery: a malformed candidate verdict cannot abort a peer", async () => {
  const rig = await reviewFirstRig("candidate-hold-bad-verdict");
  try {
    const { snapshot, head, record } = await publishedWithoutComment(rig);
    const now = rig.clock.now();
    const peer = unrelatedIssue(record, now);
    const written = await rig.store.writeRepair({
      ...snapshot,
      sequence: snapshot.sequence + 1,
      stateHead: head,
      updatedAt: now,
      work: [...snapshot.work, peer],
    }, head);
    assert.ok(written.ok && written.value.status === "applied");
    const { issueCandidateReviews: journal } = rig.store as typeof rig.store & {
      issueCandidateReviews: IssueCandidateReviewStoreV1;
    };
    const read = journal.read.bind(journal);
    journal.read = async (...args) => {
      const result = await read(...args);
      if (result.ok && result.value?.phase === "ready") {
        return portOk({
          ...result.value,
          requestId: `issue-review:${"e".repeat(64)}`,
        });
      }
      return result;
    };

    const outcome = await rig.run();

    assert.notEqual(outcome.status, "state_error", JSON.stringify(outcome));
    const after = await rig.snapshot();
    const unchanged = candidate(rig, after.work);
    assert.deepEqual(unchanged.target, record.target);
    assert.deepEqual(unchanged.intent, record.intent);
    assert.ok(after.work.find(({ id }) => id === peer.id)?.target.branch);
    assert.equal(rig.starts.length, 1);
    assert.deepEqual(chargedReviews(after), chargedReviews(snapshot));
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(rig.comments.size, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("review first hold recovery: finite publication backoff survives the old-reader hold across passes", async () => {
  const rig = await reviewFirstRig("candidate-hold-push-retry");
  try {
    const push = rig.github.pushHead.bind(rig.github);
    let pushes = 0;
    let unavailable = true;
    rig.github.pushHead = (...args) => {
      pushes++;
      return unavailable
        ? Promise.resolve(
          portError("unavailable", "fixture publication outage"),
        )
        : push(...args);
    };

    const first = await rig.run();
    assert.equal(pushes, 1, JSON.stringify(first));
    const waiting = await rig.snapshot();
    const record = candidate(rig, waiting.work);
    assert.ok(isIssueCandidateHeld(record));
    assert.equal(record.wait?.reason, "manual");
    assert.equal(record.wait?.until, null);
    assert.equal(record.intent?.kind, "push");
    assert.equal(
      priorIsEligible(record, waiting, rig.clock.now() + 86_400_000),
      false,
    );
    assert.equal(rig.github.candidatePullRequests.size, 0);
    assert.equal(rig.starts.length, 1);

    rig.clock.advance(CHECK_POLL_MS - 1);
    await rig.runPass();
    assert.equal(
      pushes,
      1,
      "a fresh pass must still observe the original retry deadline",
    );
    assert.equal(rig.github.candidatePullRequests.size, 0);

    rig.clock.advance(1);
    unavailable = false;
    await rig.runPass();
    assert.equal(pushes, 2);
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(rig.comments.size, 1);
    assert.equal(rig.starts.length, 1);
    assert.deepEqual(
      chargedReviews(await rig.snapshot()),
      chargedReviews(waiting),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});
