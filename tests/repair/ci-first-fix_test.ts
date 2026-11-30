/**
 * The CI-first fixtures exercise existing PR records as rollback readers
 * encounter them. The review-first fixtures cover untouched worker commits,
 * publication of accepted verdicts, and new reviews after candidate CI fixes.
 * Both use the real repair loop and durable Git state.
 */
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { reviewOperationKey, reviewReceiptId } from "../../src/repair/keys.ts";
import { SHA1, SHA3, T0 } from "../state/helpers.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import {
  check,
  ciFirstRig,
  modelCharges,
  reviewCharges,
  SHA4,
  taskRecord,
} from "./ci-first-rig.ts";
import { ciRig } from "./ci-correction-rig.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

const SHA5 = "5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b" as GitSha;
const CI_FINDING =
  /^Required CI checks failed on this candidate while the same checks passed on its base /;

function red(head: GitSha) {
  return [
    check("validate", head, "failure"),
    check("verify-artifact", head, "skipped"),
  ];
}
const GREEN_BASE = [
  check("validate", SHA1, "success"),
  check("verify-artifact", SHA1, "success"),
];

Deno.test("CI first: red -> CI fix -> green -> one review -> merge", async () => {
  const { rig } = await ciFirstRig("cf-path", {
    checks: { [SHA3]: red(SHA3), [SHA1]: GREEN_BASE },
  });
  try {
    const first = await rig.run();
    assert.equal(first.status, "idle", JSON.stringify(first));
    assert.equal(rig.model.requests.length, 1, "exactly one CI fix session");
    const request = rig.model.requests[0];
    assert.equal(request.checkoutBase, SHA3, "the fix continues the red head");
    assert.equal(request.base, SHA1);
    assert.match(request.reviewFindings?.[0]?.message ?? "", CI_FINDING);
    assert.match(request.reviewFindings![0].message, /validate \(failure\)/);
    let state = await rig.snapshot();
    let work = taskRecord(state);
    assert.equal(work.target.head, SHA4, "the fixed head is current");
    assert.equal(work.nextStep, "review", "the green fixed head is reviewed");
    assert.equal(work.counters.reviewRounds, 1, "the fix spent no round");
    assert.equal(work.counters.retries, 1, "one CI fix charged");
    assert.equal(work.counters.attempts, 2);
    assert.deepEqual(
      rig.github.reviewRequestIdentities.map((r) => r.expectedHead),
      [SHA4],
      "only the green head was ever reviewed",
    );
    const fix = modelCharges(state).filter((row) => row.purpose === "retry");
    assert.equal(fix.length, 1);
    assert.equal(fix[0].attempt, 2);
    assert.equal(fix[0].outcome, "submitted");

    rig.clock.advance(100_000_000 + 1);
    rig.github.completeReview([], rig.clock.now());
    const second = await rig.run();
    assert.equal(second.status, "idle", JSON.stringify(second));
    assert.equal(
      rig.github.calls.filter((call) => call === "merge").length,
      1,
      "the reviewed green head merges",
    );
    state = await rig.snapshot();
    work = taskRecord(state);
    assert.equal(work.nextStep, "delivery");
    assert.equal(work.counters.reviewRounds, 1);
    assert.equal(work.counters.retries, 1);
    assert.equal(reviewCharges(state).length, 1);
  } finally {
    await rig.ctx.cleanup();
  }
});

/** A completed verdict on SHA3 (round one) with one unresolved finding. */
async function verdictWithFinding(severity: "P0" | "P1") {
  return completedReceipt(7, SHA3, SHA1, {
    id: await reviewReceiptId(reviewOperationKey(7, SHA3, 1), SHA3),
    resultId: `${severity.toLowerCase()}-result`,
    findings: [{
      id: "github-review-1-finding-0",
      fingerprint: "e".repeat(64),
      severity,
      path: "src/app.ts",
      message: "the change breaks the documented contract",
      resolutionEvidence: null,
      resolved: false,
    }],
    unresolvedSeverities: [severity],
    submittedAt: T0,
    completedAt: T0 + 1000,
    observedAt: T0 + 1001,
  });
}

