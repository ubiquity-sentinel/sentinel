import assert from "node:assert/strict";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { CI_PRE_REVIEW_PENDING_PREFIX } from "../../src/repair/ci-first-policy.ts";
import { humanMergeProvenanceRef } from "../../src/repair/human-merge.ts";
import {
  holdIssueCandidate,
  isIssueCandidateHeld,
} from "../../src/repair/issue-candidate-markers.ts";
import {
  implementationIntentKey,
  reviewOperationKey,
} from "../../src/repair/keys.ts";
import {
  bypassLegacyReviewFirstCi,
  isReviewFirstMigrated,
} from "../../src/repair/loop-review-first-migration.ts";
import { observeReview } from "../../src/repair/loop-review-observation.ts";
import { requestReviewFor } from "../../src/repair/loop-review-request.ts";
import { REPO, reservation, SHA1, SHA2, SHA3, T0 } from "../state/helpers.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import { seededSnapshot } from "./loop-rig.ts";
import {
  BRANCH,
  EXISTING_EVIDENCE,
  intentFor,
  PR,
  PRODUCER,
  pull,
  setup,
  TASK,
  UNAVAILABLE,
} from "./review-first-migration-fixture.ts";

Deno.test("migration claims a legacy open PR once and admits its missing PR-bound review before CI", async () => {
  const rig = await setup();
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  const migrated = rig.current();
  assert.equal(rig.state.repairWrites, 1);
  assert.equal(migrated.target.pr, PR);
  assert.equal(migrated.wait, null);
  assert.equal(migrated.intent, null);
  assert.deepEqual(migrated.counters, rig.record.counters);
  assert.equal(isReviewFirstMigrated(migrated), true);
  assert.equal(bypassLegacyReviewFirstCi(migrated), true);
  const counted = {
    ...migrated,
    counters: { ...migrated.counters, reviewRounds: 1 },
  };
  assert.equal(bypassLegacyReviewFirstCi(counted), false);
  const unsent = reservation("legacy-unsent", {
    repository: REPO,
    taskId: TASK,
    head: SHA3,
    purpose: "review_request",
    attempt: 1,
    outcome: "confirmed_not_submitted",
    settledAt: T0 + 2000,
    proofRef: "artifact:review-proof/never-submitted",
  });
  assert.equal(
    bypassLegacyReviewFirstCi(
      counted,
      seededSnapshot([counted], { reservations: [unsent] }),
    ),
    true,
  );
  assert.equal(
    bypassLegacyReviewFirstCi({
      ...migrated,
      target: { ...migrated.target, pr: PR + 1 },
    }),
    false,
  );
  assert.equal(
    bypassLegacyReviewFirstCi({
      ...migrated,
      target: { ...migrated.target, head: SHA2 },
    }),
    false,
  );
  assert.equal(await rig.migrate(), null);
  assert.equal(rig.state.repairWrites, 1);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);

  const requested = await requestReviewFor(
    rig.deps,
    rig.context(),
    migrated,
    PR,
  );
  assert.equal(requested.kind, "progress");
  assert.deepEqual(rig.github.reviewRequestIdentities, [{
    operationKey: reviewOperationKey(PR, SHA3),
    prNumber: PR,
    expectedHead: SHA3,
  }]);
  assert.equal(rig.state.repair!.reservations.length, 1);
  assert.equal(rig.current().counters.reviewRounds, 1);
  assert.equal(rig.github.pushes.length, 0);
  assert.equal(rig.github.calls.includes("createPr"), false);
});

Deno.test("the prior publisher can identify a known issue PR but cannot authorize an orphan adoption", async () => {
  const historical = pull({ author: "github-actions[bot]" });
  const known = await setup({ pull: historical });
  assert.equal((await known.migrate())?.kind, "progress");
  assert.equal(known.current().target.pr, PR);
  const orphan = await setup({
    pull: historical,
    pr: null,
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
  });
  assert.equal((await orphan.migrate())?.kind, "deferred");
  assert.equal(orphan.current().target.pr, null);
});

