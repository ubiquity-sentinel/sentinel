import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import { portOk } from "../../src/contracts/ports.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import { DurableGitHubCooldownGate } from "../../src/repair/github-cooldown.ts";
import { holdIssueCandidate } from "../../src/repair/issue-candidate-markers.ts";
import { pullRequestIntentKey } from "../../src/repair/keys.ts";
import {
  isOwnCandidatePull,
  observeCandidatePull,
} from "../../src/repair/loop-candidate-review-publication.ts";
import { reconcilePublishIntent } from "../../src/repair/loop-publication.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
} from "../../src/repair/loop-types.ts";
import { SHA1, SHA2, T0 } from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
  repairConfigs,
} from "./helpers.ts";
import { exactOpenPr, preservedIssueWork } from "./loop-candidate-fixtures.ts";
import { seededSnapshot } from "./loop-rig.ts";

const CURRENT = "sentinel[bot]";
const PRIOR = "github-actions[bot]";
const RETIRED = 7;
const REPLACEMENT = 8;

function fixture() {
  const record = holdIssueCandidate(
    preservedIssueWork("issue-1", SHA2, { pr: null }),
    T0,
  );
  const branch = record.target.branch!;
  const github = Object.assign(
    new FakeGithub({
      candidateLifecycle: { refs: { [`refs/heads/${branch}`]: SHA2 } },
    }),
    { publicationIdentity: CURRENT, priorIssuePublicationIdentity: PRIOR },
  );
  const state = new MemoryState();
  const clock = new FakeClock(T0 + 5_000);
  const configs = repairConfigs();
  const deps: RepairCycleDepsV1 = {
    state,
    clock,
    github,
    configs,
    controllerSha: SHA1,
    budget: new RollingStartBudget({ clock, state, configs }),
    githubCooldown: new DurableGitHubCooldownGate({ clock, state }),
    incidents: new FakeIncidents({ summaries: [] }),
    model: new FakeModel(),
    replay: new FakeReplay(),
    ciMinutes: INACTIVE_CI_MINUTES,
  };
  const seed = (work: WorkRecordV1): LoopContextV1 => {
    state.repair = seededSnapshot([work]);
    state.repairHead = SHA1;
    return {
      snapshot: state.repair,
      head: SHA1,
      executionBaseline: null,
      bounds: { modelCutoff: T0 + 4_000_000, runDeadline: T0 + 7_000_000 },
    };
  };
  return { record, github, state, branch, deps, seed, config: configs[0] };
}

Deno.test("replacement intent never adopts its known retired PR when the create did not apply", async () => {
  const f = fixture();
  const retired = {
    ...exactOpenPr(RETIRED, SHA2, f.branch),
    state: "closed" as const,
    author: CURRENT,
    body: "Resolves #1",
  };
  const record: WorkRecordV1 = {
    ...f.record,
    target: { ...f.record.target, retiredOwnPr: RETIRED },
    intent: {
      kind: "pull_request",
      key: pullRequestIntentKey(SHA2, RETIRED),
      startedAt: T0,
      branch: f.branch,
      expectedHead: SHA2,
      observedBase: SHA1,
      pr: null,
      requestId: null,
      resultId: null,
    },
  };
  f.github.candidatePullRequests.set(RETIRED, retired);
  f.github.findPullRequestByHeadRef = () => Promise.resolve(portOk(retired));
  const result = await reconcilePublishIntent(
    f.deps,
    f.seed(record),
    record,
    f.config,
  );
  assert.deepEqual(result, { kind: "progress" });
  assert.equal(f.state.repair!.work[0].target.pr, null);
  assert.equal(f.state.repair!.work[0].target.retiredOwnPr, RETIRED);
  assert.equal(f.state.repair!.work[0].intent, null);
  assert.equal(f.github.calls.includes("createPr"), false);
});

Deno.test("prior publisher qualifies an already-numbered correction PR and never an orphan", async () => {
  const f = fixture();
  const pull = {
    ...exactOpenPr(REPLACEMENT, SHA2, f.branch),
    author: PRIOR,
    body: "Resolves #1",
  };
  f.github.candidatePullRequests.set(REPLACEMENT, pull);
  assert.equal(isOwnCandidatePull(f.deps, f.record, f.config, pull), false);
  const numbered = {
    ...f.record,
    target: { ...f.record.target, pr: REPLACEMENT },
  };
  const observed = await observeCandidatePull(
    f.deps,
    f.seed(numbered),
    numbered,
    f.config,
  );
  assert.deepEqual(observed, pull);
});
