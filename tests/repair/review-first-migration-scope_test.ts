import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  type IncompleteOperationV1,
  parseWorkRecordV1,
} from "../../src/contracts/work-record.ts";
import { CI_PRE_REVIEW_PENDING_PREFIX } from "../../src/repair/ci-first-policy.ts";
import { isIssueCandidateMode } from "../../src/repair/issue-candidate-markers.ts";
import {
  baseRefreshIntentKey,
  reviewOperationKey,
  reviewReceiptId,
} from "../../src/repair/keys.ts";
import { runRepairCycle } from "../../src/repair/loop-cycle.ts";
import {
  bypassLegacyReviewFirstCi,
  isReviewFirstMigrated,
  needsReviewFirstMigration,
} from "../../src/repair/loop-review-first-migration.ts";
import { requestReviewFor } from "../../src/repair/loop-review-request.ts";
import { classifyReviewFirstMigration } from "../../src/repair/review-first-migration-classification.ts";
import {
  releaseRequest,
  REPO,
  SHA1,
  SHA2,
  SHA3,
  T0,
} from "../state/helpers.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import { seededSnapshot } from "./loop-rig.ts";
import {
  APP,
  BRANCH,
  intentFor,
  PR,
  pull,
  setup,
  UNAVAILABLE,
} from "./review-first-migration-fixture.ts";

Deno.test("migration correction leaves a landed delivery with its ordinary release handler", async () => {
  const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
  const rig = await setup({
    step: "delivery",
    wait: UNAVAILABLE,
    rounds: 1,
    reviews: [receipt],
    pull: pull({ state: "merged", mergeSha: SHA2, mergedBy: APP }),
  });
  const request = releaseRequest("exact-recorded-release", {
    target: { repository: REPO, environment: "production" },
    revision: SHA2,
    source: {
      pullRequest: PR,
      reviewRequestId: receipt.requestId,
      reviewReceiptId: receipt.id,
      head: SHA3,
      base: SHA1,
    },
  });
  rig.state.repair = seededSnapshot([rig.record], {
    reviews: [receipt],
    releaseRequests: [request],
  });
  assert.deepEqual(classifyReviewFirstMigration(rig.current()), {
    decision: "leave",
    reason: "ordinary_delivery",
  });
  const readRelease = rig.state.readRelease.bind(rig.state);
  let releaseReads = 0;
  rig.state.readRelease = () => {
    releaseReads++;
    return readRelease();
  };
  const result = await runRepairCycle(rig.deps, {
    stepLimit: 1,
    deadline: T0 + 7_000_000,
  });
  assert.equal(result.status, "step_limit", JSON.stringify(result));
  assert.ok(releaseReads > 0);
  assert.deepEqual(rig.state.repair!.releaseRequests, [request]);
  assert.equal(rig.github.restoreCalls.length, 0);
  assert.equal(isReviewFirstMigrated(rig.current()), false);
});

Deno.test("migration correction admits an advanced branch with the same old PR base snapshot", async () => {
  const rig = await setup({ baseTip: SHA2 });
  Object.assign(rig.github, {
    readCommitAncestry: (ancestor: GitSha, descendant: GitSha) =>
      Promise.resolve(portOk(ancestor === SHA1 && descendant === SHA2)),
  });
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().target.base, SHA1);
  assert.equal(rig.current().target.pr, PR);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  const refresh = await requestReviewFor(
    rig.deps,
    rig.context(),
    rig.current(),
    PR,
  );
  assert.equal(refresh.kind, "progress");
  assert.equal(rig.current().intent?.kind, "base_refresh");
  assert.equal(rig.current().intent?.observedBase, SHA2);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});

Deno.test("migration correction restarts an authenticated closed PR with a deleted branch", async () => {
  const rig = await setup({ branch: null, pull: pull({ state: "closed" }) });
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().nextStep, "work");
  assert.equal(rig.current().target.head, null);
  assert.equal(rig.current().target.pr, null);
  assert.deepEqual(rig.current().counters, rig.record.counters);
  assert.deepEqual(rig.github.pushes, []);
});

