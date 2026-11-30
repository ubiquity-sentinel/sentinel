import assert from "node:assert/strict";
import {
  isInflightPreservation,
  preserveBlockedCandidate,
} from "../../ops/hosted-autonomy-blocked-candidate.ts";
import { createHostedCandidateRecoveryPort } from "../../ops/hosted-autonomy-candidate-port.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import { asWorkItemId, type GitSha } from "../../src/contracts/brands.ts";
import { portOk } from "../../src/contracts/ports.ts";
import type {
  CandidatePreservationV1,
  WorkRecordV1,
} from "../../src/contracts/work-record.ts";
import { DenoGitExecutor } from "../../src/github/git-executor.ts";
import {
  publishRepairFanoutOrNone,
  readRepairFanoutPlan,
} from "../../src/host/repair-fanout-host.ts";
import {
  holdIssueCandidate,
  isIssueCandidateHeld,
  isIssueCandidateMode,
  markCandidateReviewAttempt,
  pendingIssueCandidatePreservation,
} from "../../src/repair/issue-candidate-markers.ts";
import { candidateBranch } from "../../src/repair/keys.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { executeCandidatePreservation } from "../../src/repair/loop-preservation.ts";
import {
  bypassLegacyReviewFirstCi,
  isReviewFirstMigrated,
} from "../../src/repair/loop-review-first-migration.ts";
import { loadSnapshot } from "../../src/repair/loop-state.ts";
import type { RepairCycleDepsV1 } from "../../src/repair/loop-types.ts";
import {
  delegatedRecordsV1,
  repairFanoutPlanDigestV1,
} from "../../src/repair/repair-fanout-plan.ts";
import { classifyReviewFirstMigration } from "../../src/repair/review-first-migration-classification.ts";
import { isEligible } from "../../src/repair/selection.ts";
import { isEligible as priorIsEligible } from "../fixtures/review-first-prior-selection.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
  repairConfigs,
} from "../repair/helpers.ts";
import { exactOpenPr } from "../repair/loop-candidate-fixtures.ts";
import { OLD_STAMP } from "../repair/repository-pass-rig.ts";
import { SHA1, SHA2, SHA3, T0, workRecord } from "../state/helpers.ts";
import {
  BRANCH,
  commitIn,
  FakeGate,
  makeCandidateCtx,
  SELF_REPO,
  snapshot,
} from "./actions-candidates-fixture.ts";
import {
  CANDIDATE_OPERATION_KEY,
  candidateFor,
  PRESERVATION_ID,
  RealRefHttp,
  remoteSha,
  submittedReservation,
} from "./actions-candidates-preservation-fixture.ts";

const NOW = T0 + 2_000;
const PR = 41;
const APP = "ubiquity-sentinel[bot]";
const TASK = asWorkItemId("issue-1");
const config = repairConfigs({
  repository: SELF_REPO,
  adapter: { kind: "github" },
})[0];
const BASE_REF = "refs/heads/development";

function pendingRecord(
  candidate: CandidatePreservationV1,
  publishedHead: GitSha | null,
  pr: number | null,
  issueNumber = 1,
): WorkRecordV1 {
  const task = asWorkItemId(`issue-${issueNumber}`);
  const record = workRecord(task, {
    repository: SELF_REPO,
    source: {
      kind: "issue",
      id: String(issueNumber),
      revision: candidate.base,
    },
    related: { issueNumber, incidentId: null },
    target: {
      base: candidate.base,
      branch: candidateBranch(task),
      checkpoint: null,
      head: candidate.head,
      pr,
      candidateState: { preserved: null, publishedHead },
    },
    counters: { attempts: 1, retries: 0, reviewRounds: 0 },
    intent: {
      kind: "candidate_preservation",
      key: candidate.operationKey,
      startedAt: NOW - 1,
      branch: candidate.ref,
      expectedHead: candidate.head,
      observedBase: candidate.base,
      pr: null,
      requestId: PRESERVATION_ID,
      resultId: null,
    },
    stepInputs: OLD_STAMP,
  });
  return holdIssueCandidate(record, NOW);
}

function priorAcknowledgement(
  record: WorkRecordV1,
  preserved: CandidatePreservationV1,
): WorkRecordV1 {
  // The prior maintenance writer spreads the old row, attaches the exact
  // descriptor, and clears the wait and intent without interpreting evidence.
  return {
    ...record,
    intent: null,
    wait: null,
    target: {
      ...record.target,
      candidateState: {
        preserved,
        publishedHead: record.target.candidateState!.publishedHead,
      },
    },
  };
}