Deno.test("migration rechecks durable ownership for a park, a lost create and a stale unavailable row", async (t) => {
  await t.step("six-hour park", async () => {
    const rig = await setup({
      step: "blocked",
      blocker: {
        kind: "other",
        message: CI_PRE_REVIEW_PENDING_PREFIX + "validate",
        since: T0,
      },
      wait: null,
    });
    assert.deepEqual(await rig.migrate(), { kind: "progress" });
    assert.equal(rig.current().nextStep, "work");
    assert.equal(rig.current().blocker, null);
    assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  });
  await t.step(
    "lost create adopted at the real numbered PR after exact readback",
    async () => {
      const rig = await setup({
        pr: null,
        intent: intentFor("pull_request"),
        wait: UNAVAILABLE,
        baseTip: SHA2,
        pull: pull({ base: SHA2 }),
      });
      assert.deepEqual(await rig.migrate(), { kind: "progress" });
      assert.equal(rig.current().target.pr, PR);
      assert.equal(rig.current().intent, null);
      assert.equal(rig.current().wait, null);
      assert.equal(rig.current().target.base, SHA1);
      assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
      assert.ok(rig.github.calls.includes(`findPr:${BRANCH}`));
      assert.ok(rig.github.calls.includes(`readPr:${PR}`));
      assert.equal(rig.github.calls.includes("createPr"), false);
    },
  );
  await t.step(
    "unapplied corrective push keeps the actual published predecessor",
    async () => {
      const rig = await setup({
        intent: intentFor("push"),
        wait: UNAVAILABLE,
        pull: pull({ head: SHA2 }),
        branch: SHA2,
        publishedHead: SHA2,
      });
      assert.deepEqual(await rig.migrate(), { kind: "progress" });
      assert.equal(rig.current().target.pr, PR);
      assert.equal(rig.current().target.head, SHA3);
      assert.equal(rig.current().target.candidateState?.publishedHead, SHA2);
      assert.equal(rig.current().intent, null);
      assert.equal(isIssueCandidateHeld(rig.current()), true);
      assert.equal(bypassLegacyReviewFirstCi(rig.current()), false);
      assert.equal(rig.github.pushes.length, 0);
    },
  );
  await t.step(
    "an unrelated wait and an ordinary numbered PR keep their handlers",
    async () => {
      const pushed = await setup({
        pr: null,
        pull: null,
        intent: intentFor("push"),
        wait: { ...UNAVAILABLE, reason: "backoff" },
      });
      assert.equal(await pushed.migrate(), null);
      assert.deepEqual(pushed.current(), pushed.record);
      assert.equal(pushed.github.calls.length, 0);

      const opened = await setup({ wait: null });
      assert.equal(await opened.migrate(), null);
      assert.deepEqual(opened.current(), opened.record);
      assert.equal(opened.github.calls.length, 0);
    },
  );
  await t.step(
    "stale unavailable without an intent stays in ordinary work",
    async () => {
      const rig = await setup({ wait: UNAVAILABLE });
      assert.equal(await rig.migrate(), null);
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(rig.github.calls.length, 0);
    },
  );
});

Deno.test("migration resumes a rollback-acknowledged successor only with its original marker and predecessor", async (t) => {
  const producer = reservation(PRODUCER, {
    repository: REPO,
    taskId: TASK,
    purpose: "retry",
    head: SHA1,
    attempt: 3,
    outcome: "submitted",
    settledAt: T0 + 1000,
  });

  for (
    const { name, marker, branch, charge, expectHeld } of [
      {
        name: "exact prior acknowledgment",
        marker: true,
        branch: SHA2,
        charge: true,
        expectHeld: true,
      },
      {
        name: "missing preservation marker",
        marker: false,
        branch: SHA2,
        charge: true,
        expectHeld: false,
      },
      {
        name: "missing producing reservation",
        marker: true,
        branch: SHA2,
        charge: false,
        expectHeld: false,
      },
      {
        name: "live branch differs from predecessor",
        marker: true,
        branch: SHA1,
        charge: true,
        expectHeld: false,
      },
    ]
  ) {
    await t.step(name, async () => {
      const reservations = charge ? [producer] : [];
      const rig = await setup({
        wait: null,
        pull: pull({ head: SHA2 }),
        branch,
        publishedHead: SHA2,
        reservations,
      });
      const prior = holdIssueCandidate({
        ...rig.record,
        target: {
          ...rig.record.target,
          candidateState: { preserved: null, publishedHead: SHA2 },
        },
        intent: {
          kind: "candidate_preservation",
          key: implementationIntentKey(PRODUCER),
          startedAt: T0,
          branch: rig.ref,
          expectedHead: SHA3,
          observedBase: SHA1,
          pr: null,
          requestId: PRODUCER,
          resultId: null,
        },
      }, T0);
      const acknowledged = marker
        ? { ...rig.record, evidence: prior.evidence }
        : rig.record;
      rig.state.repair = seededSnapshot([acknowledged], { reservations });
      assert.equal(
        (await rig.migrate())?.kind,
        expectHeld ? "progress" : marker ? "deferred" : undefined,
      );
      assert.equal(isIssueCandidateHeld(rig.current()), expectHeld);
      if (!expectHeld) assert.deepEqual(rig.current(), acknowledged);
      assert.deepEqual(rig.current().target, acknowledged.target);
      assert.deepEqual(rig.current().counters, acknowledged.counters);
      assert.deepEqual(rig.state.repair!.reservations, reservations);
      assert.equal(rig.state.repairWrites, expectHeld ? 1 : 0);
      assert.deepEqual(rig.github.pushes, []);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
    });
  }
});

Deno.test("migration observes a human merge even after its branch disappeared", async () => {
  const rig = await setup({
    pr: null,
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
    branch: null,
    pull: pull({ state: "merged", mergeSha: SHA2, mergedBy: "octocat" }),
  });
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().nextStep, "done");
  assert.equal(rig.current().target.pr, PR);
  assert.deepEqual(rig.current().evidence, [
    EXISTING_EVIDENCE,
    humanMergeProvenanceRef(PR, SHA3, SHA2, "octocat"),
  ]);
  assert.deepEqual(rig.state.repair!.reviews, []);
  assert.deepEqual(rig.state.repair!.reservations, []);
  assert.equal(
    rig.state.repair!.releaseRequests[0]?.source.reviewReceiptId,
    null,
  );
  assert.equal(rig.state.repair!.releaseRequests[0]?.revision, SHA2);
  assert.equal(rig.github.calls.includes("requestReview"), false);
  assert.equal(rig.github.calls.includes("createPr"), false);
  assert.equal(rig.github.calls.includes("merge"), false);
});

