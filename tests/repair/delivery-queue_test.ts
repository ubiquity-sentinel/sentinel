/**
 * Per-repository delivery queue (generation 80 integration review, P1): a
 * reviewed record on a moved base refreshes and re-reviews instead of being
 * carried unchecked. Only the record at the front of the line refreshes; the
 * others wait with nothing written or charged. Owner directive 2026-10-30
 * retired the review-round ceiling, so a spent count no longer removes a
 * record from the line.
 */
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import {
  DELIVERY_QUEUE_IDLE_MS,
  DELIVERY_QUEUE_STALL_LIMIT,
  deliveryQueueAhead,
} from "../../src/repair/delivery-queue.ts";
import {
  MAX_REVIEW_ROUNDS,
  REVIEW_ROUND_CEILING_PREFIX,
  reviewRoundsSpent,
  spentReviewedHead,
} from "../../src/repair/review-round-cap.ts";
import {
  releaseRequest,
  REPO,
  reservation,
  SHA1,
  SHA2,
  SHA3,
  T0,
  workRecord,
} from "../state/helpers.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { STEP_LINE_KIND } from "../../src/repair/step-line.ts";
import { check } from "./ci-first-rig.ts";
import { queueRig } from "./delivery-queue-rig.ts";
import { reviewFirstRig } from "./review-first-rig.ts";
import { isEligible as priorIsEligible } from "../fixtures/review-first-prior-selection.ts";

const RECORDS = 5;

Deno.test("delivery queue: five clean records on one moving base all merge without a ceiling park", async () => {
  const rig = await queueRig(RECORDS);
  await rig.drive(40);
  const snapshot = await rig.snapshot();
  const parks = snapshot.work.filter((record) =>
    (record.blocker?.message ?? "").startsWith(REVIEW_ROUND_CEILING_PREFIX)
  ).map((record) => `${record.id}: ${record.blocker!.message}`);
  assert.deepEqual(parks, [], "no record parks at the ceiling");
  assert.deepEqual(
    [...rig.github.merged].sort(),
    rig.records.map((record) => record.target.pr).sort(),
    "every pull request merged",
  );
  for (const record of snapshot.work) {
    const spent = reviewRoundsSpent(snapshot, record);
    assert.ok(spent <= MAX_REVIEW_ROUNDS, `${record.id} spent ${spent}`);
  }
  // Each merge moves the base; every record after the first refreshes at
  // least once. A re-review or a later move may add another bounded refresh,
  // but nothing parks and every pull request lands.
  assert.ok(rig.github.reviewed.length >= RECORDS);
  assert.ok(rig.github.refreshes >= RECORDS - 1);
  const waves = rig.github.reviewed.slice(RECORDS);
  assert.ok(waves.every((review) => review.base !== SHA1));
});

Deno.test("delivery queue: a record waiting its turn writes, charges and refreshes nothing", async () => {
  // 1 is reviewed on the tip (SHA2) and waits for its CI in `delivery`; 2 was
  // reviewed on the old base and would refresh. 2 defers behind 1.
  const rig = await queueRig(2, {
    tip: SHA2,
    shape: ([first, second]) => [
      workRecord(first.id, {
        ...first,
        nextStep: "delivery",
        target: { ...first.target, base: SHA2 },
        wait: { reason: "ci_pending", since: T0, until: T0 + 60 * 60_000 },
        counters: { attempts: 1, retries: 0, reviewRounds: 1 },
      }),
      workRecord(second.id, {
        ...second,
        nextStep: "delivery",
        counters: { attempts: 1, retries: 0, reviewRounds: 1 },
      }),
    ],
  });
  const before = await rig.snapshot();
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await runRepairCycle(rig.deps, {
      deadline: rig.clock.now() + 60 * 60_000,
      stepLimit: 16,
    });
  } finally {
    console.log = original;
  }
  // The hosted step log names why the record deferred, as one closed code.
  const steps = lines.filter((line) => line.includes(STEP_LINE_KIND))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    steps.map((step) => [step.recordId, step.outcome, step.reason]),
    [[rig.records[1].id, "deferred", "delivery_line"]],
  );
  const after = await rig.snapshot();
  assert.deepEqual(after.work, before.work, "no record rewritten");
  assert.deepEqual(after.reservations, before.reservations);
  assert.equal(rig.github.refreshes, 0);
  assert.equal(rig.github.pushes.length, 0);
  assert.equal(rig.github.reviewed.length, 0);
  assert.equal(rig.github.merged.length, 0);
});

