/** #461: review-first candidates never consume the advisory input gate. */
import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import type { LiveInputsRequestV1 } from "../../src/contracts/live-inputs.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { DurableGitHubCooldownGate } from "../../src/repair/github-cooldown.ts";
import { holdIssueCandidate } from "../../src/repair/issue-candidate-markers.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { PASS_SUMMARY_LINE_KIND } from "../../src/repair/pass-summary-line.ts";
import { repositoryConfig } from "../budget/helpers.ts";
import { SHA1, SHA2, T0, workRecord } from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
} from "./helpers.ts";
import { seededSnapshot } from "./loop-rig.ts";

function pendingArtifact(index: number) {
  const id = `issue-candidate-inputs-${index}`;
  const branch = `sentinel/repair/${id}`;
  return workRecord(id, {
    source: { kind: "issue", id: String(100 + index), revision: SHA1 },
    related: { incidentId: null, issueNumber: 100 + index },
    target: {
      base: SHA1,
      branch,
      checkpoint: null,
      head: SHA2,
      pr: 1_000 + index,
    },
    counters: { attempts: 1, retries: 0, reviewRounds: 0 },
    intent: {
      kind: "implementation",
      key: `impl:${index.toString(16).padStart(64, "0")}`,
      startedAt: T0,
      branch,
      expectedHead: null,
      observedBase: SHA1,
      pr: null,
      requestId: index.toString(16).padStart(64, "0"),
      resultId: null,
    },
  });
}

function makeRig(failBatch: boolean, mixed: boolean) {
  const clock = new FakeClock(T0);
  const candidates = Array.from(
    { length: 60 },
    (_, index) => holdIssueCandidate(pendingArtifact(index), T0),
  );
  const work = mixed ? [...candidates, pendingArtifact(60)] : candidates;
  const state = new MemoryState();
  state.repair = seededSnapshot(work);
  state.repairHead = SHA1;
  const batches: LiveInputsRequestV1[] = [];
  const github = Object.assign(
    new FakeGithub({
      baseSha: SHA1,
      openIssues: [],
      pullRequest: { head: SHA2 },
    }),
    {
      readLiveInputs(request: LiveInputsRequestV1) {
        batches.push(request);
        return Promise.resolve(
          failBatch ? portError("unavailable", "batch unavailable") : portOk({
            issues: request.issues.map((number) => ({
              number,
              state: "open" as const,
            })),
            pulls: request.pulls.map((number) => ({ number, pull: null })),
            branches: request.branches.map((branch) => ({ branch, tip: SHA1 })),
          }),
        );
      },
    },
  );
  const configs = [repositoryConfig()];
  const model = new FakeModel({ head: SHA2, changedPaths: ["src/app.ts"] });
  const deps = {
    ciMinutes: INACTIVE_CI_MINUTES,
    clock,
    state,
    configs,
    controllerSha: SHA1,
    github,
    githubCooldown: new DurableGitHubCooldownGate({ state, clock }),
    incidents: new FakeIncidents({ summaries: [], evidence: null }),
    replay: new FakeReplay(),
    model,
    budget: new RollingStartBudget({ clock, state, configs }),
    externalImplementations: true,
  };
  return { deps, clock, state, github, batches, candidates, work };
}

async function pass(rig: ReturnType<typeof makeRig>) {
  const lines: string[] = [];
  const stepped: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await runRepairCycle(rig.deps, {
      deadline: rig.clock.now() + 90 * 60_000,
      stepLimit: 1_000,
      modelStartsEnabled: true,
      onStep: (id) => stepped.push(id),
    });
  } finally {
    console.log = log;
  }
  const summaries = lines.map((line) => JSON.parse(line)).filter((line) =>
    line.kind === PASS_SUMMARY_LINE_KIND
  );
  assert.equal(summaries.length, 1);
  return { stepped, summary: summaries[0] };
}

for (const failBatch of [false, true]) {
  const mode = failBatch ? "fallback" : "batch";
  Deno.test(`candidate input gate ${mode}: 60 bypassed records need no advisory reads or stamp write`, async () => {
    const rig = makeRig(failBatch, false);
    const before = structuredClone(rig.state.repair);
    const first = await pass(rig);
    assert.equal(first.stepped.length, 60);
    assert.deepEqual(rig.batches, []);
    assert.deepEqual(
      rig.github.calls,
      ["listOpenIssues"],
      "ordinary intake remains; no per-record advisory or effect reads",
    );
    assert.equal(first.summary.recordsRead, 0);
    assert.equal(first.summary.recordsStepped, 60);
    assert.equal(first.summary.recordsSkipped, 0);
    assert.deepEqual(rig.state.repair, before);
    assert.equal(rig.state.repairHead, SHA1);
  });

  Deno.test(`candidate input gate ${mode}: mixed records read and stamp only ordinary records`, async () => {
    const rig = makeRig(failBatch, true);
    const first = await pass(rig);
    assert.equal(first.stepped.length, 61);
    assert.equal(rig.batches.length, 1);
    assert.deepEqual(rig.batches[0].issues, [160]);
    assert.deepEqual(rig.batches[0].pulls, [1_060]);
    assert.equal(first.summary.recordsRead, 1);
    assert.equal(first.summary.batchUnavailable, failBatch ? 1 : 0);
    assert.deepEqual(rig.state.repair!.work.slice(0, 60), rig.candidates);
    assert.ok(rig.state.repair!.work[60].stepInputs);
    assert.equal(
      rig.github.calls.filter((call) => call.startsWith("readIssue:")).length,
      failBatch ? 1 : 0,
    );
    assert.deepEqual(rig.state.repair!.reservations, []);
    assert.deepEqual(rig.state.repair!.reviews, []);

    const next = await pass(rig);
    assert.equal(
      next.stepped.length,
      60,
      "candidates still bypass skip stamps",
    );
    assert.equal(next.summary.recordsRead, 1);
    assert.equal(next.summary.skipReasons.unchanged_inputs, 1);
  });
}
