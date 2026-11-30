import assert from "node:assert/strict";
import { applyHostedRetirements } from "../../ops/hosted-autonomy-closures.ts";
import { runHostedRetiredPullPass } from "../../ops/hosted-autonomy-retired-pulls.ts";
import type {
  HostedAutonomyDepsV1,
  HostedAutonomyGitHubV1,
} from "../../ops/hosted-autonomy-types.ts";
import { asWorkItemId, type GitSha } from "../../src/contracts/brands.ts";
import { portError } from "../../src/contracts/ports.ts";
import { reviewOperationKey } from "../../src/repair/keys.ts";
import {
  cooldownProofRef,
  runBoundsProofRef,
} from "../../src/repair/loop-bounds.ts";
import { workRecord } from "../state/helpers.ts";
import { ciFirstRig, reviewCharges, taskRecord } from "./ci-first-rig.ts";
import type { RigV1 } from "./loop-rig.ts";

function checkoutProof(reservationId: string): string {
  return `artifact://sentinel/review-checkout/${reservationId}`;
}

async function interruptRefund(
  rig: RigV1,
  cooldown: boolean,
  historicalProof?: (reservationId: string) => string,
  loseSettlementAcknowledgement = false,
  expireCooldown = true,
) {
  const write = rig.store.writeRepair.bind(rig.store);
  let triggered = false;
  let interrupted: "cleanup" | "settlement" | null = null;
  rig.store.writeRepair = async (next, head) => {
    const [review] = reviewCharges(next);
    const task = taskRecord(next);
    if (review?.outcome === "confirmed_not_submitted" && task.intent === null) {
      interrupted = "cleanup";
      return portError("unavailable", "interrupted refund cleanup");
    }
    // Model the newer writer settling with its checkout-busy proof. The
    // terminal charge must already have that proof when the floor reads it.
    const written = await write(
      historicalProof !== undefined &&
        review?.outcome === "confirmed_not_submitted"
        ? {
          ...next,
          reservations: next.reservations.map((row) =>
            row.id === review.id
              ? { ...row, proofRef: historicalProof(row.id) }
              : row
          ),
        }
        : next,
      head,
    );
    if (
      loseSettlementAcknowledgement &&
      review?.outcome === "confirmed_not_submitted" && written.ok &&
      written.value.status === "applied"
    ) {
      // Save the deliberately foreign proof for the cold run before the
      // current controller can verify it as part of the same refund.
      interrupted = "settlement";
      return portError("unavailable", "lost refund settlement acknowledgement");
    }
    if (
      !triggered && written.ok && written.value.status === "applied" &&
      review?.outcome === "reserved" && task.intent?.kind === "review_request"
    ) {
      triggered = true;
      if (cooldown) {
        const now = rig.clock.now();
        const limited = await rig.githubCooldown.recordRateLimit(
          task.repository.installationId,
          {
            kind: "primary",
            observedAt: now,
            retryNotBefore: now + 60_000,
            observationId: "c".repeat(64),
            fallback: false,
          },
        );
        assert.ok(limited.ok);
      } else {
        rig.clock.advance(61 * 60_000);
      }
    }
    return written;
  };
  try {
    const first = await rig.run();
    assert.equal(first.status, "state_error", JSON.stringify(first));
    assert.equal(
      interrupted,
      loseSettlementAcknowledgement ? "settlement" : "cleanup",
    );
    assert.deepEqual(rig.github.reviewRequestIdentities, []);
  } finally {
    rig.store.writeRepair = write;
  }

  const read = await rig.store.readRepair();
  assert.ok(read.ok && read.value.status === "found");
  const { head, snapshot } = read.value;
  const [refund] = reviewCharges(snapshot);
  assert.ok(refund?.outcome === "confirmed_not_submitted");
  const proofRef = historicalProof ??
    (cooldown ? cooldownProofRef : runBoundsProofRef);
  assert.equal(refund.proofRef, proofRef(refund.id));
  const task = taskRecord(snapshot);
  assert.equal(task.intent?.requestId, refund.id);
  assert.equal(task.counters.reviewRounds, 0);
  if (cooldown && expireCooldown) rig.clock.advance(60_000);
  return { head, snapshot, refund };
}

