import assert from "node:assert/strict";
import { asWorkItemId } from "../../src/contracts/brands.ts";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import {
  type IssueCandidateBoundV1,
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidateReadyV1,
  type IssueCandidateRunningV1,
} from "../../src/contracts/issue-candidate-review.ts";
import type { RepositoryIdentityV1 } from "../../src/contracts/shared.ts";
import type { ReviewResultV1 } from "../../src/github/review-result-contracts.ts";
import { holdIssueCandidate } from "../../src/repair/issue-candidate-markers.ts";
import {
  candidateBranch,
  candidatePreservationRef,
} from "../../src/repair/keys.ts";
import {
  GitIssueCandidateReviewStore,
  ISSUE_CANDIDATE_REVIEW_REF,
} from "../../src/state/issue-candidate-review-store.ts";
import { DenoGitRunner, type GitRunnerV1 } from "../../src/state/state-git.ts";
import { GitStateStore } from "../../src/state/mod.ts";
import { isEligible as priorEligible } from "../fixtures/review-first-prior-selection.ts";
import { parseRepairStateSnapshotV1 as parsePriorSnapshot } from "../fixtures/runtime-1838df31/state-snapshots.ts";
import { appliedHead, repairSnapshot } from "./git-state-fixtures.ts";
import {
  gitRun,
  makeRemoteCtx,
  REPO,
  reservation,
  reviewReceipt,
  SHA1,
  SHA2,
  sha256Hex,
  SHA3,
  T0,
  testGitEnv,
  workRecord,
} from "./helpers.ts";

async function reviewRows(repository: RepositoryIdentityV1 = REPO) {
  const binding = {
    repository,
    taskId: asWorkItemId("issue-1"),
    issueNumber: 1,
    taskDigest: "a".repeat(64),
    base: SHA1,
    head: SHA2,
    tree: SHA3,
    controllerRevision: SHA1,
  };
  const key = await issueCandidateKey(binding);
  const intent: IssueCandidateIntentV1 = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "intent",
    binding,
    reservationId: "b".repeat(64),
    requestId: `issue-review:${key}`,
    round: 2,
    requestedAt: T0,
  };
  const running: IssueCandidateRunningV1 = {
    ...intent,
    phase: "running",
    execution: {
      ownerRunId: "fixture-run",
      invocationId: intent.requestId,
      threadId: "fixture-thread",
      submittedProvider: "fixture-provider",
      model: null,
      reasoning: null,
      nativeReview: {
        mode: "review/start",
        targetDigest: "c".repeat(64),
      },
      startMayOccur: true,
    },
  };
  const result: ReviewResultV1 = {
    verdict: "clean",
    summary: "The fixture satisfies the issue.",
    findings: [],
    taskAcceptance: {
      issueNumber: 1,
      taskDigest: binding.taskDigest,
      verdict: "fulfilled",
      evidence: ["The fixture exercises the requested behavior."],
    },
  };
  const ready: IssueCandidateReadyV1 = {
    ...running,
    phase: "ready",
    execution: {
      ...running.execution,
      turnId: "fixture-turn",
      resultId: "fixture-exited",
      actual: {
        evidenceKind: "native-review",
        provider: running.execution.submittedProvider,
        threadId: running.execution.threadId,
        turnId: "fixture-turn",
        terminalOrigin: "runtime",
        observedTerminalStatus: "completed",
        observedModel: null,
        observedReasoning: null,
        nativeReview: {
          targetDigest: running.execution.nativeReview!.targetDigest,
          reviewThreadId: running.execution.threadId,
          enteredItemId: "fixture-entered",
          exitedItemId: "fixture-exited",
        },
        durationMs: 10,
        outputChars: 80,
      },
    },
    result,
    resultDigest: await canonicalStringifySha256(result),
    completedAt: T0 + 100,
  };
  const bound: IssueCandidateBoundV1 = {
    ...intent,
    phase: "bound",
    readyDigest: await canonicalStringifySha256(ready),
    pullRequestNumber: 19,
    reviewId: 51,
    boundAt: T0 + 200,
  };
  return { key, intent, running, ready, bound };
}

