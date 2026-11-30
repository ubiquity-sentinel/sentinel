import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import { asWorkItemId, type GitSha } from "../../src/contracts/brands.ts";
import type { IssueCandidateReviewPortV1 } from "../../src/contracts/issue-candidate-review.ts";
import {
  type GitHubPullRequestV1,
  portError,
  portOk,
  type PortResultV1,
} from "../../src/contracts/ports.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type {
  IncompleteOperationV1,
  WorkRecordV1,
} from "../../src/contracts/work-record.ts";
import { CI_PRE_REVIEW_PENDING_PREFIX } from "../../src/repair/ci-first-policy.ts";
import { DurableGitHubCooldownGate } from "../../src/repair/github-cooldown.ts";
import { humanMergeProvenanceRef } from "../../src/repair/human-merge.ts";
import {
  holdIssueCandidate,
  isIssueCandidateHeld,
} from "../../src/repair/issue-candidate-markers.ts";
import {
  candidateBranch,
  candidatePreservationRef,
  implementationIntentKey,
  pullRequestIntentKey,
  pushIntentKey,
  reviewOperationKey,
} from "../../src/repair/keys.ts";
import {
  bypassLegacyReviewFirstCi,
  isReviewFirstMigrated,
  migrateReviewFirstRecord,
} from "../../src/repair/loop-review-first-migration.ts";
import { observeReview } from "../../src/repair/loop-review-observation.ts";
import { requestReviewFor } from "../../src/repair/loop-review-request.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
} from "../../src/repair/loop-types.ts";
import {
  REPO,
  reservation,
  SHA1,
  SHA2,
  SHA3,
  T0,
  workRecord,
} from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
  repairConfigs,
} from "./helpers.ts";
import { exactOpenPr } from "./loop-candidate-fixtures.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import { seededSnapshot } from "./loop-rig.ts";

const TASK = asWorkItemId("issue-1");
const BRANCH = candidateBranch(TASK);
const PR = 7;
const APP = "sentinel[bot]";
const PRODUCER = "d".repeat(64);
const EXISTING_EVIDENCE = {
  kind: "review_receipt" as const,
  ref: "artifact:review-receipt/historical",
};
const CI_WAIT = {
  reason: "ci_pending",
  since: T0,
  until: T0 + 60_000,
} as const;
const UNAVAILABLE = {
  reason: "unavailable",
  since: T0,
  until: T0 + 10_000,
} as const;

function pull(overrides: Partial<GitHubPullRequestV1> = {}) {
  return {
    ...exactOpenPr(PR, SHA3, BRANCH),
    author: APP,
    body: "Resolves #1",
    ...overrides,
  };
}

function intentFor(
  kind: "push" | "pull_request" | "review_request",
): IncompleteOperationV1 {
  return {
    kind,
    key: kind === "pull_request"
      ? pullRequestIntentKey(SHA3)
      : kind === "push"
      ? pushIntentKey(SHA3)
      : reviewOperationKey(PR, SHA3),
    startedAt: T0,
    branch: BRANCH,
    expectedHead: SHA3,
    observedBase: SHA1,
    pr: kind === "review_request" ? PR : null,
    requestId: kind === "review_request" ? "legacy-review-charge" : null,
    resultId: null,
  };
}

class MigrationGitHub extends FakeGithub {
  readonly publicationIdentity = APP;
  readonly priorIssuePublicationIdentity = "github-actions[bot]";
  readonly restoreCalls: WorkRecordV1[] = [];
  readonly treeReads: GitSha[] = [];
  commitTree: (sha: GitSha) => Promise<PortResultV1<GitSha | null>> = () =>
    Promise.resolve(portOk(SHA2));
  restore: IssueCandidateReviewPortV1["restore"] = () =>
    Promise.resolve(portOk(undefined));
  readonly issueCandidateReview: IssueCandidateReviewPortV1 = {
    run: () => {
      throw new Error("migration cannot start a candidate review");
    },
    publish: () => {
      throw new Error("migration cannot publish any review");
    },
    restore: (record) => {
      this.restoreCalls.push(record);
      return this.restore(record);
    },
  };

  readCommitTree(sha: GitSha): Promise<PortResultV1<GitSha | null>> {
    this.treeReads.push(sha);
    return this.commitTree(sha);
  }
}

