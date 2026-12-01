import assert from "node:assert/strict";
import { asWorkItemId } from "../../src/contracts/brands.ts";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import {
  type IssueCandidateBoundV1,
  type IssueCandidateDeadV2,
  type IssueCandidateIntentV1,
  issueCandidateKey,
  type IssueCandidateReadyV1,
  type IssueCandidateRunningV1,
  nextIssueCandidateAttemptKey,
} from "../../src/contracts/issue-candidate-review.ts";
import type { RepositoryIdentityV1 } from "../../src/contracts/shared.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import type { ReviewResultV1 } from "../../src/github/review-result-contracts.ts";
import {
  clearIssueCandidateMode,
  holdIssueCandidate,
  markCandidateReviewAttempt,
  REVIEW_FIRST_MIGRATED_REF,
} from "../../src/repair/issue-candidate-markers.ts";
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
import { loadPriorRepairRuntime } from "../fixtures/review-first-prior-runtime/loader.ts";
import { appliedHead, repairSnapshot } from "./git-state-fixtures.ts";
import {
  gitRun,
  makeRemoteCtx,
  REPO,
  reservation,
  reviewReceipt,
  SHA1,
  SHA2,
  SHA3,
  T0,
  testGitEnv,
  workRecord,
} from "./helpers.ts";

const WORKSPACE = decodeURIComponent(
  new URL("../../", import.meta.url).pathname,
);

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

async function versionedRows() {
  const rows = await reviewRows();
  const attempt = {
    key: rows.key,
    previousKey: null,
    latestStartAt: T0 + 100,
    settleBy: T0 + 200,
  };
  const intent = { ...rows.intent, version: "v2" as const, attempt };
  const running = { ...rows.running, version: intent.version, attempt };
  const ready = { ...rows.ready, version: intent.version, attempt };
  const bound = {
    ...rows.bound,
    version: intent.version,
    attempt,
    readyDigest: await canonicalStringifySha256(ready),
  };
  const dead: IssueCandidateDeadV2 = {
    ...intent,
    phase: "dead",
    deadAt: attempt.settleBy,
    runningDigest: await canonicalStringifySha256(running),
    reason: "settle_deadline_expired",
  };
  return { key: rows.key, intent, running, ready, bound, dead };
}

interface Fixture {
  state: GitStateStore;
  candidate: GitIssueCandidateReviewStore;
  makeStore(runner?: GitRunnerV1): GitIssueCandidateReviewStore;
  runner: GitRunnerV1;
  root: string;
  remoteUrl: string;
  readSidecarHead(): Promise<string>;
}