/** Retire while the issue is closed, then let the real pass observe it reopened. */
async function retireAndReopen(rig: RigV1) {
  // Replay retirement too: finishing this cleanup must not count it twice.
  for (let pass = 0; pass < 2; pass++) {
    const read = await rig.store.readRepair();
    assert.ok(read.ok && read.value.status === "found");
    const { head, snapshot } = read.value;
    const task = taskRecord(snapshot);
    assert.ok(task.related.issueNumber !== null);
    const retired = applyHostedRetirements(snapshot, head as GitSha, [{
      id: task.id,
      issueNumber: task.related.issueNumber,
    }], rig.clock.now());
    const saved = await rig.store.writeRepair(retired, head);
    assert.ok(saved.ok && saved.value.status === "applied");
  }
  const retired = taskRecord(await rig.snapshot());
  const { pr, branch, head } = retired.target;
  assert.ok(pr !== null && branch !== null && head !== null);
  let closes = 0;
  const surface = {
    listPullsByHeadRef: (ref: string) => {
      assert.equal(ref, branch);
      return Promise.resolve([{
        number: pr,
        state: "open",
        merged: false,
        headSha: head,
        headRef: branch,
        baseRef: "main",
        author: "ubiquity-sentinel[bot]",
      }]);
    },
    readIssueOpen: (issue: number) => {
      assert.equal(issue, retired.related.issueNumber);
      return Promise.resolve(true);
    },
    closePull: () => {
      closes++;
      return Promise.resolve(true);
    },
  } as unknown as HostedAutonomyGitHubV1;
  const deps = {
    state: rig.store,
    clock: rig.clock,
    githubFor: () => surface,
  } as unknown as HostedAutonomyDepsV1;
  const recover = () => runHostedRetiredPullPass(deps);
  await recover();
  return { retired, recover, closes: () => closes };
}

