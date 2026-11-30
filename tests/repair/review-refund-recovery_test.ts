import assert from "node:assert/strict";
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
  if (cooldown) rig.clock.advance(60_000);
  return { head, snapshot, refund };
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

for (const mismatch of ["foreign proof", "wrong operation key"] as const) {
  Deno.test(`review refund recovery: keeps an intent with a ${mismatch}`, async () => {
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
      if (mismatch === "wrong operation key") {
        const { pr, head: reviewedHead } = record.target;
        assert.ok(pr !== null && reviewedHead !== null);
        const now = rig.clock.now();
        const saved = await rig.store.writeRepair({
          ...snapshot,
          stateHead: head,
          sequence: snapshot.sequence + 1,
          updatedAt: now,
          work: [{
            ...taskRecord(snapshot),
            intent: {
              ...intent,
              key: reviewOperationKey(pr, reviewedHead, 2),
            },
            updatedAt: now,
          }],
        }, head);
        assert.ok(saved.ok && saved.value.status === "applied");
      }
      const before = await rig.snapshot();
      const cold = await rig.run();
      assert.notEqual(cold.status, "state_error", JSON.stringify(cold));
      const after = await rig.snapshot();
      assert.equal(after.sequence, before.sequence);
      assert.deepEqual(taskRecord(after).intent, taskRecord(before).intent);
      assert.deepEqual(taskRecord(after).counters, taskRecord(before).counters);
      assert.deepEqual(reviewCharges(after), [refund]);
      assert.deepEqual(rig.github.observedReviewKeys, []);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}