Deno.test("migration retires an exact closed-unmerged publication without writing GitHub", async () => {
  const rig = await setup({ pull: pull({ state: "closed" }) });
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().target.pr, null);
  assert.equal(rig.current().target.retiredOwnPr, PR);
  assert.equal(rig.current().target.head, SHA3);
  assert.equal(rig.current().nextStep, "work");
  assert.equal(isIssueCandidateHeld(rig.current()), true);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), false);
  assert.deepEqual(rig.github.pushes, []);
  assert.equal(rig.github.calls.includes("createPr"), false);
  assert.equal(rig.github.calls.includes("requestReview"), false);
});

Deno.test("migration leaves descriptorless pending reviews and reviewed deliveries alone", async (t) => {
  const charge = reservation("legacy-review-charge", {
    repository: REPO,
    taskId: TASK,
    head: SHA3,
    attempt: 1,
    purpose: "review_request",
    outcome: "reserved",
    settledAt: null,
  });
  const wait = {
    reason: "review_pending",
    since: T0,
    until: T0 + 60_000,
  } as const;
  await t.step(
    "ordinary observer resumes its original pending journal",
    async () => {
      const rig = await setup({
        descriptorless: true,
        step: "review",
        intent: intentFor("review_request"),
        reservations: [charge],
        wait,
      });
      rig.github.restore = () =>
        Promise.resolve(portError("unavailable", "local objects gone"));
      assert.equal(await rig.migrate(), null);
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(rig.github.calls.length, 0);
      rig.github.releasedHead = SHA3;
      const observed = await observeReview(
        rig.deps,
        rig.context(),
        rig.current(),
      );
      assert.equal(observed.kind, "progress");
      assert.deepEqual(rig.github.observedReviewKeys, [
        reviewOperationKey(PR, SHA3),
      ]);
      assert.deepEqual(rig.state.repair!.reservations, [charge]);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
    },
  );
  await t.step(
    "reviewed delivery retains its receipt and CI wait",
    async () => {
      const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
      const rig = await setup({
        descriptorless: true,
        step: "delivery",
        reviews: [receipt],
        rounds: 1,
      });
      assert.equal(await rig.migrate(), null);
      assert.deepEqual(rig.current(), rig.record);
      assert.deepEqual(rig.state.repair!.reviews, [receipt]);
      assert.equal(rig.github.calls.length, 0);
    },
  );
});

Deno.test("migration never restores an unpublished candidate from a native commit read", async () => {
  const rig = await setup({
    descriptorless: true,
    pr: null,
    pull: null,
    publishedHead: null,
    wait: UNAVAILABLE,
    intent: intentFor("push"),
  });
  rig.github.restore = () =>
    Promise.resolve(portError("unavailable", "local objects gone"));
  assert.equal((await rig.migrate())?.kind, "deferred");
  assert.deepEqual(rig.current(), rig.record);
  assert.deepEqual(rig.github.treeReads, []);
  assert.equal(rig.state.repairWrites, 0);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});

Deno.test("migration holds unowned, drifted or unreadable legacy custody without writes", async (t) => {
  for (
    const [name, options] of [
      ["foreign author", { pull: pull({ author: "octocat" }) }],
      ["wrong source issue", { pull: pull({ body: "Resolves #2" }) }],
      ["head drift", { pull: pull({ head: SHA2 }) }],
      ["branch drift", { branch: SHA2 }],
      ["missing numbered PR", { pull: null }],
      ["legacy object restore unavailable", { preserve: false }],
      ["unbound lost publication collection", {
        pr: null,
        intent: intentFor("pull_request"),
        wait: UNAVAILABLE,
      }],
    ] as const
  ) {
    await t.step(name, async () => {
      const rig = await setup(options);
      if (name === "legacy object restore unavailable") {
        rig.github.restore = () =>
          Promise.resolve(portError("unavailable", "fixture unreadable"));
      } else if (name === "unbound lost publication collection") {
        rig.github.findPullRequestByHeadRef = () =>
          Promise.resolve(portError("conflict", "ambiguous publication"));
      }
      assert.equal((await rig.migrate())?.kind, "deferred");
      assert.equal(rig.state.repairWrites, 0);
      assert.deepEqual(rig.current(), rig.record);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
      assert.deepEqual(rig.github.pushes, []);
    });
  }
});

Deno.test("migration loses a stale observation CAS without overwriting a writer or granting review", async () => {
  const rig = await setup();
  rig.github.restore = () => {
    rig.state.repairHead = SHA2;
    return Promise.resolve(portOk(undefined));
  };
  assert.equal((await rig.migrate())?.kind, "deferred");
  assert.equal(rig.state.repairWrites, 0);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), false);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});