// ---- pure policy ----------------------------------------------------------

const TIP = SHA2;
const OLD = SHA1;
/** The policy clock: one second after every seeded record's last write. */
const NOW = T0 + 2000;

/** A reviewed record of REPO with `rounds` review charges in the ledger. */
function reviewed(
  index: number,
  overrides: Record<string, unknown> = {},
): WorkRecordV1 {
  return workRecord(`issue-${index}`, {
    repository: REPO,
    source: { kind: "issue", id: String(index), revision: SHA1 },
    related: { incidentId: null, issueNumber: index },
    target: {
      base: OLD,
      branch: `sentinel/repair/issue-${index}`,
      checkpoint: null,
      head: SHA3,
      pr: 100 + index,
    },
    nextStep: "delivery",
    counters: { attempts: 1, retries: 0, reviewRounds: 1 },
    // The line's order is oldest first (`createdAt`, then id): index order.
    createdAt: T0 + index,
    ...overrides,
  });
}

function snapshotOf(work: WorkRecordV1[], releaseRequests: unknown[] = []) {
  return {
    work,
    reservations: work.flatMap((record) =>
      Array.from(
        { length: record.counters.reviewRounds },
        (_, index) =>
          reservation(`${record.id}-review-${index + 1}`, {
            repository: record.repository,
            taskId: record.id,
            head: SHA3,
            attempt: index + 1,
            purpose: "review_request",
            outcome: "submitted",
            settledAt: T0 + index,
          }),
      )
    ),
    reviews: [],
    releaseRequests,
  } as Parameters<typeof deliveryQueueAhead>[0];
}

const onTip = (index: number, overrides: Record<string, unknown> = {}) =>
  reviewed(index, {
    target: { ...reviewed(index).target, base: TIP },
    ...overrides,
  });

Deno.test("delivery queue: a reviewed record in flight on the tip goes first", () => {
  const me = reviewed(5);
  for (const step of ["work", "review", "delivery"] as const) {
    // Ahead in line (`createdAt`): every in-flight step holds.
    const earlier = onTip(1, { nextStep: step });
    assert.equal(
      deliveryQueueAhead(snapshotOf([me, earlier]), me, TIP, NOW)?.id,
      earlier.id,
      step,
    );
    // Behind it in line: only paid work holds (`landing`, or a review in
    // flight); a younger head merely awaiting its own CI at `work` does not
    // starve an older record with no reviewed head to lose (sentinel
    // 2026-11-13: PRs 387-392 waited more than ten hours behind heads created
    // the same morning).
    const later = onTip(9, { nextStep: step });
    assert.equal(
      deliveryQueueAhead(snapshotOf([me, later]), me, TIP, NOW)?.id ?? null,
      step === "work" ? null : later.id,
      step,
    );
  }
  // Alone, or behind nobody, it refreshes.
  assert.equal(deliveryQueueAhead(snapshotOf([me]), me, TIP, NOW), null);
});

Deno.test("delivery queue: the oldest record on a moved base refreshes first", () => {
  const first = reviewed(1);
  const second = reviewed(2);
  const snapshot = snapshotOf([second, first]);
  assert.equal(deliveryQueueAhead(snapshot, first, TIP, NOW), null);
  assert.equal(deliveryQueueAhead(snapshot, second, TIP, NOW)?.id, first.id);
  // A refresh already in flight holds every record behind it in line; it no
  // longer holds one ahead of it that has no reviewed head to lose, so a
  // younger refresh cannot take the tip on every pass.
  const refreshIntent = (index: number) => ({
    kind: "base_refresh" as const,
    key: `base_refresh:${100 + index}:${SHA3}:${TIP}`,
    startedAt: T0,
    branch: `sentinel/repair/issue-${index}`,
    expectedHead: SHA3,
    observedBase: TIP,
    pr: 100 + index,
    requestId: null,
    resultId: null,
  });
  const refreshing = reviewed(9, { intent: refreshIntent(9) });
  assert.equal(
    deliveryQueueAhead(snapshotOf([first, refreshing]), first, TIP, NOW),
    null,
  );
  const earlierRefresh = reviewed(1, { intent: refreshIntent(1) });
  assert.equal(
    deliveryQueueAhead(snapshotOf([earlierRefresh, second]), second, TIP, NOW)
      ?.id,
    earlierRefresh.id,
    "a younger record still waits behind the refresh in flight",
  );
});