async function setup(
  options: {
    pull?: GitHubPullRequestV1 | null;
    pr?: number | null;
    intent?: IncompleteOperationV1;
    wait?: WorkRecordV1["wait"];
    step?: WorkRecordV1["nextStep"];
    blocker?: WorkRecordV1["blocker"];
    preserve?: boolean;
    descriptorless?: boolean;
    publishedHead?: GitSha | null;
    branch?: GitSha | null;
    baseTip?: GitSha;
    reservations?: RepairStateSnapshotV1["reservations"];
    reviews?: RepairStateSnapshotV1["reviews"];
    rounds?: number;
  } = {},
) {
  const operationKey = implementationIntentKey(PRODUCER);
  const ref = await candidatePreservationRef(REPO, TASK, operationKey);
  const record = workRecord(TASK, {
    source: { kind: "issue", id: "1", revision: SHA1 },
    target: {
      base: SHA1,
      branch: BRANCH,
      head: SHA3,
      checkpoint: null,
      pr: options.pr === undefined ? PR : options.pr,
      ...(options.preserve === false ? {} : {
        candidateState: {
          preserved: options.descriptorless === true
            ? null
            : { operationKey, base: SHA1, head: SHA3, ref },
          publishedHead: options.publishedHead === undefined
            ? SHA3
            : options.publishedHead,
        },
      }),
    },
    nextStep: options.step ?? "work",
    wait: options.wait === undefined ? CI_WAIT : options.wait,
    blocker: options.blocker ?? null,
    intent: options.intent ?? null,
    evidence: [EXISTING_EVIDENCE],
    counters: { attempts: 3, retries: 2, reviewRounds: options.rounds ?? 0 },
  });
  const github = new MigrationGitHub({
    baseSha: options.baseTip ?? SHA1,
    checks: [],
    candidateLifecycle: {
      pullRequests: options.pull === null ? [] : [options.pull ?? pull()],
      refs: {
        [`refs/heads/${BRANCH}`]: options.branch === undefined
          ? SHA3
          : options.branch,
        [ref]: SHA3,
      },
      prepareBaseRefresh: () => {
        throw new Error("migration never writes or prepares the refresh");
      },
    },
  });
  const state = new MemoryState();
  state.repairHead = SHA1;
  const clock = new FakeClock(T0 + 120_000);
  state.repair = seededSnapshot([record], {
    reservations: options.reservations ?? [],
    reviews: options.reviews ?? [],
  });
  const configs = repairConfigs({ repository: REPO });
  const model = new FakeModel();
  const deps: RepairCycleDepsV1 = {
    state,
    clock,
    github,
    controllerSha: SHA1,
    configs,
    model,
    incidents: new FakeIncidents({ summaries: [] }),
    replay: new FakeReplay(),
    budget: new RollingStartBudget({ clock, state, configs }),
    githubCooldown: new DurableGitHubCooldownGate({ state, clock }),
    ciMinutes: INACTIVE_CI_MINUTES,
  };
  const context = (): LoopContextV1 => ({
    snapshot: state.repair!,
    head: state.repairHead,
    executionBaseline: null,
    bounds: {
      modelCutoff: T0 + 4_000_000,
      runDeadline: T0 + 7_000_000,
    },
  });
  const current = () => state.repair!.work[0]!;
  return {
    record,
    ref,
    github,
    state,
    deps,
    model,
    context,
    current,
    migrate: () => migrateReviewFirstRecord(deps, context(), current()),
  };
}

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
    "restart before a publication response or a first CI wait",
    async () => {
      const pushed = await setup({
        pr: null,
        pull: null,
        intent: intentFor("push"),
        wait: null,
      });
      assert.deepEqual(await pushed.migrate(), { kind: "progress" });
      assert.equal(isIssueCandidateHeld(pushed.current()), true);
      assert.equal(pushed.current().target.pr, null);
      assert.equal(pushed.current().intent, null);
      assert.equal(pushed.github.calls.includes("createPr"), false);

      const opened = await setup({ wait: null });
      assert.deepEqual(await opened.migrate(), { kind: "progress" });
      assert.equal(opened.current().target.pr, PR);
      assert.equal(bypassLegacyReviewFirstCi(opened.current()), true);
    },
  );
  await t.step("stale unavailable without an intent", async () => {
    const rig = await setup({ wait: UNAVAILABLE });
    assert.deepEqual(await rig.migrate(), { kind: "progress" });
    assert.equal(rig.current().wait, null);
    assert.equal(bypassLegacyReviewFirstCi(rig.current()), true);
  });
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
        expectHeld ? "progress" : "deferred",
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