async function withFixture(use: (fixture: Fixture) => Promise<void>) {
  const root = await Deno.makeTempDir({
    dir: WORKSPACE,
    prefix: "issue-candidate-review-",
  });
  try {
    const gitHome = `${root}/git-home`;
    await Deno.mkdir(gitHome);
    const env = testGitEnv(gitHome);
    const { remoteUrl } = await makeRemoteCtx(root, env);
    const runner = new DenoGitRunner(gitHome);
    const git = async (...args: string[]) => {
      const result = await gitRun(root, args, env);
      assert(result.ok, result.stderr);
      return result.stdout;
    };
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
      root,
      remoteUrl,
      readSidecarHead: () =>
        git("ls-remote", remoteUrl, ISSUE_CANDIDATE_REVIEW_REF),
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

Deno.test("issue review observations use the fetched snapshot when another target advances the journal", async (t) => {
  await withFixture(
    async ({ candidate, makeStore, runner, readSidecarHead }) => {
      const { key, intent, running, ready, bound } = await reviewRows();
      for (const row of [intent, running, ready, bound]) {
        assert.deepEqual(await candidate.append(row), {
          ok: true,
          value: "applied",
        });
      }
      for (const phase of ["ready", "bindings"] as const) {
        await t.step(phase, async () => {
          const other = await reviewRows({ ...REPO, name: `other-${phase}` });
          let advanced = false;
          let advancedHead = "";
          const observer = makeStore({
            async runGit(args, opts) {
              assert.notEqual(args[0], "push", "observations never write");
              if (args[0] === "fetch" && !advanced) {
                advanced = true;
                // The observer already looked up the old head. A sibling's
                // native completion now advances the shared ref before fetch.
                assert.deepEqual(await candidate.append(other.intent), {
                  ok: true,
                  value: "applied",
                });
                advancedHead = await readSidecarHead();
              }
              return runner.runGit(args, opts);
            },
          });
          assert.deepEqual(
            phase === "ready"
              ? await observer.read(REPO, key, "ready")
              : await observer.readBindings(REPO, key),
            { ok: true, value: phase === "ready" ? ready : [bound] },
          );
          assert.ok(advanced, "the lookup/fetch race was exercised");
          assert.equal(await readSidecarHead(), advancedHead);
        });
      }
    },
  );
});

Deno.test("issue review appends retain exact-head CAS when the journal advances during fetch", async () => {
  await withFixture(async ({ candidate, makeStore, runner }) => {
    const { key, intent, running } = await reviewRows();
    const other = await reviewRows({ ...REPO, name: "other-writer" });
    assert.deepEqual(await candidate.append(intent), {
      ok: true,
      value: "applied",
    });
    let advanced = false;
    const writer = makeStore({
      async runGit(args, opts) {
        assert.notEqual(args[0], "push", "a stale append must not publish");
        if (args[0] === "fetch" && !advanced) {
          advanced = true;
          assert.deepEqual(await candidate.append(other.intent), {
            ok: true,
            value: "applied",
          });
        }
        return runner.runGit(args, opts);
      },
    });
    assert.deepEqual(await writer.append(running), {
      ok: true,
      value: "conflict",
    });
    assert.ok(advanced);
    assert.deepEqual(await candidate.read(REPO, key, "running"), {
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

Deno.test("issue review journal seals an expired running attempt and retains the terminal row", async () => {
  await withFixture(async ({ candidate, makeStore }) => {
    const { key, intent, running, ready, dead } = await versionedRows();
    assert.deepEqual(await candidate.append(intent), {
      ok: true,
      value: "applied",
    });
    assert.deepEqual(await candidate.append(running), {
      ok: true,
      value: "applied",
    });
    const cold = makeStore();
    const nextKey = await nextIssueCandidateAttemptKey(key);
    const next: IssueCandidateIntentV1 = {
      ...intent,
      attempt: {
        key: nextKey,
        previousKey: key,
        latestStartAt: T0 + 300,
        settleBy: T0 + 400,
      },
      requestId: `issue-review:${nextKey}`,
      round: intent.round + 1,
      requestedAt: dead.deadAt,
      reservationId: "c".repeat(64),
    };
    assert(!(await cold.append(next)).ok);
    assert(!(await cold.append({ ...dead, deadAt: dead.deadAt - 1 })).ok);
    assert(!(await cold.append({ ...dead, runningDigest: null })).ok);
    assert.deepEqual(await cold.append(dead), { ok: true, value: "applied" });
    assert.deepEqual(await candidate.read(REPO, key, "dead"), {
      ok: true,
      value: dead,
    });
    assert(!(await cold.append(ready)).ok);
    assert(
      !(await cold.append({
        ...next,
        binding: { ...next.binding, tree: SHA1 },
      })).ok,
    );
    assert(!(await cold.append({ ...next, round: intent.round })).ok);
    assert(
      !(await cold.append({ ...next, reservationId: intent.reservationId })).ok,
    );
    assert.deepEqual(await cold.append(next), { ok: true, value: "applied" });
    assert.deepEqual(await candidate.read(REPO, nextKey, "intent"), {
      ok: true,
      value: next,
    });
    assert.deepEqual(await candidate.read(REPO, key, "running"), {
      ok: true,
      value: running,
    });
    assert.deepEqual(await candidate.read(REPO, key, "ready"), {
      ok: true,
      value: null,
    });
  });
});

Deno.test("issue review journal can expire a saved intent whose native start was never armed", async () => {
  await withFixture(async ({ candidate }) => {
    const { intent, running, dead } = await versionedRows();
    assert.deepEqual(await candidate.append(intent), {
      ok: true,
      value: "applied",
    });
    assert(!(await candidate.append(dead)).ok);
    assert.deepEqual(await candidate.append({ ...dead, runningDigest: null }), {
      ok: true,
      value: "applied",
    });
    assert(!(await candidate.append(running)).ok);
  });
});

Deno.test("issue review journal CAS keeps a durable ready result ahead of a racing death claim", async () => {
  await withFixture(async ({ candidate, makeStore, runner }) => {
    const rows = await versionedRows();
    for (const row of [rows.intent, rows.running]) {
      assert.deepEqual(await candidate.append(row), {
        ok: true,
        value: "applied",
      });
    }
    const death = makeStore({
      async runGit(args, opts) {
        if (args[0] === "push") {
          assert.deepEqual(await candidate.append(rows.ready), {
            ok: true,
            value: "applied",
          });
        }
        return runner.runGit(args, opts);
      },
    });
    assert.deepEqual(await death.append(rows.dead), {
      ok: true,
      value: "conflict",
    });
    assert.deepEqual(await candidate.read(REPO, rows.key, "ready"), {
      ok: true,
      value: rows.ready,
    });
    assert.deepEqual(await candidate.read(REPO, rows.key, "dead"), {
      ok: true,
      value: null,
    });
  });
});

Deno.test("issue review journal binds a V1 ready result to a replacement PR with one verified predecessor", async () => {
  await withFixture(async ({ candidate, makeStore }) => {
    const rows = await reviewRows();
    for (const row of [rows.intent, rows.running, rows.ready, rows.bound]) {
      assert.deepEqual(await candidate.append(row), {
        ok: true,
        value: "applied",
      });
    }
    const replacement: IssueCandidateBoundV1 = {
      ...rows.bound,
      pullRequestNumber: rows.bound.pullRequestNumber + 1,
      previousBindingDigest: await canonicalStringifySha256(rows.bound),
      reviewId: rows.bound.reviewId + 1,
      boundAt: rows.bound.boundAt + 1,
    };
    const cold = makeStore();
    assert.deepEqual(await cold.append(replacement), {
      ok: true,
      value: "applied",
    });
    assert(
      !(await cold.append({
        ...replacement,
        pullRequestNumber: replacement.pullRequestNumber + 1,
        reviewId: replacement.reviewId + 1,
      })).ok,
      "one predecessor must not authorize two replacement bindings",
    );
    assert.deepEqual(await cold.readBindings(REPO, rows.key), {
      ok: true,
      value: [rows.bound, replacement],
    });
    assert.deepEqual(await cold.read(REPO, rows.key, "bound"), {
      ok: true,
      value: rows.bound,
    });
    assert.deepEqual(
      await cold.read(REPO, rows.key, "bound", replacement.pullRequestNumber),
      {
        ok: true,
        value: replacement,
      },
    );
  });
});

Deno.test("pinned prior repair controller reads and writes every candidate journal stage offline", async (t) => {
  await withFixture(async (fixture) => {
    const { candidate, state, root, runner, remoteUrl, readSidecarHead } =
      fixture;
    const loaded = await loadPriorRepairRuntime(root, runner);
    const prior = new loaded.GitStateStore({
      remoteUrl,
      scratchDir: `${root}/prior-repair`,
      role: "repair",
      runner,
    });
    const rows = await versionedRows();
    const { binding, reservationId } = rows.intent;
    const implementationId = "f".repeat(64);
    const operationKey = `impl:${implementationId}`;
    const preserved = {
      operationKey,
      base: binding.base,
      head: binding.head,
      ref: await candidatePreservationRef(REPO, binding.taskId, operationKey),
    };
    const unheld = workRecord(binding.taskId, {
      source: {
        kind: "issue",
        id: String(binding.issueNumber),
        revision: SHA1,
      },
      related: { incidentId: null, issueNumber: binding.issueNumber },
      target: {
        base: binding.base,
        branch: candidateBranch(binding.taskId),
        checkpoint: null,
        head: binding.head,
        pr: null,
        candidateState: { preserved, publishedHead: null },
      },
      counters: { attempts: 2, retries: 1, reviewRounds: 1 },
    });
    const claim = {
      key: rows.key,
      attemptKey: rows.key,
      round: rows.intent.round,
    };
    const held = markCandidateReviewAttempt(unheld, claim, T0 + 1000);
    assert(
      held.evidence.some((item) =>
        item.ref === "artifact:issue-review-first/v2/candidate"
      ),
    );
    assert(
      !held.evidence.some((item) =>
        item.ref === "artifact:issue-review-first/v1/candidate"
      ),
    );
    const charge = reservation(reservationId, {
      taskId: held.id,
      head: binding.head,
      purpose: "review_request",
      attempt: rows.intent.round,
    });
    const historical = reviewReceipt("historical");
    appliedHead(
      await state.writeRepair(
        repairSnapshot({
          work: [held],
          reservations: [charge],
          reviews: [historical],
        }),
        null,
      ),
    );

    const checkpoint = async (
      mutate: (snapshot: RepairStateSnapshotV1) => RepairStateSnapshotV1,
    ) => {
      const read = await state.readRepair();
      assert(read.ok && read.value.status === "found");
      const { head, snapshot } = read.value;
      appliedHead(
        await state.writeRepair({
          ...mutate(snapshot),
          stateHead: head,
          sequence: snapshot.sequence + 1,
          updatedAt: snapshot.updatedAt + 1000,
        }, head),
      );
    };
    const priorRoundTrip = async (
      expected: WorkRecordV1,
      eligible: boolean,
    ) => {
      const ref = await readSidecarHead();
      assert(ref.length > 0);
      const current = await state.readRepair();
      const old = await prior.readRepair();
      assert(old.ok && old.value.status === "found");
      assert.deepEqual(old, current);
      const { head, snapshot } = old.value;
      const row = snapshot.work.find(({ id }) => id === expected.id);
      assert.deepEqual(row, expected);
      assert.equal(
        loaded.isEligible(expected, snapshot, T0 + 60_000),
        eligible,
      );
      const next = {
        ...snapshot,
        stateHead: head,
        sequence: snapshot.sequence + 1,
        updatedAt: snapshot.updatedAt + 1000,
      };
      appliedHead(await prior.writeRepair(next, head));
      const fresh = await state.readRepair();
      assert(fresh.ok && fresh.value.status === "found");
      assert.deepEqual(fresh.value.snapshot, next);
      assert.equal(await readSidecarHead(), ref);
    };

    for (const row of [rows.intent, rows.running, rows.ready]) {
      await t.step(`old reader and writer during ${row.phase}`, async () => {
        assert.deepEqual(await candidate.append(row), {
          ok: true,
          value: "applied",
        });
        await priorRoundTrip(held, false);
        assert.deepEqual(await candidate.read(REPO, rows.key, row.phase), {
          ok: true,
          value: row,
        });
      });
    }
    const published: WorkRecordV1 = {
      ...held,
      target: {
        ...held.target,
        pr: rows.bound.pullRequestNumber,
        candidateState: { preserved, publishedHead: binding.head },
      },
    };
    await t.step(
      "old reader and writer after PR binding before the V1 receipt",
      async () => {
        assert.deepEqual(await candidate.append(rows.bound), {
          ok: true,
          value: "applied",
        });
        await checkpoint((snapshot) => ({ ...snapshot, work: [published] }));
        await priorRoundTrip(published, false);
      },
    );
    const delivery: WorkRecordV1 = {
      ...clearIssueCandidateMode(published),
      nextStep: "delivery",
      wait: null,
      counters: { ...held.counters, reviewRounds: rows.ready.round },
    };
    await t.step("old reader and writer after the V1 receipt", async () => {
      const receipt = reviewReceipt("accepted", {
        outcome: "completed",
        observedReviewer: historical.expectedReviewer,
        resultId: rows.ready.execution.resultId,
        pullRequest: {
          number: rows.bound.pullRequestNumber,
          head: binding.head,
          base: binding.base,
        },
        completedAt: T0 + 1800,
        taskAcceptance: rows.ready.result.taskAcceptance,
      });
      await checkpoint((snapshot) => ({
        ...snapshot,
        work: [delivery],
        reviews: [receipt, historical],
        reservations: [{
          ...charge,
          outcome: "submitted",
          settledAt: T0 + 1000,
        }],
      }));
      await priorRoundTrip(delivery, true);
    });

    await t.step(
      "old reader and writer with pending preservation",
      async () => {
        const id = asWorkItemId("issue-2");
        const pending = holdIssueCandidate({
          ...unheld,
          id,
          source: { ...unheld.source, id: "2" },
          related: { ...unheld.related, issueNumber: 2 },
          target: {
            ...unheld.target,
            branch: candidateBranch(id),
            candidateState: { preserved: null, publishedHead: null },
          },
          intent: {
            kind: "candidate_preservation",
            key: operationKey,
            startedAt: T0 + 1000,
            branch: await candidatePreservationRef(REPO, id, operationKey),
            expectedHead: binding.head,
            observedBase: binding.base,
            pr: null,
            requestId: implementationId,
            resultId: null,
          },
        }, T0 + 1000);
        await checkpoint((snapshot) => ({
          ...snapshot,
          work: [...snapshot.work, pending],
          reservations: [
            ...snapshot.reservations,
            reservation(implementationId, {
              taskId: pending.id,
              head: binding.base,
              attempt: pending.counters.attempts,
              outcome: "submitted",
              settledAt: T0 + 1000,
            }),
          ],
        }));
        await priorRoundTrip(pending, false);
      },
    );
    await t.step("old reader and writer with a migrated CI wait", async () => {
      const id = asWorkItemId("issue-3");
      const migrated: WorkRecordV1 = {
        ...unheld,
        id,
        source: { ...unheld.source, id: "3" },
        related: { ...unheld.related, issueNumber: 3 },
        target: { ...unheld.target, pr: 30, branch: candidateBranch(id) },
        evidence: [{ kind: "review_receipt", ref: REVIEW_FIRST_MIGRATED_REF }],
        wait: { reason: "ci_pending", since: T0 + 1000, until: T0 + 2000 },
      };
      await checkpoint((snapshot) => ({
        ...snapshot,
        work: [...snapshot.work, migrated],
      }));
      await priorRoundTrip(migrated, true);
    });
    await t.step(
      "old reader and writer with a charged dead attempt",
      async () => {
        const id = asWorkItemId("issue-4");
        const nextBinding = { ...binding, taskId: id, issueNumber: 4 };
        const key = await issueCandidateKey(nextBinding);
        const deadIntent: IssueCandidateIntentV1 = {
          ...rows.intent,
          binding: nextBinding,
          attempt: { ...rows.intent.attempt, key },
          requestId: `issue-review:${key}`,
          reservationId: "e".repeat(64),
        };
        const dead: IssueCandidateDeadV2 = {
          ...deadIntent,
          phase: "dead",
          deadAt: rows.dead.deadAt,
          runningDigest: null,
          reason: "settle_deadline_expired",
        };
        for (const row of [deadIntent, dead]) {
          assert.deepEqual(await candidate.append(row), {
            ok: true,
            value: "applied",
          });
        }
        const deadClaim = { key, attemptKey: key, round: rows.intent.round };
        const failed = markCandidateReviewAttempt(
          {
            ...unheld,
            id,
            source: { ...unheld.source, id: "4" },
            related: { ...unheld.related, issueNumber: 4 },
            target: { ...unheld.target, branch: candidateBranch(id) },
            counters: { ...held.counters, reviewRounds: rows.intent.round },
          },
          deadClaim,
          T0 + 1000,
        );
        await checkpoint((snapshot) => ({
          ...snapshot,
          work: [...snapshot.work, failed],
          reservations: [
            ...snapshot.reservations,
            reservation(deadIntent.reservationId, {
              taskId: id,
              head: binding.head,
              purpose: "review_request",
              attempt: deadIntent.round,
              outcome: "ambiguous",
              settledAt: T0 + 1000,
            }),
          ],
        }));
        await priorRoundTrip(failed, false);
        assert.deepEqual(await candidate.read(REPO, key, "dead"), {
          ok: true,
          value: dead,
        });
        assert.deepEqual(await candidate.read(REPO, rows.key, "bound"), {
          ok: true,
          value: rows.bound,
        });
      },
    );
  });
});