Deno.test("migration correction retires an absent source after an exact negative publication lookup", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
  });
  rig.github.readIssue = () => Promise.resolve(portOk(null));
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().nextStep, "blocked");
  assert.equal(rig.current().intent, null);
  assert.equal(rig.current().target.pr, null);
  assert.deepEqual(rig.current().counters, rig.record.counters);
  assert.deepEqual(rig.github.pushes, []);
});

Deno.test("migration correction releases an exact previously migrated legacy CI park on roll-forward", async () => {
  const rig = await setup();
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  const marked = rig.current();
  rig.state.repair = {
    ...rig.state.repair!,
    work: [{
      ...marked,
      nextStep: "blocked",
      blocker: {
        kind: "other",
        message: CI_PRE_REVIEW_PENDING_PREFIX + "validation",
        since: rig.deps.clock.now(),
      },
    }],
  };
  assert.equal(needsReviewFirstMigration(rig.current()), true);
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().nextStep, "work");
  assert.equal(rig.current().target.pr, PR);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  assert.deepEqual(rig.current().evidence, marked.evidence);
  assert.deepEqual(rig.current().counters, marked.counters);
  const review = await requestReviewFor(
    rig.deps,
    rig.context(),
    rig.current(),
    PR,
  );
  assert.equal(review.kind, "progress");
  assert.equal(rig.github.reviewRequestIdentities.length, 1);
  assert.equal(rig.github.reviewRequestIdentities[0]?.prNumber, PR);
});

Deno.test("migration correction leaves timed owner landing to its ordinary handler", async () => {
  const receipt = completedReceipt(PR, SHA3, SHA1, {
    repository: REPO,
    id: await reviewReceiptId(reviewOperationKey(PR, SHA3), SHA3),
  });
  const rig = await setup({
    step: "delivery",
    wait: { ...UNAVAILABLE, reason: "manual" },
    rounds: 1,
    reviews: [receipt],
  });
  rig.github.readChecks = (head) =>
    Promise.resolve(portOk({
      head,
      checks: [{
        name: "validation",
        app: "github-actions",
        status: "completed" as const,
        conclusion: "success" as const,
        head,
        startedAt: T0,
        completedAt: T0 + 1,
      }],
    }));
  const ownerLanding = { paths: ["src/protected.ts"], since: T0 };
  const record = { ...rig.record, ownerLanding };
  rig.state.repair = seededSnapshot([record], { reviews: [receipt] });
  assert.deepEqual(classifyReviewFirstMigration(record), {
    decision: "leave",
    reason: "ordinary_delivery",
  });
  assert.equal(await rig.migrate(), null);
  assert.equal(rig.github.calls.length, 0);
  const stepped = await runRepairCycle(rig.deps, {
    stepLimit: 1,
    deadline: T0 + 7_000_000,
  });
  assert.equal(stepped.status, "step_limit", JSON.stringify(stepped));
  assert.ok(rig.github.calls.includes(`readPr:${PR}`));
  assert.deepEqual(rig.current().ownerLanding, ownerLanding);
  assert.equal(rig.current().wait?.reason, "manual");
  assert.equal(isReviewFirstMigrated(rig.current()), false);
  assert.equal(rig.github.calls.includes("merge"), false);
});

