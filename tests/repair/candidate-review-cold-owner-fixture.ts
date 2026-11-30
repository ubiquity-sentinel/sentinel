import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import type { GitSha } from "../../src/contracts/brands.ts";
import type {
  GitHubIssueV1,
  GitHubPort,
  GitHubPullRequestV1,
} from "../../src/contracts/ports.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { CandidateReviewService } from "../../src/github/candidate-review-service.ts";
import { GitReviewSnapshot } from "../../src/github/review-snapshot.ts";
import { candidateReviewAttempt } from "../../src/repair/issue-candidate-markers.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { GitIssueCandidateReviewStore } from "../../src/state/issue-candidate-review-store.ts";
import { createRepairStateStore } from "../../src/state/mod.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import { FakeCooldownGate } from "../github/helpers.ts";
import { REPO, SHA1 } from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeReplay,
  repairConfigs,
} from "./helpers.ts";

export interface ColdOwnerFixtureInput {
  temporary: string;
  remoteUrl: string;
  base: GitSha;
  head: GitSha;
  tree: GitSha;
  issue: GitHubIssueV1;
  settleBy: number;
}

export interface ColdOwnerFixtureOutput {
  pull: GitHubPullRequestV1;
  now: number;
}

async function resume({
  temporary,
  remoteUrl,
  base,
  head,
  tree,
  issue,
  settleBy,
}: ColdOwnerFixtureInput): Promise<ColdOwnerFixtureOutput> {
  const clock = new FakeClock(settleBy - 1);
  const source = `${temporary}/target`;
  const journal = new GitIssueCandidateReviewStore({
    remoteUrl,
    scratchDir: `${temporary}/cold-journal`,
    runner: new DenoGitRunner(`${temporary}/git-home`),
  });
  const state = Object.assign(
    createRepairStateStore({
      remoteUrl,
      scratchDir: `${temporary}/cold-state`,
    }),
    { issueCandidateReviews: journal },
  );
  const starting = await state.readRepair();
  assert.ok(starting.ok && starting.value.status === "found");
  const record = starting.value.snapshot.work[0];
  const preserved = record.target.candidateState?.preserved;
  assert.ok(preserved && preserved.head === head);
  const github: FakeGithub & GitHubPort = new FakeGithub({
    issues: [issue],
    openIssues: [],
    baseSha: base,
    candidateLifecycle: { refs: { [preserved.ref]: head } },
    checks: [],
  });
  let owner: "live" | "ended" | "unavailable" = "ended";
  let ownerChecks = 0;
  let runFailure: string | null = null;
  const session = new ScriptedCodexSession();
  const service = new CandidateReviewService({
    repository: REPO,
    baseBranch: "development",
    controllerRevision: SHA1,
    ownerRunId: "fresh-review-owner",
    clock,
    state,
    store: journal,
    acquireReviewCheckout: () => () => {},
    readOwnerStatus(running) {
      ownerChecks++;
      assert.equal(running.execution.ownerRunId, "fixture-controller-run");
      return Promise.resolve(
        owner === "unavailable"
          ? portError("unavailable", "fixture owner proof unavailable")
          : portOk(owner),
      );
    },
    client: {
      readIssue: github.readIssue.bind(github),
      readPullRequest: github.readPullRequest.bind(github),
      readCommitTree: () => Promise.resolve(portOk(tree)),
    },
    snapshot: new GitReviewSnapshot({
      repositoryDir: source,
      trustedPath: "/usr/local/bin:/usr/bin:/bin",
    }),
    reviewer: {
      prepare(request) {
        assert.ok(request.task);
        const { issueNumber, digest } = request.task;
        session.plan = (scripted) => {
          scripted.emit(
            "item/completed",
            agentMessage(
              scripted.turnId,
              "fresh-owner-exit",
              JSON.stringify({
                verdict: "clean",
                summary: "The account title is present.",
                findings: [],
                taskAcceptance: {
                  issueNumber,
                  taskDigest: digest,
                  verdict: "fulfilled",
                  evidence: ["The application renders the committed title."],
                },
              }),
            ),
          );
          scripted.emit("turn/completed", turnCompleted(scripted.turnId));
        };
        return makeReviewer(session, {
          sessionCwd: source,
          now: () => clock.now(),
        }).prepare(request);
      },
    },
    restoreCandidate: () => Promise.resolve(portOk(undefined)),
  });
  const create = github.createPullRequest.bind(github);
  Object.assign(github, {
    readCommitTree: () => Promise.resolve(portOk(tree)),
    publicationIdentity: github.reviewerIdentity,
    async createPullRequest(input: Parameters<typeof create>[0]) {
      const created = await create(input);
      if (created.ok && created.value.number !== null) {
        const pull = github.candidatePullRequests.get(created.value.number);
        assert.ok(pull);
        github.candidatePullRequests.set(pull.number, {
          ...pull,
          author: github.reviewerIdentity,
        });
      }
      return created;
    },
    issueCandidateReview: {
      async run(input: Parameters<CandidateReviewService["run"]>[0]) {
        const result = await service.run(input);
        runFailure = result.ok ? null : result.error.detail;
        return result;
      },
      restore: service.restore.bind(service),
      recover: service.recover.bind(service),
      owns: service.owns.bind(service),
      ownerStatus: service.ownerStatus.bind(service),
      publish: () =>
        Promise.resolve(portError("unavailable", "fixture publisher wait")),
    },
  });
  const configs = repairConfigs({
    sessionBound: { maxDurationMs: 240_000, maxOutputChars: 200_000 },
  });
  const budget = new RollingStartBudget({ clock, state, configs });
  const run = async () => {
    const outcome = await runRepairCycle({
      clock,
      state,
      configs,
      controllerSha: SHA1,
      github,
      githubCooldown: new FakeCooldownGate(),
      incidents: new FakeIncidents(),
      replay: new FakeReplay(),
      model: {
        runModel: () => {
          throw new Error("unexpected implementation");
        },
      },
      budget,
      ciMinutes: INACTIVE_CI_MINUTES,
      issueReviewFirst: true,
    }, { deadline: clock.now() + 60 * 60_000, stepLimit: 16 });
    assert.ok(
      outcome.status === "idle" || outcome.status === "margin",
      JSON.stringify(outcome),
    );
  };
  const assertUnstarted = async () => {
    assert.equal(session.turnStarts(), 0);
    const observed = await state.readRepair();
    assert.ok(observed.ok && observed.value.status === "found");
    assert.equal(
      observed.value.snapshot.reservations.filter((row) =>
        row.purpose === "review_request"
      ).length,
      1,
    );
  };

  await run();
  await assertUnstarted();
  clock.advance(2);
  owner = "unavailable";
  await run();
  owner = "live";
  await run();
  await assertUnstarted();
  owner = "ended";
  await run();
  if (session.turnStarts() !== 1) {
    const observed = await state.readRepair();
    assert.ok(observed.ok && observed.value.status === "found");
    const current = observed.value.snapshot.work[0];
    const currentAttempt = candidateReviewAttempt(current);
    const priorAttempt = candidateReviewAttempt(record);
    const terminal = priorAttempt === null
      ? null
      : await journal.read(REPO, priorAttempt.attemptKey, "dead");
    assert.equal(
      session.turnStarts(),
      1,
      JSON.stringify({
        ownerChecks,
        runFailure,
        currentAttempt,
        terminal: terminal?.ok ? terminal.value?.phase : terminal?.error,
        rounds: current.counters.reviewRounds,
        charges: observed.value.snapshot.reservations.filter((row) =>
          row.purpose === "review_request"
        ).map(({ attempt, outcome }) => [attempt, outcome]),
      }),
    );
  }
  assert.equal(github.candidatePullRequests.size, 1);
  const [pull] = github.candidatePullRequests.values();
  return { pull, now: clock.now() };
}

if (import.meta.main) {
  const input: ColdOwnerFixtureInput = JSON.parse(
    await new Response(Deno.stdin.readable).text(),
  );
  console.log(JSON.stringify(await resume(input)));
}