Deno.test("migration keeps pending review identity and already-reviewed delivery intact", async (t) => {
  await t.step("pending journal and reservation", async () => {
    const charge = reservation("legacy-review-charge", {
      repository: REPO,
      taskId: TASK,
      head: SHA3,
      purpose: "review_request",
      outcome: "reserved",
      settledAt: null,
    });
    const rig = await setup({
      step: "review",
      intent: intentFor("review_request"),
      wait: { reason: "review_pending", since: T0, until: T0 + 60_000 },
      reservations: [charge],
    });
    assert.deepEqual(await rig.migrate(), { kind: "progress" });
    const migrated = rig.current();
    assert.deepEqual(migrated.intent, rig.record.intent);
    assert.deepEqual(migrated.wait, rig.record.wait);
    assert.deepEqual(rig.state.repair!.reservations, [charge]);
    assert.deepEqual(rig.github.reviewRequestIdentities, []);
    assert.equal(bypassLegacyReviewFirstCi(migrated), false);
  });
  await t.step(
    "accepted delivery keeps its CI wait and qualifying verdict",
    async () => {
      const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
      const rig = await setup({
        step: "delivery",
        reviews: [receipt],
        rounds: 1,
      });
      assert.deepEqual(await rig.migrate(), { kind: "progress" });
      assert.deepEqual(rig.current().wait, rig.record.wait);
      assert.equal(rig.current().nextStep, "delivery");
      assert.deepEqual(rig.state.repair!.reviews, [receipt]);
      assert.equal(bypassLegacyReviewFirstCi(rig.current()), false);
    },
  );
});

Deno.test("migration resumes an exact published review whose descriptor and local objects are gone", async (t) => {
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
    "bound pending journal stays with the ordinary observer",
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
      assert.deepEqual(await rig.migrate(), { kind: "progress" });
      assert.deepEqual(rig.current().intent, rig.record.intent);
      assert.deepEqual(rig.current().wait, wait);
      assert.deepEqual(rig.state.repair!.reservations, [charge]);
      assert.deepEqual(rig.github.restoreCalls, []);
      assert.deepEqual(rig.github.treeReads, [SHA3]);
      assert.deepEqual(rig.github.observedReviewKeys, []);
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
    "authorized delivery keeps the receipt and CI gate",
    async () => {
      const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
      const rig = await setup({
        descriptorless: true,
        step: "delivery",
        reviews: [receipt],
        rounds: 1,
      });
      rig.github.restore = () =>
        Promise.resolve(portError("unavailable", "local objects gone"));
      assert.deepEqual(await rig.migrate(), { kind: "progress" });
      assert.equal(rig.current().nextStep, "delivery");
      assert.deepEqual(rig.current().wait, CI_WAIT);
      assert.deepEqual(rig.state.repair!.reviews, [receipt]);
      assert.deepEqual(rig.github.restoreCalls, []);
      assert.deepEqual(rig.github.treeReads, [SHA3]);
      assert.deepEqual(rig.github.reviewRequestIdentities, []);
    },
  );
});

Deno.test("migration refuses missing authority or native objects in descriptorless custody", async (t) => {
  await t.step(
    "pending intent without its exact ledger row stays unchanged",
    async () => {
      const rig = await setup({
        descriptorless: true,
        step: "review",
        intent: intentFor("review_request"),
      });
      assert.equal((await rig.migrate())?.kind, "deferred");
      assert.deepEqual(rig.current(), rig.record);
      assert.deepEqual(rig.github.treeReads, []);
    },
  );
  await t.step(
    "saved verdict without current task acceptance is not authority",
    async () => {
      const receipt = completedReceipt(PR, SHA3, SHA1, {
        repository: REPO,
        taskAcceptance: null,
      });
      const rig = await setup({
        descriptorless: true,
        step: "delivery",
        reviews: [receipt],
        rounds: 1,
      });
      assert.equal((await rig.migrate())?.kind, "deferred");
      assert.deepEqual(rig.current(), rig.record);
      assert.deepEqual(rig.github.treeReads, []);
    },
  );
  await t.step(
    "a correct receipt cannot replace an unreadable native commit",
    async () => {
      const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
      const rig = await setup({
        descriptorless: true,
        step: "delivery",
        reviews: [receipt],
        rounds: 1,
      });
      rig.github.commitTree = () => Promise.resolve(portOk(null));
      assert.equal((await rig.migrate())?.kind, "deferred");
      assert.deepEqual(rig.current(), rig.record);
      assert.deepEqual(rig.github.treeReads, [SHA3]);
    },
  );
  await t.step("an accepted receipt does not cover a drifted PR", async () => {
    const receipt = completedReceipt(PR, SHA3, SHA1, { repository: REPO });
    const rig = await setup({
      descriptorless: true,
      step: "delivery",
      reviews: [receipt],
      rounds: 1,
      pull: pull({ head: SHA2 }),
    });
    assert.equal((await rig.migrate())?.kind, "deferred");
    assert.deepEqual(rig.current(), rig.record);
    assert.deepEqual(rig.github.treeReads, []);
  });
  await t.step(
    "published authority cannot be borrowed by an unpublished candidate",
    async () => {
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
    },
  );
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