Deno.test("migration correction leaves an already pushed base refresh to its saved intent", async () => {
  const refreshedHead = "e".repeat(40) as GitSha;
  const intent: IncompleteOperationV1 = {
    ...intentFor("review_request"),
    kind: "base_refresh",
    key: baseRefreshIntentKey(PR, SHA3, SHA2),
    observedBase: SHA2,
    requestId: null,
    resultId: refreshedHead,
  };
  const rig = await setup({
    step: "delivery",
    intent,
    wait: UNAVAILABLE,
    rounds: 1,
    baseTip: SHA2,
    branch: refreshedHead,
    pull: pull({ base: SHA2, head: refreshedHead }),
  });
  assert.deepEqual(classifyReviewFirstMigration(rig.current()), {
    decision: "leave",
    reason: "ordinary_delivery",
  });
  assert.equal(await rig.migrate(), null);
  assert.equal(rig.github.calls.length, 0);
  let prepared = 0;
  rig.github.prepareBaseRefresh = (request) => {
    prepared++;
    assert.equal(request.expectedHead, SHA3);
    assert.equal(request.preparedHead, refreshedHead);
    return Promise.resolve(portOk(refreshedHead));
  };
  rig.github.preserveCandidate = () => Promise.resolve(portOk(undefined));
  const stepped = await runRepairCycle(rig.deps, {
    stepLimit: 1,
    deadline: T0 + 7_000_000,
  });
  assert.equal(stepped.status, "step_limit", JSON.stringify(stepped));
  assert.equal(prepared, 1);
  assert.equal(rig.current().target.head, refreshedHead);
  assert.equal(rig.current().target.pr, PR);
  assert.equal(rig.current().intent, null);
  assert.deepEqual(rig.github.pushes, []);
  assert.equal(isReviewFirstMigrated(rig.current()), false);
});

Deno.test("migration correction verifies a descriptorless six-hour CI park through the published PR", async (t) => {
  const blocker = {
    kind: "other",
    message: CI_PRE_REVIEW_PENDING_PREFIX + "validation",
    since: T0,
  } as const;
  for (const visible of [true, false]) {
    await t.step(
      visible ? "native commit exists" : "native commit unavailable",
      async () => {
        const rig = await setup({
          descriptorless: true,
          step: "blocked",
          blocker,
          wait: null,
        });
        assert.deepEqual(classifyReviewFirstMigration(rig.current()), {
          decision: "migrate",
          reason: "legacy_ci_park",
        });
        rig.github.commitTree = () =>
          Promise.resolve(portOk(visible ? SHA2 : null));
        assert.equal(
          (await rig.migrate())?.kind,
          visible ? "progress" : "deferred",
        );
        assert.deepEqual(rig.github.treeReads, [SHA3]);
        assert.deepEqual(rig.github.restoreCalls, []);
        assert.equal(bypassLegacyReviewFirstCi(rig.current()), visible);
        if (visible) {
          const review = await requestReviewFor(
            rig.deps,
            rig.context(),
            rig.current(),
            PR,
          );
          assert.equal(review.kind, "progress");
          assert.equal(rig.github.reviewRequestIdentities[0]?.prNumber, PR);
        } else {
          assert.deepEqual(rig.current(), rig.record);
          assert.equal(rig.state.repairWrites, 0);
        }
      },
    );
  }
});

