import assert from "node:assert/strict";
import { asWorkItemId, type GitSha } from "../../src/contracts/brands.ts";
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

interface Fixture {
  state: GitStateStore;
  candidate: GitIssueCandidateReviewStore;
  makeStore(runner?: GitRunnerV1): GitIssueCandidateReviewStore;
  runner: GitRunnerV1;
  root: string;
  remoteUrl: string;
  git(...args: string[]): Promise<string>;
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
      git,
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

const PRIOR_RUNTIME = "93978391c8ca0f299e23411d85466b8f79eb94fc";
const PRIOR_REPAIR_STATE_REF = "refs/heads/sentinel-state/repair";

/** Feed the raw Git rows to the frozen reader, independently of current decoding. */
async function readFrozenRepairFixture(
  { git, remoteUrl }: Fixture,
  head: GitSha,
) {
  const gitState = (...args: string[]) => git("--git-dir", remoteUrl, ...args);
  const manifest = JSON.parse(await gitState("show", `${head}:manifest.json`));
  assert.deepEqual(Object.keys(manifest).sort(), [
    "kind",
    "sequence",
    "stateHead",
    "updatedAt",
    "version",
  ]);
  assert.equal(manifest.kind, "repair_state_manifest");
  const groups: Record<string, unknown[]> = {
    incidents: [],
    evidence: [],
    work: [],
    reservations: [],
    reviews: [],
    replays: [],
    releaseRequests: [],
    githubCooldowns: [],
    attemptMemory: [],
    lessons: [],
  };
  const tree = await gitState("ls-tree", "-r", head);
  for (const line of tree.trim().split("\n")) {
    const entry = /^100644 blob [a-f0-9]{40}\t(.+)$/.exec(line);
    assert(entry, "prior repair tree contains a non-regular record");
    const path = entry[1];
    if (path === "manifest.json") continue;
    const match = /^([a-zA-Z]+)\/[a-f0-9]{64}\.json$/.exec(path);
    assert(match, `unexpected prior repair state path ${path}`);
    (groups[match[1]] ??= []).push(
      JSON.parse(await gitState("show", `${head}:${path}`)),
    );
  }
  return parsePriorSnapshot({
    ...manifest,
    ...groups,
    kind: "repair_state_snapshot",
  });
}

/** Exercise the unchanged prior controller whenever its Git object is local. */
async function archivePriorRuntime({ root, runner, remoteUrl }: Fixture) {
  const env = { GIT_NO_LAZY_FETCH: "1" };
  const present = await runner.runGit(
    ["cat-file", "-e", `${PRIOR_RUNTIME}^{commit}`],
    { cwd: WORKSPACE, env },
  );
  if (!present.ok) return null;
  const archive = await runner.runGit(
    ["archive", "--format=tar", PRIOR_RUNTIME, "src"],
    { cwd: WORKSPACE, env, rawOutput: true },
  );
  assert(archive.ok && archive.stdoutBytes);
  const dir = `${root}/prior`;
  const tarPath = `${root}/prior.tar`;
  await Deno.mkdir(dir);
  await Deno.writeFile(tarPath, archive.stdoutBytes);
  const extracted = await new Deno.Command("tar", {
    args: ["-xf", tarPath, "-C", dir],
    clearEnv: true,
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(extracted.success, new TextDecoder().decode(extracted.stderr));
  const [{ GitStateStore: OldGitStateStore }, { isEligible }] = await Promise
    .all([
      import(`${dir}/src/state/mod.ts`) as Promise<
        typeof import("../../src/state/mod.ts")
      >,
      import(`${dir}/src/repair/selection.ts`) as Promise<
        typeof import("../../src/repair/selection.ts")
      >,
    ]);
  return {
    state: new OldGitStateStore({
      remoteUrl,
      scratchDir: `${root}/prior-repair`,
      role: "repair",
      runner,
    }),
    isEligible,
  };
}

Deno.test("prior repair state format and hold survive a separate review journal", async (t) => {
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
  await withFixture(async (gitFixture) => {
    const { candidate, state, readSidecarHead } = gitFixture;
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
    const prior = await readFrozenRepairFixture(gitFixture, head);
    assert.deepEqual(prior.work, [held]);
    assert.deepEqual(prior.reservations, [charge]);
    assert.deepEqual(prior.reviews, [historical]);
    assert(!priorEligible(prior.work[0], prior, T0 + 86_400_000));
    assert(priorEligible(unheld, prior, T0 + 86_400_000));

    const checkRewrite = async (writer: GitStateStore) => {
      const read = await writer.readRepair();
      assert(read.ok && read.value.status === "found");
      const { snapshot, head: previous } = read.value;
      assert.deepEqual(snapshot.work, [held]);
      assert.deepEqual(snapshot.reservations, [charge]);
      assert.deepEqual(snapshot.reviews, [historical]);
      const nextHead = appliedHead(
        await writer.writeRepair({
          ...snapshot,
          stateHead: previous,
          sequence: snapshot.sequence + 1,
          updatedAt: snapshot.updatedAt + 1000,
        }, previous),
      );
      assert.equal(
        (await gitFixture.git(
          "ls-remote",
          gitFixture.remoteUrl,
          PRIOR_REPAIR_STATE_REF,
        )).trim(),
        `${nextHead}\t${PRIOR_REPAIR_STATE_REF}`,
      );
      const rewritten = await readFrozenRepairFixture(gitFixture, nextHead);
      assert.deepEqual(rewritten.work, [held]);
      assert.deepEqual(rewritten.reservations, [charge]);
      assert.deepEqual(rewritten.reviews, [historical]);
      assert.equal(await readSidecarHead(), sidecarHead);
      assert.deepEqual(await candidate.read(REPO, key, "ready"), {
        ok: true,
        value: ready,
      });
    };
    await t.step("repair rewrite preserves the separate Git ref", async () => {
      await checkRewrite(state);
    });
    const archived = await archivePriorRuntime(gitFixture);
    if (archived !== null) {
      await t.step(
        `archived ${PRIOR_RUNTIME.slice(0, 12)} skips and rewrites held work`,
        async () => {
          assert(!archived.isEligible(held, prior, T0 + 86_400_000));
          assert(archived.isEligible(unheld, prior, T0 + 86_400_000));
          await checkRewrite(archived.state);
        },
      );
    }
  });
});