function stateWith(
  work: WorkRecordV1[],
  reservations: NonNullable<MemoryState["repair"]>["reservations"] = [],
): MemoryState {
  const state = new MemoryState();
  state.repair = snapshot(work, reservations);
  state.repairHead = SHA1;
  return state;
}

function cycleDeps(
  state: MemoryState,
  github: RepairCycleDepsV1["github"],
  clock: FakeClock,
  gate = new FakeGate(),
): RepairCycleDepsV1 {
  return {
    issueReviewFirst: true,
    state,
    github,
    clock,
    githubCooldown: gate,
    configs: [config],
    controllerSha: SHA3,
    incidents: new FakeIncidents(),
    replay: new FakeReplay(),
    model: new FakeModel(),
    budget: new RollingStartBudget({ clock, state, configs: [config] }),
    ciMinutes: INACTIVE_CI_MINUTES,
  };
}

Deno.test("review-first scheduling: hosted fanout keeps pending, reviewing and legacy migration work with the trusted runtime", async () => {
  const preservation = await candidateFor(
    TASK,
    SHA1,
    SHA3,
    CANDIDATE_OPERATION_KEY,
  );
  const pending = pendingRecord(preservation, null, null);
  const reviewingCandidate = await candidateFor(
    asWorkItemId("issue-2"),
    SHA1,
    SHA2,
    CANDIDATE_OPERATION_KEY,
  );
  const reviewing = markCandidateReviewAttempt(
    priorAcknowledgement(
      pendingRecord(reviewingCandidate, null, null, 2),
      reviewingCandidate,
    ),
    { key: "d".repeat(64), round: 1 },
    NOW,
  );
  const legacy = workRecord("issue-3", {
    repository: SELF_REPO,
    target: {
      base: SHA1,
      branch: candidateBranch(asWorkItemId("issue-3")),
      checkpoint: null,
      head: SHA2,
      pr: PR,
    },
    wait: { reason: "ci_pending", since: NOW, until: NOW + 1_000 },
    stepInputs: OLD_STAMP,
  });
  const unrelated = workRecord("issue-4", {
    repository: SELF_REPO,
    stepInputs: OLD_STAMP,
  });
  const state = stateWith([pending, reviewing, legacy, unrelated]);
  const run = { runId: 41, runAttempt: 1 };
  const root = await Deno.makeTempDir({
    dir: Deno.cwd(),
    prefix: "review-first-fanout-",
  });
  try {
    const artifactRoot = root + "/.sentinel-matrix";
    const output = root + "/output";
    const plan = await publishRepairFanoutOrNone({
      issueReviewFirst: true,
      state,
      configs: [config],
      run,
      artifactRoot,
      output,
    });
    assert.ok(plan);
    const digest = await repairFanoutPlanDigestV1(plan);
    const recovered = await readRepairFanoutPlan(artifactRoot, digest, run);
    assert.deepEqual(recovered, plan);
    assert.deepEqual([...delegatedRecordsV1(recovered)], [unrelated.id]);
    assert.match(await Deno.readTextFile(output), /hasRepairCells=true/);
    assert.equal(state.repairWrites, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("review-first scheduling: regular and maintenance custody acknowledge the same exact preserved successor", async (t) => {
  const git = await makeCandidateCtx();
  try {
    const sourcePath = git.tmp + "/work";
    const scratch = git.tmp + "/home";
    const successor = await commitIn(sourcePath, git.env, "successor");
    const candidate = await candidateFor(
      TASK,
      git.base,
      successor,
      CANDIDATE_OPERATION_KEY,
    );
    const pending = pendingRecord(candidate, git.head, PR);
    const charge = submittedReservation(pending);
    const clock = new FakeClock(NOW);
    const remoteUrl = `file://${git.bare}`;
    const refs = new RealRefHttp(
      new DenoGitExecutor({
        localDir: sourcePath,
        remoteUrl,
        gitHome: scratch,
        gitPath: "git",
      }),
    );
    assert.equal(pending.wait?.reason, "unavailable");
    assert.equal(pending.wait?.until, null);
    assert.ok(pendingIssueCandidatePreservation(pending));
    assert.equal(pending.evidence.length, 1);
    const pendingRef = pending.evidence[0].ref;
    assert.equal(isIssueCandidateMode(pending), false);
    assert.equal(isReviewFirstMigrated(pending), false);
    assert.ok(isInflightPreservation(pending));
    const makePort = (state: MemoryState, gate: FakeGate) =>
      createHostedCandidateRecoveryPort({
        state,
        clock,
        gate,
        config,
        token: "offline-test",
        http: refs.transport,
        sourcePath,
        scratch,
        remoteUrl,
      });

    await t.step(
      "legacy maintenance rejects a manual wait before ref access",
      async () => {
        const wrong = {
          ...pending,
          wait: { ...pending.wait!, reason: "manual" as const },
        };
        const state = stateWith([wrong], [charge]);
        const denied = await makePort(state, new FakeGate()).readRef(
          candidate.ref,
        );
        assert.equal(isInflightPreservation(wrong), false);
        assert.equal(denied.ok, false);
        assert.deepEqual(refs.paths, []);
        assert.equal(await remoteSha(git, candidate.ref), null);
      },
    );

    for (const surface of ["regular", "maintenance"] as const) {
      await t.step(surface, async () => {
        const state = stateWith([pending], [charge]);
        const gate = new FakeGate();
        const port = makePort(state, gate);
        const before = await port.readRef(candidate.ref);
        assert.ok(before.ok, JSON.stringify(before));
        assert.equal(
          before.value?.sha ?? null,
          surface === "regular" ? null : successor,
        );
        assert.equal(priorIsEligible(pending, state.repair!, NOW), false);
        assert.equal(isEligible(pending, state.repair!, NOW), true);
        if (surface === "regular") {
          const deps = cycleDeps(state, port, clock, gate);
          const context = await loadSnapshot(deps, {
            modelCutoff: NOW,
            runDeadline: NOW + 60_000,
          });
          assert.ok(context);
          assert.deepEqual(
            await executeCandidatePreservation(deps, context, pending),
            { kind: "progress" },
          );
        } else {
          assert.equal(
            await preserveBlockedCandidate({
              record: pending,
              state,
              github: port,
              clock,
              readbackFailure: () =>
                new Error("fixture acknowledgment mismatch"),
            }),
            "preserved",
          );
        }
        const acknowledged = state.repair!.work[0];
        assert.equal(state.repairWrites, 1);
        assert.equal(acknowledged.nextStep, "work");
        assert.equal(acknowledged.intent, null);
        assert.deepEqual(acknowledged.wait, {
          reason: "manual",
          since: NOW,
          until: null,
        });
        assert.equal(pendingIssueCandidatePreservation(acknowledged), false);
        assert.equal(
          acknowledged.evidence.some(({ ref }) => ref === pendingRef),
          false,
        );
        assert.ok(isIssueCandidateHeld(acknowledged));
        assert.ok(isIssueCandidateMode(acknowledged));
        assert.deepEqual(acknowledged.target.candidateState, {
          preserved: candidate,
          publishedHead: git.head,
        });
        assert.deepEqual(state.repair!.reservations, [charge]);
        assert.equal(await remoteSha(git, candidate.ref), successor);
        assert.equal(await remoteSha(git, `refs/heads/${BRANCH}`), git.head);
        const reviewing = markCandidateReviewAttempt(
          acknowledged,
          { key: "d".repeat(64), round: 1 },
          NOW,
        );
        assert.equal(
          priorIsEligible(reviewing, state.repair!, NOW + 86_400_000),
          false,
        );
        assert.equal(isEligible(reviewing, state.repair!, NOW), true);
      });
    }
  } finally {
    await git.cleanup();
  }
});

Deno.test("review-first scheduling: work acknowledged by the prior controller reenters the correct new stage", async (t) => {
  const candidate = await candidateFor(
    TASK,
    SHA1,
    SHA3,
    CANDIDATE_OPERATION_KEY,
  );
  const pending = pendingRecord(candidate, SHA2, PR);
  const old = priorAcknowledgement(pending, candidate);
  const charge = submittedReservation(old);

  for (
    const { name, head, wait, stage } of [
      {
        name: "unpublished successor is held",
        head: SHA2,
        wait: null,
        stage: "candidate",
      },
      {
        name: "published PR waiting for CI migrates",
        head: SHA3,
        wait: { reason: "ci_pending", since: T0, until: NOW - 1 },
        stage: "migration",
      },
      {
        name: "published PR without a legacy wait reaches ordinary CI",
        head: SHA3,
        wait: null,
        stage: "ordinary",
      },
    ] as const
  ) {
    await t.step(name, async () => {
      const row = {
        ...old,
        wait,
        target: {
          ...old.target,
          candidateState: { preserved: candidate, publishedHead: head },
        },
      };
      const state = stateWith([row], [charge]);
      assert.equal(isIssueCandidateMode(row), false);
      assert.equal(isReviewFirstMigrated(row), false);
      assert.deepEqual(row.evidence, pending.evidence);
      assert.equal(priorIsEligible(row, state.repair!, NOW), true);
      const branch = candidateBranch(TASK);
      const github = Object.assign(
        new FakeGithub({
          issues: [{ number: 1, title: "Keep the display title consistent" }],
          checks: [],
          candidateLifecycle: {
            prepareBaseRefresh: () =>
              assert.fail("the exact live base did not move"),
            refs: {
              [BASE_REF]: SHA1,
              [`refs/heads/${branch}`]: head,
              [candidate.ref]: SHA3,
            },
            pullRequests: [{
              ...exactOpenPr(PR, head, branch),
              author: APP,
              body: "Resolves #1",
            }],
          },
        }),
        {
          publicationIdentity: APP,
          issueCandidateReview: {
            restore: () => Promise.resolve(portOk(undefined)),
            run: () => assert.fail("adoption cannot start candidate review"),
            recover: () => assert.fail("adoption cannot recover a review"),
            publish: () => assert.fail("adoption cannot publish a review"),
          },
        },
      );
      const stepped: string[] = [];
      const result = await runRepairCycle(
        cycleDeps(state, github, new FakeClock(NOW)),
        {
          deadline: NOW + 60 * 60_000,
          stepLimit: 1,
          onStep: (id) => stepped.push(id),
        },
      );
      assert.equal(result.status, "step_limit", JSON.stringify(result));
      const current = state.repair!.work[0];
      assert.equal(current.target.pr, PR);
      assert.deepEqual(
        current.target.candidateState,
        row.target.candidateState,
      );
      assert.deepEqual(state.repair!.reservations, [charge]);
      assert.deepEqual(github.pushes, []);
      assert.equal(github.calls.includes("createPr"), false);
      assert.equal(github.calls.includes("requestReview"), false);
      if (stage === "migration") {
        assert.deepEqual(stepped, []);
        assert.ok(bypassLegacyReviewFirstCi(current, state.repair!));
        assert.equal(current.wait, null);
      } else if (stage === "candidate") {
        assert.deepEqual(stepped, []);
        assert.ok(isIssueCandidateMode(current));
        assert.ok(isIssueCandidateHeld(current));
        assert.equal(current.wait?.reason, "manual");
      } else {
        assert.deepEqual(stepped, [TASK]);
        assert.equal(isReviewFirstMigrated(current), false);
        assert.equal(bypassLegacyReviewFirstCi(current, state.repair!), false);
        assert.equal(current.wait?.reason, "ci_pending");
      }
    });
  }
});

Deno.test("review-first scheduling: prior review history with an ambiguous publication stays ordinary", async (t) => {
  const candidate = await candidateFor(
    TASK,
    SHA1,
    SHA3,
    CANDIDATE_OPERATION_KEY,
  );
  const prior = (head: GitSha | null, pr: number | null) =>
    priorAcknowledgement(pendingRecord(candidate, head, pr), candidate);
  const published = prior(SHA3, null);
  const orphanUncertain = prior(null, null);
  const successor = prior(SHA2, PR);
  const knownCompletion = {
    kind: "review_receipt" as const,
    ref: "artifact:issue-review-first/v1/bound/" +
      ["a".repeat(64), "b".repeat(64), PR].join("/"),
  };
  const boundReviewed: WorkRecordV1 = {
    ...published,
    evidence: [...published.evidence, knownCompletion],
  };
  const counted = (record: WorkRecordV1): WorkRecordV1 => ({
    ...record,
    counters: { ...record.counters, reviewRounds: 1 },
  });
  for (
    const [name, record, decision, reason] of [
      [
        "published head with a missing PR number",
        counted(published),
        "leave",
        "already_reviewed",
      ],
      [
        "missing published head with prior review rounds",
        counted(orphanUncertain),
        "leave",
        "already_reviewed",
      ],
      [
        "bound review evidence without a counted round",
        boundReviewed,
        "leave",
        "already_reviewed",
      ],
      [
        "exact acknowledgment for a different preserved successor",
        counted(successor),
        "migrate",
        "preserved_unpublished",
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
});