Deno.test("migration correction classifies all synthetic work shapes without writing", async (t) => {
  const rig = await setup();
  const row = rig.record;
  const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
  const ciPark = {
    ...row,
    nextStep: "blocked" as const,
    blocker: {
      kind: "other" as const,
      message: CI_PRE_REVIEW_PENDING_PREFIX + "validation",
      since: T0,
    },
    wait: null,
  };
  for (
    const [name, record, decision, reason] of [
      ["work waiting for CI", row, "migrate", "legacy_ci_pending"],
      ["six-hour park", ciPark, "migrate", "legacy_ci_park"],
      [
        "publication with unavailable wait",
        { ...row, intent: intentFor("push"), wait: UNAVAILABLE },
        "migrate",
        "legacy_publication_wait",
      ],
      [
        "push saved before a retry wait",
        { ...row, intent: intentFor("push"), wait: null },
        "migrate",
        "legacy_publication_wait",
      ],
      [
        "PR creation saved before a retry wait",
        { ...row, intent: intentFor("pull_request"), wait: null },
        "migrate",
        "legacy_publication_wait",
      ],
      [
        "push with conflicting head and no wait",
        {
          ...row,
          intent: { ...intentFor("push"), expectedHead: SHA2 },
          wait: null,
        },
        "leave",
        "recorded_operation",
      ],
      [
        "PR creation with a completed review and no wait",
        {
          ...row,
          intent: intentFor("pull_request"),
          counters: { ...row.counters, reviewRounds: 1 },
          wait: null,
        },
        "leave",
        "already_reviewed",
      ],
      [
        "plain unavailable",
        { ...row, wait: UNAVAILABLE },
        "leave",
        "no_legacy_wait",
      ],
      [
        "publication with a different finite wait",
        {
          ...row,
          intent: intentFor("push"),
          wait: { ...UNAVAILABLE, reason: "backoff" as const },
        },
        "leave",
        "recorded_operation",
      ],
      [
        "known review",
        { ...row, counters: { ...row.counters, reviewRounds: 1 } },
        "leave",
        "already_reviewed",
      ],
      [
        "other in-flight operation",
        { ...row, intent: intentFor("review_request") },
        "leave",
        "recorded_operation",
      ],
      [
        "waiting review",
        { ...row, nextStep: "review" as const },
        "leave",
        "ordinary_review",
      ],
      [
        "completed",
        { ...row, nextStep: "done" as const, wait: null },
        "leave",
        "completed",
      ],
      [
        "non-CI owner park",
        {
          ...ciPark,
          blocker: { ...ciPark.blocker, message: "Owner action needed" },
        },
        "leave",
        "no_legacy_wait",
      ],
    ] as const
  ) {
    await t.step(name, () => {
      assert.deepEqual(classifyReviewFirstMigration(record), {
        decision,
        reason,
      });
    });
  }
  // A completed receipt on the exact tuple can be discovered by the stored
  // snapshot even when an older WorkRecord omitted its accounting count.
  const recordedRelease = releaseRequest("related-recorded-release", {
    target: { repository: REPO, environment: "production" },
    revision: SHA2,
    source: {
      pullRequest: PR,
      reviewRequestId: receipt.requestId,
      reviewReceiptId: receipt.id,
      head: SHA3,
      base: SHA1,
    },
  });
  rig.state.repair = seededSnapshot([row], {
    releaseRequests: [recordedRelease],
  });
  assert.equal(await rig.migrate(), null);
  assert.deepEqual(rig.state.repair.releaseRequests, [recordedRelease]);
  rig.state.repair = seededSnapshot([row], { reviews: [receipt] });
  assert.equal(await rig.migrate(), null);
  assert.equal(rig.github.calls.length, 0);
  assert.equal(rig.state.repairWrites, 0);
  // The real loop can continue the ordinary work path after a selected
  // observation returns null for existing evidence.
  const stepped: string[] = [];
  const ordinary = await runRepairCycle(rig.deps, {
    stepLimit: 1,
    deadline: T0 + 7_000_000,
    onStep: (id) => stepped.push(id),
  });
  assert.equal(ordinary.status, "step_limit", JSON.stringify(ordinary));
  assert.deepEqual(stepped, [row.id]);
  assert.equal(isReviewFirstMigrated(rig.current()), false);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});

Deno.test("migration correction distinguishes source absence from unreadable or retained publication", async (t) => {
  for (
    const status of [
      "lookup unavailable",
      "source unavailable",
      "retained PR",
    ] as const
  ) {
    await t.step(status, async () => {
      const rig = await setup({
        pr: status === "retained PR" ? PR : null,
        pull: status === "retained PR" ? pull() : null,
        intent: intentFor("pull_request"),
        wait: UNAVAILABLE,
      });
      rig.github.readIssue = () =>
        status === "source unavailable"
          ? Promise.resolve(portError("unavailable", "fixture incomplete"))
          : Promise.resolve(portOk(null));
      if (status === "lookup unavailable") {
        rig.github.findPullRequestByHeadRef = () =>
          Promise.resolve(portError("unavailable", "fixture incomplete"));
      }
      const observed = await rig.migrate();
      assert.equal(
        observed?.kind,
        status === "retained PR" ? undefined : "deferred",
      );
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(rig.state.repairWrites, 0);
    });
  }
});