for (
  const scenario of [
    "run bounds",
    "cooldown",
    "rollback from checkout busy",
  ] as const
) {
  Deno.test(`review refund recovery: ${scenario} completes once and yields to a peer`, async () => {
    const { rig, record, writes } = await ciFirstRig("review-refund-recovery", {
      checks: {},
    });
    try {
      const { head, snapshot, refund } = await interruptRefund(
        rig,
        scenario === "cooldown",
        scenario === "rollback from checkout busy" ? checkoutProof : undefined,
      );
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
      const saved = await rig.store.writeRepair({
        ...snapshot,
        stateHead: head,
        sequence: snapshot.sequence + 1,
        updatedAt: now,
        work: [...snapshot.work, peer],
      }, head);
      assert.ok(saved.ok && saved.value.status === "applied");

      const beforeRecovery = writes.length;
      const cold = await rig.run();
      assert.notEqual(cold.status, "state_error", JSON.stringify(cold));
      const recovered = await rig.snapshot();
      const cleanup = writes.slice(beforeRecovery).find((draft) =>
        taskRecord(draft).intent === null
      );
      assert.ok(cleanup, "the saved review intent was cleared");
      assert.equal(taskRecord(cleanup).counters.reviewRounds, 1);
      assert.deepEqual(reviewCharges(recovered), [refund]);
      assert.equal(taskRecord(recovered).intent, null);
      assert.equal(taskRecord(recovered).counters.reviewRounds, 1);
      assert.ok(
        taskRecord(recovered, peer.id).target.branch,
        "peer progressed",
      );
      const { pr, head: reviewedHead } = record.target;
      assert.ok(pr !== null && reviewedHead !== null);
      const requests = () =>
        rig.github.reviewRequestIdentities.filter((request) =>
          request.prNumber === pr
        );
      assert.deepEqual(requests(), [], "the cold pass only completed cleanup");

      const retried = await rig.run();
      assert.notEqual(retried.status, "state_error", JSON.stringify(retried));
      assert.deepEqual(requests().map(({ operationKey }) => operationKey), [
        reviewOperationKey(pr, reviewedHead, 2),
      ]);
      const afterRetry = await rig.snapshot();
      assert.equal(taskRecord(afterRetry).counters.reviewRounds, 2);
      const charges = reviewCharges(afterRetry);
      assert.equal(charges.length, 2);
      assert.deepEqual(charges.find(({ id }) => id === refund.id), refund);
      assert.ok(
        charges.some((row) => row.attempt === 2 && row.outcome === "submitted"),
      );
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const reason of ["run bounds", "cooldown", "checkout busy"] as const) {
  Deno.test(`review refund recovery: reopened issue keeps its PR after ${reason}`, async () => {
    const { rig, record, writes } = await ciFirstRig("review-refund-reopened", {
      checks: {},
    });
    try {
      const { snapshot, refund } = await interruptRefund(
        rig,
        reason === "cooldown",
        reason === "checkout busy" ? checkoutProof : undefined,
        false,
        false,
      );
      const beforeRetirement = writes.length;
      const { retired, recover, closes } = await retireAndReopen(rig);
      const reopened = taskRecord(await rig.snapshot());
      assert.equal(reopened.nextStep, "work");
      assert.equal(reopened.retiredPullClosure?.outcome, "reopened");
      assert.deepEqual(reopened.target, record.target);
      assert.equal(retired.intent, null);
      assert.equal(retired.counters.reviewRounds, 1);
      assert.equal(reopened.counters.reviewRounds, 1);
      assert.deepEqual(reviewCharges(await rig.snapshot()), [refund]);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
      assert.deepEqual(await recover(), []);

      if (reason === "cooldown") {
        await rig.run();
        assert.deepEqual(rig.github.reviewRequestIdentities, []);
        assert.equal(taskRecord(await rig.snapshot()).counters.reviewRounds, 1);
        rig.clock.advance(60_001);
      }
      for (let pass = 0; pass < 3; pass++) {
        const result = await rig.run();
        assert.notEqual(result.status, "state_error", JSON.stringify(result));
      }
      const after = await rig.snapshot();
      const { pr, head } = record.target;
      assert.ok(pr !== null && head !== null);
      assert.deepEqual(
        rig.github.reviewRequestIdentities.map(({ operationKey }) =>
          operationKey
        ),
        [reviewOperationKey(pr, head, 2)],
      );
      assert.equal(taskRecord(after).counters.reviewRounds, 2);
      const charges = reviewCharges(after);
      assert.equal(charges.length, 2);
      assert.deepEqual(charges.find(({ id }) => id === refund.id), refund);
      assert.ok(
        charges.some((charge) =>
          charge.id !== refund.id && charge.attempt === 2 &&
          charge.outcome === "submitted" && charge.head === head
        ),
      );
      assert.deepEqual(
        after.reservations.filter(({ purpose }) =>
          purpose !== "review_request"
        ),
        snapshot.reservations.filter(({ purpose }) =>
          purpose !== "review_request"
        ),
      );
      for (const draft of writes.slice(beforeRetirement)) {
        assert.deepEqual(taskRecord(draft).target, record.target);
      }
      assert.equal(closes(), 0);
      assert.ok(!rig.github.calls.includes("createPr"));
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const retired of [false, true]) {
  for (
    const mismatch of [
      "foreign proof",
      "wrong operation key",
      "wrong reservation",
      "wrong head",
    ] as const
  ) {
    Deno.test(`review refund recovery: ${retired ? "retired" : "active"} keeps an intent with a ${mismatch}`, async () => {
      const { rig, record } = await ciFirstRig("review-refund-mismatch", {
        checks: {},
      });
      try {
        const { head, snapshot, refund } = await interruptRefund(
          rig,
          false,
          mismatch === "foreign proof"
            ? () => checkoutProof("another-reservation")
            : undefined,
          mismatch === "foreign proof",
        );
        const { intent } = taskRecord(snapshot);
        assert.ok(intent);
        if (mismatch !== "foreign proof") {
          const { pr, head: reviewedHead } = record.target;
          assert.ok(pr !== null && reviewedHead !== null);
          const now = rig.clock.now();
          const foreignId = `${refund.id}-foreign`;
          const saved = await rig.store.writeRepair({
            ...snapshot,
            stateHead: head,
            sequence: snapshot.sequence + 1,
            updatedAt: now,
            reservations: mismatch === "wrong reservation"
              ? [...snapshot.reservations, {
                ...refund,
                id: foreignId,
                taskId: asWorkItemId("another-task"),
                proofRef: runBoundsProofRef(foreignId),
              }]
              : snapshot.reservations,
            work: [{
              ...taskRecord(snapshot),
              intent: {
                ...intent,
                ...(mismatch === "wrong reservation"
                  ? { requestId: foreignId }
                  : {}),
                ...(mismatch === "wrong operation key"
                  ? { key: reviewOperationKey(pr, reviewedHead, 2) }
                  : {}),
                ...(mismatch === "wrong head"
                  ? { expectedHead: record.target.base }
                  : {}),
              },
              updatedAt: now,
            }],
          }, head);
          assert.ok(saved.ok && saved.value.status === "applied");
        }
        if (retired) {
          const pending = taskRecord(await rig.snapshot()).intent;
          const recovery = await retireAndReopen(rig);
          assert.deepEqual(recovery.retired.intent, pending);
          assert.deepEqual(taskRecord(await rig.snapshot()).intent, pending);
          assert.ok(
            recovery.retired.intent,
            "unproved intent survives retirement",
          );
          assert.equal(recovery.retired.counters.reviewRounds, 0);
          assert.equal(recovery.closes(), 0);
        }
        const before = await rig.snapshot();
        const cold = await rig.run();
        assert.notEqual(cold.status, "state_error", JSON.stringify(cold));
        const after = await rig.snapshot();
        assert.equal(after.sequence, before.sequence);
        assert.deepEqual(taskRecord(after).intent, taskRecord(before).intent);
        assert.deepEqual(
          taskRecord(after).counters,
          taskRecord(before).counters,
        );
        assert.deepEqual(reviewCharges(after), [refund]);
        assert.deepEqual(after.reservations, before.reservations);
        assert.deepEqual(rig.github.observedReviewKeys, []);
        assert.deepEqual(rig.github.reviewRequestIdentities, []);
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
}