Deno.test("delivery queue: records that cannot take the tip hold nobody", () => {
  const me = reviewed(5);
  const holders: [string, WorkRecordV1, unknown[]][] = [
    [
      "never reviewed",
      onTip(1, { counters: { attempts: 1, retries: 0, reviewRounds: 0 } }),
      [],
    ],
    [
      "blocked",
      onTip(1, {
        nextStep: "blocked",
        blocker: { kind: "other", message: "x", since: T0 },
      }),
      [],
    ],
    ["done", onTip(1, { nextStep: "done" }), []],
    ["no PR", onTip(1, { target: { ...onTip(1).target, pr: null } }), []],
    [
      "not an issue task",
      onTip(1, {
        source: { kind: "incident", id: "i-1", revision: SHA1 },
        related: { incidentId: "i-1", issueNumber: null },
        fingerprint: "f".repeat(64),
      }),
      [],
    ],
    [
      "idle: nothing written for two hours",
      onTip(1, {
        createdAt: NOW - DELIVERY_QUEUE_IDLE_MS - 1,
        updatedAt: NOW - DELIVERY_QUEUE_IDLE_MS,
      }),
      [],
    ],
    [
      "stalled",
      onTip(1, {
        counters: {
          attempts: 1,
          retries: 0,
          reviewRounds: 1,
          stalled: DELIVERY_QUEUE_STALL_LIMIT,
        },
      }),
      [],
    ],
    ["already merged", onTip(1), [
      releaseRequest("merged-1", {
        target: { repository: REPO, environment: "production" },
        revision: SHA2,
        source: {
          pullRequest: 101,
          reviewRequestId: "r",
          reviewReceiptId: null,
          head: SHA3,
          base: TIP,
        },
      }),
    ]],
    [
      "another repository",
      onTip(1, {
        repository: { ...REPO, installationId: 8 },
      }),
      [],
    ],
  ];
  for (const [label, other, releases] of holders) {
    assert.equal(
      deliveryQueueAhead(snapshotOf([me, other], releases), me, TIP, NOW),
      null,
      label,
    );
  }
  // A spent count is accounting only: a record at work on the tip and a
  // record reviewed on a moved base both still take their turn in the line.
  for (
    const [label, other] of [
      [
        "at work on the tip past the old ceiling",
        onTip(1, {
          nextStep: "work",
          counters: {
            attempts: 1,
            retries: 0,
            reviewRounds: MAX_REVIEW_ROUNDS,
          },
        }),
      ],
      [
        "past the old ceiling on a moved base",
        reviewed(1, {
          counters: {
            attempts: 1,
            retries: 0,
            reviewRounds: MAX_REVIEW_ROUNDS,
          },
        }),
      ],
    ] as const
  ) {
    assert.equal(
      deliveryQueueAhead(snapshotOf([me, other]), me, TIP, NOW)?.id,
      other.id,
      label,
    );
  }
  // A spent record reviewed on the tip and waiting to merge still goes first.
  const spentOnTip = onTip(1, {
    counters: { attempts: 1, retries: 0, reviewRounds: MAX_REVIEW_ROUNDS },
  });
  assert.equal(
    deliveryQueueAhead(snapshotOf([me, spentOnTip]), me, TIP, NOW)?.id,
    spentOnTip.id,
  );
  // A younger record on a moved base waits behind this one.
  assert.equal(
    deliveryQueueAhead(snapshotOf([me, reviewed(8)]), me, TIP as GitSha, NOW),
    null,
  );
});

Deno.test("delivery queue: an owner-landing record on the tip holds nobody", () => {
  const me = reviewed(5);
  const waiting = onTip(9, {
    wait: { reason: "manual", since: T0, until: NOW + 900_000 },
  });
  assert.equal(
    deliveryQueueAhead(snapshotOf([me, waiting]), me, TIP, NOW)?.id,
    waiting.id,
    "the same record without the flag holds the line",
  );
  const owner = {
    ...waiting,
    ownerLanding: { paths: ["src/auth/"], since: T0 },
  };
  assert.equal(deliveryQueueAhead(snapshotOf([me, owner]), me, TIP, NOW), null);
});