Deno.test("CI first: a P0 correction must pass CI before the next review", async () => {
  const rejection = await verdictWithFinding("P0");
  const { rig } = await ciFirstRig("cf-p0-red", {
    reviewRounds: 1,
    reviews: [rejection],
    heads: [SHA4, SHA5],
    checks: { [SHA4]: red(SHA4), [SHA1]: GREEN_BASE },
  });
  try {
    for (let run = 0; run < 3; run++) {
      const outcome = await rig.run();
      assert.equal(outcome.status, "idle", JSON.stringify(outcome));
      if (rig.github.reviewRequestIdentities.length > 0) break;
      rig.clock.advance(5 * 60_000 + 1);
    }
    assert.equal(rig.model.requests.length, 2, "correction, then one CI fix");
    const [correction, fix] = rig.model.requests;
    assert.equal(correction.checkoutBase, SHA3);
    assert.match(correction.reviewFindings?.[0]?.message ?? "", /contract/);
    assert.equal(fix.checkoutBase, SHA4, "the red correction is fixed");
    assert.match(fix.reviewFindings?.[0]?.message ?? "", CI_FINDING);
    const state = await rig.snapshot();
    const work = taskRecord(state);
    assert.equal(work.target.head, SHA5);
    assert.equal(work.nextStep, "review");
    assert.equal(work.counters.reviewRounds, 2, "round 2 is the green head's");
    assert.equal(work.counters.retries, 1, "only the CI fix is a retry");
    assert.deepEqual(
      rig.github.reviewRequestIdentities.map((r) => r.expectedHead),
      [SHA5],
      "the red correction was never reviewed",
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("CI first: an unresolved P1 is no rejection: the reviewed green head merges without a correction", async () => {
  // Owner directive 2026-10-24: only an unresolved P0 blocks. The same verdict
  // with a P1 is a clean current-head review: no correction session, no CI
  // fix, no further review round, and the green head is delivered.
  const verdict = await verdictWithFinding("P1");
  const { rig, charges } = await ciFirstRig("cf-p1-clean", {
    reviewRounds: 1,
    reviews: [verdict],
    heads: [SHA4, SHA5],
    checks: { [SHA4]: red(SHA4), [SHA1]: GREEN_BASE },
  });
  try {
    const outcome = await rig.run();
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    assert.equal(rig.model.requests.length, 0, "no correction for a P1");
    assert.equal(
      rig.github.calls.filter((call) => call === "merge").length,
      1,
      "the P1-reviewed green head merges",
    );
    const state = await rig.snapshot();
    const work = taskRecord(state);
    assert.equal(work.target.head, SHA3, "the reviewed head is delivered");
    assert.equal(work.nextStep, "delivery");
    assert.equal(work.counters.reviewRounds, 1, "no further round");
    assert.equal(work.counters.retries, 0, "no CI fix charged");
    assert.deepEqual(
      rig.github.reviewRequestIdentities,
      [],
      "the head is never re-reviewed",
    );
    assert.deepEqual(state.reservations, charges, "nothing charged");
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("CI first: a fourth CI fix proceeds instead of parking on the spent count", async () => {
  const { rig } = await ciFirstRig("cf-more-than-three", {
    retries: 3,
    attempts: 4,
    heads: [SHA4],
    checks: {
      [SHA3]: red(SHA3),
      [SHA1]: GREEN_BASE,
    },
  });
  try {
    const outcome = await rig.run();
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    const state = await rig.snapshot();
    const work = taskRecord(state);
    assert.equal(work.blocker, null, "the retired cap never parks");
    assert.equal(work.counters.retries, 4, "the fourth fix is charged");
    assert.equal(rig.model.requests.length, 1, "exactly one more fix");
    assert.equal(
      modelCharges(state).length,
      5,
      "1 implementation + the 3 seeded retries + the fourth",
    );
    assert.equal(
      rig.github.calls.includes("requestReview"),
      true,
      "the fixed green head reaches review",
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("CI first: a reviewed head whose CI fixes are spent keeps correcting at the merge gate", async () => {
  const { rig, charges } = await ciRig("cf-merge-exhausted", {
    checks: {
      [SHA3]: [check("validate", SHA3, "failure")],
      [SHA1]: [check("validate", SHA1, "success")],
    },
  });
  try {
    // Three fixes already spent on this record.
    const seeded = await rig.snapshot();
    const head = await rig.store.readRepair();
    assert.ok(head.ok && head.value.status === "found");
    const record = seeded.work[0];
    const written = await rig.store.writeRepair({
      ...seeded,
      stateHead: head.value.head,
      sequence: seeded.sequence + 1,
      work: [{
        ...record,
        counters: { attempts: 4, retries: 3, reviewRounds: 1 },
      }],
    }, head.value.head);
    assert.ok(written.ok && written.value.status === "applied");
    const outcome = await rig.run();
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    assert.equal(rig.model.requests.length, 1, "a fourth fix is admitted");
    const after = await rig.snapshot();
    const blocker = after.work[0].blocker;
    assert.equal(
      (blocker?.message ?? "").startsWith(
        "CI fix attempts exhausted (3 of 3): ",
      ),
      false,
      "the retired cap never parks",
    );
    assert.equal(blocker, null);
    assert.equal(after.work[0].counters.retries, 4);
    assert.equal(after.work[0].counters.reviewRounds, 2);
    assert.equal(after.work[0].nextStep, "review");
    assert.equal(rig.github.calls.includes("merge"), false, "never merged");
    assert.equal(
      after.reservations.length,
      charges.length + 2,
      "the correction retry and its fresh review admission are both charged",
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("CI first: a marked head that turned green is reviewed without a fix or a charge", async () => {
  // The launcher (under a fix runtime) or an earlier run left the CI fix
  // marker; the admission re-reads live CI first and spends nothing.
  const { rig, charges } = await ciFirstRig("cf-marker-green", {
    wait: { reason: "backoff", since: T0, until: T0 },
    checks: {},
  });
  try {
    const outcome = await rig.run();
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    assert.equal(rig.model.requests.length, 0, "no fix for a green head");
    const state = await rig.snapshot();
    const work = taskRecord(state);
    assert.equal(work.nextStep, "review");
    assert.equal(work.counters.retries, 0, "nothing charged as a fix");
    assert.equal(work.counters.reviewRounds, 1);
    assert.deepEqual(
      rig.github.reviewRequestIdentities.map((r) => r.expectedHead),
      [SHA3],
    );
    assert.deepEqual(
      modelCharges(state),
      modelCharges({
        ...state,
        reservations: charges,
      }),
    );
  } finally {
    await rig.ctx.cleanup();
  }
});

Deno.test("CI first: a marked head whose base turned red backs off uncharged", async () => {
  const { rig, charges } = await ciFirstRig("cf-marker-basered", {
    wait: { reason: "backoff", since: T0, until: T0 },
    checks: {
      [SHA3]: red(SHA3),
      [SHA1]: [
        check("validate", SHA1, "failure"),
        check("verify-artifact", SHA1, "success"),
      ],
    },
  });
  try {
    await rig.run();
    assert.equal(rig.model.requests.length, 0);
    const after = await rig.snapshot();
    const work = taskRecord(after);
    assert.equal(work.nextStep, "work");
    assert.equal(work.wait?.reason, "backoff");
    assert.equal(work.wait!.until! - work.wait!.since, 30 * 60_000);
    assert.equal(work.counters.retries, 0);
    assert.deepEqual(after.reservations, charges);
  } finally {
    await rig.ctx.cleanup();
  }
});

for (const ci of ["missing", "never started"] as const) {
  Deno.test(`review first: ${ci} target CI permits exact review and publication but prevents merge`, async () => {
    const rig = await reviewFirstRig("review-first-unavailable-ci");
    try {
      if (ci === "never started") rig.checkNeverStarted(rig.head);
      await rig.runPass();

      const openedAt = rig.events.indexOf(`create:${rig.head}`);
      const acceptedAt = rig.events.indexOf(`ready:${rig.head}`);
      assert.ok(
        openedAt === -1 || (acceptedAt !== -1 && acceptedAt < openedAt),
        "the ready native verdict must precede PR creation",
      );
      const record = taskRecord(await rig.snapshot(), rig.taskId);
      assert.deepEqual(rig.starts.map(({ binding }) => binding), [{
        repository: record.repository,
        taskId: record.id,
        issueNumber: rig.issueNumber,
        taskDigest: rig.taskDigest,
        base: rig.base,
        head: rig.head,
        tree: rig.tree,
        controllerRevision: SHA1,
      }]);
      assert.equal(rig.starts[0].task.digest, rig.taskDigest);
      assert.match(rig.starts[0].diff, /\+First candidate title/);
      assert.deepEqual(rig.starts[0].session.sent, [
        "initialize",
        "thread/start",
        "review/start",
      ]);
      const ready = await rig.readyRow(rig.starts[0].binding);
      assert.ok(ready.ok && ready.value?.phase === "ready");
      assert.equal(
        ready.value.execution.actual.nativeReview?.enteredItemId,
        "entered-1",
      );
      assert.equal(
        ready.value.execution.actual.nativeReview?.exitedItemId,
        "native-result-1",
      );
      const ordered = [
        `ready:${rig.head}`,
        `push:${rig.head}`,
        `create:${rig.head}`,
        `comment:${rig.head}`,
        `comment-read:${rig.head}`,
        `ci:${rig.head}`,
      ];
      const observed = rig.events.filter((event) => ordered.includes(event));
      assert.deepEqual([...new Set(observed)], ordered);
      assert.deepEqual(rig.github.pushes.map(({ sha }) => sha), [rig.head]);
      const pr = [...rig.github.candidatePullRequests.values()].at(0);
      assert.equal(rig.github.candidatePullRequests.size, 1);
      assert.equal(pr?.head, rig.head);
      assert.equal(pr?.body, `Resolves #${rig.issueNumber}`);
      assert.equal(pr?.state, "open");
      assert.equal(rig.github.calls.includes("merge"), false);
      const after = await rig.snapshot();
      assert.equal(taskRecord(after, rig.taskId).wait?.reason, "ci_pending");
      assert.equal(chargedReviews(after).length, 1);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const verdict of ["p0", "unfulfilled"] as const) {
  Deno.test(`review first: ${verdict} starts correction from preserved unpublished head`, async () => {
    const rig = await reviewFirstRig("review-first-rejection", { verdict });
    try {
      await rig.runPass();
      for (
        let pass = 0;
        pass < 3 && rig.github.candidatePullRequests.size === 0;
        pass++
      ) {
        await rig.elapsed();
      }

      assert.equal(rig.model.requests.length, 1);
      assert.equal(rig.model.requests[0].checkoutBase, rig.head);
      assert.equal(rig.model.requests[0].base, rig.base);
      assert.ok(rig.model.requests[0].reviewFindings?.length);
      assert.ok(rig.events.includes(`restore:${rig.head}`));
      assert.deepEqual(
        rig.starts.map(({ binding }) => [binding.head, binding.tree]),
        [
          [rig.head, rig.tree],
          [rig.corrected, rig.correctedTree],
        ],
      );
      assert.deepEqual(rig.github.pushes.map((entry) => entry.sha), [
        rig.corrected,
      ]);
      assert.deepEqual(
        [...rig.github.candidatePullRequests.values()].map((pr) => pr.head),
        [rig.corrected],
      );
      assert.equal(chargedReviews(await rig.snapshot()).length, 2);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("review first: candidate CI failure requires fresh review of the corrected tree", async () => {
  const rig = await reviewFirstRig("review-first-ci-correction");
  try {
    rig.checks.set(rig.base, [check("validate", rig.base, "success")]);
    rig.checks.set(rig.head, [check("validate", rig.head, "failure")]);
    await rig.runPass();
    for (let pass = 0; pass < 3 && rig.starts.length < 2; pass++) {
      await rig.elapsed();
    }

    assert.equal(rig.model.requests.length, 1);
    assert.equal(rig.model.requests[0].checkoutBase, rig.head);
    assert.match(
      rig.model.requests[0].reviewFindings?.[0]?.message ?? "",
      CI_FINDING,
    );
    assert.deepEqual(
      rig.starts.map(({ binding }) => [binding.head, binding.tree]),
      [
        [rig.head, rig.tree],
        [rig.corrected, rig.correctedTree],
      ],
    );
    assert.notEqual(rig.correctedTree, rig.tree);
    const readyAt = rig.events.indexOf(`ready:${rig.corrected}`);
    assert.ok(
      readyAt >= 0 && readyAt < rig.events.indexOf(`push:${rig.corrected}`),
    );
    assert.equal(rig.github.candidatePullRequests.size, 1);
    assert.equal(
      [...rig.github.candidatePullRequests.values()][0]?.head,
      rig.corrected,
    );
    assert.deepEqual(
      rig.github.pushes.map(({ sha, expected }) => [sha, expected]),
      [
        [rig.head, null],
        [rig.corrected, rig.head],
      ],
    );
    assert.equal(chargedReviews(await rig.snapshot()).length, 2);
    assert.equal(rig.github.calls.includes("merge"), false);
  } finally {
    await rig.ctx.cleanup();
  }
});