interface Fixture {
  state: GitStateStore;
  candidate: GitIssueCandidateReviewStore;
  makeStore(runner?: GitRunnerV1): GitIssueCandidateReviewStore;
  runner: GitRunnerV1;
  readSidecarHead(): Promise<string>;
}

async function withFixture(use: (fixture: Fixture) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "issue-candidate-review-" });
  try {
    const gitHome = `${root}/git-home`;
    await Deno.mkdir(gitHome);
    const env = testGitEnv(gitHome);
    const { remoteUrl } = await makeRemoteCtx(root, env);
    const runner = new DenoGitRunner(gitHome);
    const makeStore = (input: GitRunnerV1 = runner) =>
      new GitIssueCandidateReviewStore({
        remoteUrl,
        scratchDir: `${root}/sidecar`,
        runner: input,
      });
    await use({
      state: new GitStateStore({
        remoteUrl,
        scratchDir: `${root}/repair`,
        role: "repair",
        runner,
      }),
      candidate: makeStore(),
      makeStore,
      runner,
      async readSidecarHead() {
        const result = await gitRun(
          root,
          ["ls-remote", remoteUrl, ISSUE_CANDIDATE_REVIEW_REF],
          env,
        );
        assert(result.ok);
        return result.stdout;
      },
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("issue review journal appends once, keeps every phase, and scopes reads to repository and exact tree", async () => {
  await withFixture(async ({ candidate, readSidecarHead }) => {
    const { key, intent, running, ready, bound } = await reviewRows();
    assert.deepEqual(await candidate.read(REPO, key, "intent"), {
      ok: true,
      value: null,
    });
    for (const row of [intent, running, ready, bound]) {
      assert.deepEqual(await candidate.append(row), {
        ok: true,
        value: "applied",
      });
      const head = await readSidecarHead();
      assert.deepEqual(await candidate.append(row), {
        ok: true,
        value: "duplicate",
      });
      assert.equal(await readSidecarHead(), head);
    }
    const head = await readSidecarHead();
    const changed = { ...bound, reviewId: bound.reviewId + 1 };
    assert.deepEqual(await candidate.append(changed), {
      ok: true,
      value: "conflict",
    });
    assert.equal(await readSidecarHead(), head);
    const other = { ...REPO, installationId: REPO.installationId + 1 };
    const changedTree = await issueCandidateKey({
      ...intent.binding,
      tree: SHA1,
    });
    assert.deepEqual(await candidate.read(other, key, "ready"), {
      ok: true,
      value: null,
    });
    assert.deepEqual(await candidate.read(REPO, changedTree, "ready"), {
      ok: true,
      value: null,
    });
    const foreign = await reviewRows(other);
    assert.deepEqual(await candidate.append(foreign.intent), {
      ok: true,
      value: "applied",
    });
    for (const row of [intent, running, ready, bound]) {
      assert.deepEqual(await candidate.read(REPO, key, row.phase), {
        ok: true,
        value: row,
      });
    }
  });
});

Deno.test("issue review journal refuses missing or conflicting lineage and unverifiable receipts", async () => {
  await withFixture(async ({ candidate, readSidecarHead }) => {
    const { key, intent, running, ready, bound } = await reviewRows();
    const alienRequest = `issue-review:${"d".repeat(64)}`;
    assert(
      !(await candidate.append({ ...intent, requestId: alienRequest })).ok,
    );
    assert(!(await candidate.append(running)).ok);
    assert.equal(await readSidecarHead(), "");
    assert.deepEqual(await candidate.append(intent), {
      ok: true,
      value: "applied",
    });
    assert(!(await candidate.append({ ...running, round: 3 })).ok);
    assert(!(await candidate.append(ready)).ok);
    assert.deepEqual(await candidate.append(running), {
      ok: true,
      value: "applied",
    });
    assert(
      !(await candidate.append({
        ...ready,
        execution: { ...ready.execution, ownerRunId: "foreign-run" },
      })).ok,
    );
    assert(
      !(await candidate.append({ ...ready, resultDigest: "0".repeat(64) })).ok,
    );
    assert(!(await candidate.append(bound)).ok);
    assert.deepEqual(await candidate.append(ready), {
      ok: true,
      value: "applied",
    });
    assert(
      !(await candidate.append({ ...bound, readyDigest: "0".repeat(64) })).ok,
    );
    assert.deepEqual(await candidate.read(REPO, key, "bound"), {
      ok: true,
      value: null,
    });
  });
});

Deno.test("issue review running has one CAS winner and reconciles a lost push response", async () => {
  await withFixture(async ({ candidate, makeStore, runner }) => {
    const { key, intent, running, ready } = await reviewRows();
    assert.deepEqual(await candidate.append(intent), {
      ok: true,
      value: "applied",
    });
    let winningPush = false;
    const competing = makeStore({
      async runGit(args, opts) {
        if (args[0] === "push") {
          assert(!winningPush, "one append attempts a single push");
          winningPush = true;
          assert.deepEqual(await candidate.append(running), {
            ok: true,
            value: "applied",
          });
        }
        return runner.runGit(args, opts);
      },
    });
    assert.deepEqual(await competing.append(running), {
      ok: true,
      value: "duplicate",
    });
    assert(winningPush);
    const lost = makeStore({
      async runGit(args, opts) {
        const result = await runner.runGit(args, opts);
        if (args[0] !== "push") return result;
        assert(result.ok);
        return { ...result, ok: false, code: 1 };
      },
    });
    assert.deepEqual(await lost.append(ready), { ok: true, value: "applied" });
    assert.deepEqual(await candidate.read(REPO, key, "ready"), {
      ok: true,
      value: ready,
    });
  });
});

// Hashes of the unchanged production Git reader/writer surfaces at the
// public rollback revision 93978391c8ca0f299e23411d85466b8f79eb94fc. This
// control still runs when CI has no history behind the checked-out commit.
const PRIOR_STATE_SOURCE = {
  "src/state/mod.ts":
    "168ea63d3a60da419ecb8b5d81683fcd2c817a1d6a3f4dddaf497cc238991dd4",
  "src/state/state-git.ts":
    "6a5c7e8564b37226dfb3bf23db4c0a550a3af468f694479623a7148b7c1df936",
  "src/state/state-codec.ts":
    "4b29d3eaeddd918a9ae23e51325638bc6bcc4e71a9d9ca9c31dbbcb7206691f8",
  "src/state/state-records.ts":
    "cd0da129be1c0de03a50acda48466a34d10c8673cc565ea289729f67fa4e3321",
  "src/state/state-record-parse.ts":
    "3d4e7a70a0cb4214367e7169add3696051fb7b5861ce0c8513c176b65887164c",
  "src/state/state-repair-tier-layout.ts":
    "32e0b946cdd39ee73b7a0bae9dc8b6d4f12d7c89cd3f0172ecc6316adc5ebd2c",
  "src/contracts/state-snapshots.ts":
    "cdb1f072abcfeba21f3fef956af1c372e8909fce7c6c59e9618f08e305cece02",
  "src/contracts/work-record.ts":
    "64779576625c8a7e22d035359df447d9455147a7f849cdcb0e69e67baacf5669",
  "src/contracts/work-record-target.ts":
    "89e572aeadc7c47e962cc1955cc2608bd025c98526e434084df97ad80a62661c",
  "src/contracts/work-record-intent.ts":
    "f5aeca4945447f9b6bbcf9e0d2af37fff275b2f0d55b4bd0a1ca80c9c21ac30f",
  "src/contracts/review-receipt.ts":
    "b181c60aff0b2ef41d35f49138f4347b33162f62986887a990927be9aaa1f637",
  "src/repair/base-satisfaction-marker.ts":
    "cd24072142bf9fd80b529ccd4d5796be0f6418964c2f9372cc13e6ca537c9adb",
};

Deno.test("prior repair reader and writer preserve candidate hold, old accounting, and the separate review ref", async () => {
  for (const [path, expected] of Object.entries(PRIOR_STATE_SOURCE)) {
    assert.equal(
      await sha256Hex(
        await Deno.readTextFile(new URL(`../../${path}`, import.meta.url)),
      ),
      expected,
      `prior runtime source ${path}`,
    );
  }
  const priorSelector = await Deno.readTextFile(
    new URL(
      "../fixtures/review-first-prior-selection.ts",
      import.meta.url,
    ),
  );
  assert.equal(
    await sha256Hex(
      priorSelector.slice(priorSelector.indexOf("export function")),
    ),
    "fa9d56b7faa53cb79c9729f357baf1603a33a41bba73e0bd100ef9acea4fa496",
  );
  await withFixture(async ({ candidate, state, readSidecarHead }) => {
    const { key, intent, running, ready } = await reviewRows();
    for (const row of [intent, running, ready]) {
      assert.deepEqual(await candidate.append(row), {
        ok: true,
        value: "applied",
      });
    }
    const sidecarHead = await readSidecarHead();
    assert(sidecarHead.length > 0);
    const taskId = intent.binding.taskId;
    const operationKey = `impl:${"f".repeat(64)}`;
    const preserved = {
      operationKey,
      base: intent.binding.base,
      head: intent.binding.head,
      ref: await candidatePreservationRef(REPO, taskId, operationKey),
    };
    const unheld = workRecord(taskId, {
      source: { kind: "issue", id: "1", revision: SHA1 },
      target: {
        base: preserved.base,
        branch: candidateBranch(taskId),
        checkpoint: null,
        head: preserved.head,
        pr: null,
        candidateState: { preserved, publishedHead: null },
      },
      counters: { attempts: 2, retries: 1, reviewRounds: 1 },
      evidence: [{
        kind: "review_receipt",
        ref: "artifact:review-receipt/historical",
      }],
    });
    const held = holdIssueCandidate(unheld, T0 + 1000);
    const charge = reservation(intent.reservationId, {
      taskId,
      head: preserved.head,
      purpose: "review_request",
      attempt: intent.round,
    });
    const historical = reviewReceipt("historical");
    const fixture = repairSnapshot({
      work: [held],
      reservations: [charge],
      reviews: [historical],
    });
    const head = appliedHead(await state.writeRepair(fixture, null));
    const read = await state.readRepair();
    assert(read.ok && read.value.status === "found");
    const prior = parsePriorSnapshot(read.value.snapshot);
    assert.deepEqual(prior.work, [held]);
    assert.deepEqual(prior.reservations, [charge]);
    assert.deepEqual(prior.reviews, [historical]);
    assert(!priorEligible(prior.work[0], prior, T0 + 86_400_000));
    assert(priorEligible(unheld, prior, T0 + 86_400_000));

    appliedHead(
      await state.writeRepair({
        ...read.value.snapshot,
        stateHead: head,
        sequence: 2,
        updatedAt: T0 + 2000,
      }, head),
    );
    assert.equal(await readSidecarHead(), sidecarHead);
    const rewritten = await state.readRepair();
    assert(rewritten.ok && rewritten.value.status === "found");
    assert.deepEqual(rewritten.value.snapshot.work, [held]);
    assert.deepEqual(rewritten.value.snapshot.reservations, [charge]);
    assert.deepEqual(rewritten.value.snapshot.reviews, [historical]);
    assert.deepEqual(await candidate.read(REPO, key, "ready"), {
      ok: true,
      value: ready,
    });
  });
});