Deno.test("migration correction holds a lagging PR snapshot without stable live ancestry", async (t) => {
  for (const proof of ["unrelated base", "tip moved during compare"] as const) {
    await t.step(proof, async () => {
      const rig = await setup({ baseTip: SHA2 });
      const baseRef = "refs/heads/development";
      const readRef = rig.github.readRef.bind(rig.github);
      let baseReads = 0;
      Object.assign(rig.github, {
        readCommitAncestry: () =>
          Promise.resolve(portOk(proof !== "unrelated base")),
      });
      rig.github.readRef = (ref) => {
        if (ref === baseRef && ++baseReads === 2) {
          return Promise.resolve(portOk({ ref, sha: SHA3 }));
        }
        return readRef(ref);
      };
      assert.equal((await rig.migrate())?.kind, "deferred");
      assert.deepEqual(rig.current(), rig.record);
      assert.equal(rig.state.repairWrites, 0);
    });
  }
});

Deno.test("migration correction holds preserved work that has no publication", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    publishedHead: null,
    branch: null,
    wait: null,
  });
  assert.deepEqual(classifyReviewFirstMigration(rig.record), {
    decision: "migrate",
    reason: "preserved_unpublished",
  });
  assert.deepEqual(await rig.migrate(), { kind: "progress" });
  assert.equal(rig.current().target.pr, null);
  assert.equal(rig.current().target.head, SHA3);
  assert.equal(rig.current().wait?.reason, "manual");
  assert.equal(isReviewFirstMigrated(rig.current()), true);
  assert.equal(rig.github.calls.includes("createPr"), false);
});

Deno.test("migration correction retries a failed observation in the next ordinary pass", async () => {
  const rig = await setup();
  const readPull = rig.github.readPullRequest.bind(rig.github);
  let observations = 0;
  rig.github.readPullRequest = (number) => {
    observations++;
    if (observations === 1) {
      return Promise.resolve(portError("unavailable", "fixture incomplete"));
    }
    return readPull(number);
  };
  const options = { stepLimit: 1, deadline: T0 + 7_000_000 };
  const first = await runRepairCycle(rig.deps, options);
  assert.equal(first.status, "margin", JSON.stringify(first));
  assert.equal(observations, 1);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.state.repairWrites, 0);

  const returned = await runRepairCycle(rig.deps, options);
  assert.equal(returned.status, "step_limit", JSON.stringify(returned));
  assert.equal(observations, 2);
  assert.equal(isReviewFirstMigrated(rig.current()), true);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});

Deno.test("migration correction does not retire an existing issue hidden by intake policy", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
  });
  const rawIssue = await rig.github.readIssue(1);
  assert.ok(rawIssue.ok && rawIssue.value !== null);
  rig.github.readIssue = () => Promise.resolve(portOk(null));
  Object.assign(rig.github, {
    readUnfilteredIssue: () => Promise.resolve(rawIssue),
  });
  assert.equal(await rig.migrate(), null);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.state.repairWrites, 0);
});

Deno.test("migration correction waits for the recorded publication deadline before any observation", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    intent: intentFor("pull_request"),
    wait: { ...UNAVAILABLE, until: T0 + 500_000 },
  });
  assert.deepEqual(classifyReviewFirstMigration(rig.current()), {
    decision: "migrate",
    reason: "legacy_publication_wait",
  });
  assert.equal(await rig.migrate(), null);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.github.calls.length, 0);
});

Deno.test("migration correction rejects an unrelated unfiltered source identity", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    intent: intentFor("pull_request"),
    wait: UNAVAILABLE,
  });
  const otherIssue = await rig.github.readIssue(2);
  assert.ok(otherIssue.ok && otherIssue.value !== null);
  rig.github.readIssue = () => Promise.resolve(portOk(null));
  rig.github.readUnfilteredIssue = () => Promise.resolve(otherIssue);
  assert.equal((await rig.migrate())?.kind, "deferred");
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.state.repairWrites, 0);
});

const WAIT_LESS_CYCLE = { stepLimit: 1, deadline: T0 + 7_000_000 };