Deno.test("review first: a moved base requires fresh exact-head review even after historical spent rounds", async () => {
  const rig = await reviewFirstRig("review-first-base-window", {
    moveBaseBeforePublication: true,
    priorReviewRounds: MAX_REVIEW_ROUNDS,
  });
  try {
    await rig.runPass();
    for (let pass = 0; pass < 3 && !rig.refreshes.length; pass++) {
      await rig.elapsed();
    }
    assert.equal(rig.starts[0].binding.base, rig.base);
    assert.equal(rig.starts[0].binding.head, rig.head);
    assert.equal(rig.github.candidatePullRequests.size, 1);
    const pr = [...rig.github.candidatePullRequests.values()][0];
    const moved = await rig.snapshot();
    assert.equal(spentReviewedHead(moved, moved.work[0]), true);
    assert.equal(rig.refreshes[0]?.expectedBase, rig.movedBase);
    assert.equal(rig.refreshes[0]?.expectedHead, rig.head);
    assert.deepEqual(
      rig.events.filter((event) =>
        [`create:${rig.head}`, `refresh:${rig.head}`].includes(event)
      ),
      [
        `create:${rig.head}`,
        `refresh:${rig.head}`,
      ],
    );

    assert.equal(rig.github.calls.includes("merge"), false);
    // The existing PR-bound refresh path still applies its existing CI gate.
    rig.checks.set(rig.movedBase, [check("ci", rig.movedBase, "success")]);
    rig.checks.set(rig.refreshed, [check("ci", rig.refreshed, "success")]);
    for (
      let pass = 0;
      pass < 3 &&
      !rig.starts.some(({ binding }) => binding.head === rig.refreshed) &&
      !rig.github.reviewRequestIdentities.some(({ expectedHead }) =>
        expectedHead === rig.refreshed
      );
      pass++
    ) {
      await rig.elapsed();
    }
    const refreshedNative = rig.starts.find(({ binding }) =>
      binding.head === rig.refreshed
    );
    if (refreshedNative === undefined) {
      const oldLane = rig.github.reviewRequestIdentities.find((
        { expectedHead },
      ) => expectedHead === rig.refreshed);
      assert.equal(oldLane?.prNumber, pr.number);
      assert.equal(rig.github.calls.includes("merge"), false);
    } else {
      assert.equal(refreshedNative.binding.base, rig.movedBase);
      assert.equal(refreshedNative.binding.tree, rig.refreshedTree);
    }
    assert.equal(rig.github.candidatePullRequests.size, 1);
    const state = await rig.snapshot();
    assert.equal(state.work[0].target.pr, pr.number);
    assert.equal(state.work[0].target.base, rig.movedBase);
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("review first: an ambiguous preservation acknowledgement cannot advance to publish or review", async () => {
  const rig = await reviewFirstRig("review-first-preservation-ack", {
    startFromTask: true,
    losePreservationAcknowledgement: true,
  });
  try {
    await rig.runPass();
    const before = await rig.snapshot();
    assert.equal(before.work[0].target.candidateState?.preserved, null);
    assert.equal(before.work[0].intent?.kind, "candidate_preservation");
    assert.equal(
      priorIsEligible(
        before.work[0],
        before,
        rig.clock.now() + 6 * 60 * 60_000,
      ),
      false,
    );
    assert.equal(rig.starts.length, 0);
    assert.equal(rig.github.pushes.length, 0);
    assert.equal(rig.github.candidatePullRequests.size, 0);

    await rig.elapsed();
    const after = await rig.snapshot();
    assert.equal(
      after.work[0].target.candidateState?.preserved?.head,
      rig.head,
    );
    assert.equal(rig.starts.length, 1);
    const preserved = rig.github.preservationRequests;
    assert.equal(preserved.length, 2);
    assert.deepEqual(preserved[0], preserved[1]);
    assert.equal(
      after.reservations.filter(({ purpose, outcome }) =>
        purpose === "implementation" && outcome === "submitted"
      ).length,
      1,
    );
    const readyAt = rig.events.indexOf(`ready:${rig.head}`);
    assert.ok(
      readyAt >= 0 && readyAt < rig.events.indexOf(`create:${rig.head}`),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});