Deno.test("migration recovers legacy publication intents with no recorded wait", async (t) => {
  for (const kind of ["push", "pull_request"] as const) {
    await t.step(kind, async () => {
      const publishedHead = kind === "pull_request" ? SHA3 : null;
      const rig = await setup({
        pr: null,
        pull: null,
        publishedHead,
        branch: publishedHead,
        intent: intentFor(kind),
        wait: null,
      });
      assert.deepEqual(parseWorkRecordV1(rig.record), rig.record);
      rig.github.restore = () => {
        assert.ok(rig.github.calls.includes(`findPr:${BRANCH}`));
        assert.ok(rig.github.calls.includes(`readRef:refs/heads/${BRANCH}`));
        assert.ok(rig.github.calls.includes(`readRef:${rig.ref}`));
        assert.deepEqual(rig.current(), rig.record);
        return Promise.resolve(portOk(undefined));
      };

      const result = await runRepairCycle(rig.deps, WAIT_LESS_CYCLE);
      const held = rig.current();
      assert.equal(isIssueCandidateMode(held), true, JSON.stringify(result));
      assert.equal(isReviewFirstMigrated(held), true);
      assert.equal(held.intent, null);
      assert.deepEqual(held.wait, {
        reason: "manual",
        since: rig.clock.now(),
        until: null,
      });
      assert.deepEqual(held.target, rig.record.target);
      assert.deepEqual(held.counters, rig.record.counters);
      assert.deepEqual(held.evidence.slice(0, 1), rig.record.evidence);
      assert.equal(rig.github.restoreCalls.length, 1);
      assert.equal(rig.state.repairWrites, 1);
      assert.deepEqual(rig.github.pushes, []);
      assert.equal(rig.github.calls.includes("createPr"), false);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
      assert.deepEqual(rig.model.requests, []);
    });
  }
});

Deno.test("migration retries a waitless push after unavailable branch proof", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    publishedHead: null,
    branch: null,
    intent: intentFor("push"),
    wait: null,
  });
  const readRef = rig.github.readRef.bind(rig.github);
  let branchReads = 0;
  rig.github.readRef = (ref) => {
    if (ref === `refs/heads/${BRANCH}` && ++branchReads === 1) {
      return Promise.resolve(portError("unavailable", "fixture incomplete"));
    }
    return readRef(ref);
  };

  const first = await runRepairCycle(rig.deps, WAIT_LESS_CYCLE);
  assert.equal(first.status, "margin", JSON.stringify(first));
  assert.equal(branchReads, 1);
  assert.deepEqual(rig.current(), rig.record);
  assert.equal(rig.state.repairWrites, 0);
  assert.deepEqual(rig.github.restoreCalls, []);

  const next = await runRepairCycle(rig.deps, WAIT_LESS_CYCLE);
  assert.equal(next.status, "step_limit", JSON.stringify(next));
  assert.equal(branchReads, 2);
  assert.equal(isIssueCandidateMode(rig.current()), true);
  assert.equal(rig.current().intent, null);
  assert.deepEqual(rig.github.pushes, []);
  assert.equal(rig.github.calls.includes("createPr"), false);
});

Deno.test("migration authenticates the numbered readback of a waitless PR create", async () => {
  const rig = await setup({
    pr: null,
    pull: pull(),
    intent: intentFor("pull_request"),
    wait: null,
  });
  const readPull = rig.github.readPullRequest.bind(rig.github);
  const numberedReads: number[] = [];
  rig.github.readPullRequest = (number) => {
    numberedReads.push(number);
    if (numberedReads.length === 1) {
      return Promise.resolve(portOk(pull({ author: "other[bot]" })));
    }
    return readPull(number);
  };

  const first = await runRepairCycle(rig.deps, WAIT_LESS_CYCLE);
  assert.deepEqual(rig.current(), rig.record, JSON.stringify(first));
  assert.deepEqual(numberedReads, [PR]);
  assert.equal(rig.state.repairWrites, 0);
  assert.deepEqual(rig.github.restoreCalls, []);

  const next = await runRepairCycle(rig.deps, WAIT_LESS_CYCLE);
  assert.equal(next.status, "step_limit", JSON.stringify(next));
  assert.deepEqual(numberedReads, [PR, PR]);
  assert.equal(rig.current().target.pr, PR);
  assert.equal(rig.current().intent, null);
  assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  assert.equal(rig.state.repairWrites, 1);
  assert.deepEqual(rig.github.pushes, []);
  assert.equal(rig.github.calls.includes("createPr"), false);
  assert.deepEqual(rig.github.reviewRequestIdentities, []);
});
