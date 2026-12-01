import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import { readEnrolledPrivateGateMinutes } from "../../ops/private-gate-minutes-main.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import { T0, workRecord } from "../state/helpers.ts";
import {
  readFinalizedPrivateGateMinutes,
  verifyLandingWithoutGateReceipt,
  verifyPrivateGateLanding,
} from "../../ops/private-gate-minutes-finalize.ts";
import { humanMergeProvenanceRef } from "../../src/repair/human-merge.ts";
import {
  type PrivateGateBaseBindingV1,
  type PrivateGateReceiptV1,
  privateGateRef,
  type PrivateGateStateV1,
} from "../../src/contracts/private-gate.ts";
import {
  type PrivateGateMinutesScopeV1,
  readPrivateGateMonthMinutes,
  readPrivateGateRunMinutes,
} from "../../ops/private-gate-minutes.ts";
import {
  emitPrivateGateMinutesSummary,
  readPrivateGateCycleMinutes,
  renderPrivateGateMinutesSummary,
} from "../../ops/private-gate-minutes-summary.ts";

const GATE = { id: 981, fullName: "example/gate" };
const TARGET = { id: 982, fullName: "example/target" };
const HEAD = "a".repeat(40) as GitSha;
const WORKFLOW = ".github/workflows/validate.yml";
const STARTED = "2026-11-02T00:00:00Z";

function run(id: number, attempts = 1, extra: Record<string, unknown> = {}) {
  return {
    id,
    run_number: id,
    run_attempt: attempts,
    head_sha: HEAD,
    status: "completed",
    created_at: STARTED,
    repository: {
      id: GATE.id,
      private: true,
      full_name: GATE.fullName,
    },
    ...extra,
  };
}

function job(
  runId: number,
  attempt: number,
  id: number,
  seconds: number,
  extras: Record<string, unknown> = {},
) {
  return {
    id,
    run_id: runId,
    run_attempt: attempt,
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    started_at: STARTED,
    completed_at: new Date(Date.parse(STARTED) + seconds * 1000).toISOString(),
    labels: ["ubuntu-latest"],
    runner_id: 14,
    steps: [],
    ...extras,
  };
}

function fixture(data: Record<string, unknown[]>) {
  const reads: string[] = [];
  const scope: PrivateGateMinutesScopeV1 = {
    pages(path, key, query) {
      const resource = query?.branch === undefined ? path : query.branch;
      const read = resource + (query?.created ?? "");
      reads.push(read);
      assert.equal(key, path.includes("/jobs") ? "jobs" : "workflow_runs");
      if (query?.branch !== undefined) {
        assert.equal(path, "/actions/workflows/83/runs");
        assert.equal(query.event, "workflow_dispatch");
      }
      assert.ok(Object.hasOwn(data, read), `unexpected read ${read}`);
      return Promise.resolve(data[read]);
    },
  };
  const open = (address: { fullName: string; id: number }) => {
    assert.deepEqual(address, GATE);
    reads.push("repo");
    return Promise.resolve(scope);
  };
  return { open, reads };
}

Deno.test("private gate month counts completed jobs from all attempts and all runs in each enrolled repo once", async () => {
  const { open, reads } = fixture({
    "/actions/runs": [
      run(91, 2),
      run(92),
      run(93, 1, { event: "push" }),
      run(94, 1, { status: "in_progress" }),
    ],
    "/actions/runs/91/attempts/1/jobs": [
      job(91, 1, 1, 61),
      job(91, 1, 2, 60, { labels: ["windows-latest"] }),
      job(91, 1, 3, 1, { runner_id: 0, conclusion: "failure" }),
    ],
    "/actions/runs/91/attempts/2/jobs": [
      job(91, 2, 4, 1, { labels: ["macos-latest"] }),
      job(91, 2, 5, 0, { conclusion: "skipped", runner_id: null }),
    ],
    "/actions/runs/92/attempts/1/jobs": [
      job(92, 1, 6, 121, { conclusion: "cancelled" }),
    ],
    "/actions/runs/93/attempts/1/jobs": [job(93, 1, 7, 60)],
    "/actions/runs/94/attempts/1/jobs": [
      job(94, 1, 8, 121, { status: "in_progress", completed_at: null }),
      job(94, 1, 9, 60),
    ],
  });
  const unboundGate = { id: 983, fullName: "example/unbound" };
  assert.deepEqual(
    await readPrivateGateMonthMinutes(
      "2026-11-01",
      [unboundGate, GATE, GATE],
      (repository) =>
        repository === unboundGate
          ? Promise.reject(new Error("unbound installation"))
          : open(repository),
    ),
    { minutes: 2 + 2 + 10 + 3 + 1 + 1, unavailableRepositories: 2 },
  );
  assert.deepEqual(reads, [
    "repo",
    "/actions/runs",
    "/actions/runs/91/attempts/1/jobs",
    "/actions/runs/91/attempts/2/jobs",
    "/actions/runs/92/attempts/1/jobs",
    "/actions/runs/93/attempts/1/jobs",
    "/actions/runs/94/attempts/1/jobs",
  ]);
});

Deno.test("private gate month leaves unenrolled usage empty and identifies an unreadable repository", async () => {
  const { open, reads } = fixture({});
  assert.deepEqual(await readPrivateGateMonthMinutes("2026-11-01", [], open), {
    minutes: 0,
    unavailableRepositories: 0,
  });
  assert.deepEqual(reads, []);
  for (
    const badJobs of [
      [job(92, 1, 1, 10)],
      [job(91, 1, 1, 10, { run_attempt: 2 })],
      [job(91, 1, 1, 10), job(91, 1, 1, 10)],
      [job(91, 1, 1, 10, { labels: ["other-runner"] })],
      [job(91, 1, 1, 10, { completed_at: "2020-01-01" })],
    ]
  ) {
    const { open } = fixture({
      "/actions/runs": [run(91)],
      "/actions/runs/91/attempts/1/jobs": badJobs,
    });
    assert.deepEqual(
      await readPrivateGateMonthMinutes("2026-11-01", [GATE], open),
      { minutes: 0, unavailableRepositories: 1 },
    );
  }
});

Deno.test("private gate usage skips the credentials and network on both profiles with no enrollment", async () => {
  const unavailable = () => assert.fail("read a private credential");
  for (const profile of HOSTED_CONTROLLER_PROFILES) {
    for (const raw of [undefined, ""]) {
      assert.deepEqual(
        await readEnrolledPrivateGateMinutes(
          profile,
          raw,
          unavailable,
          "2026-11-01",
        ),
        { minutes: 0, partial: false },
      );
    }
    if (profile.role === "public") {
      await assert.rejects(
        readEnrolledPrivateGateMinutes(
          profile,
          "read prohibited",
          unavailable,
          "2026-11-01",
        ),
        /public controller refused private gate enrollment/,
      );
    }
  }
});

Deno.test("private gate month retains completed run minutes when another attempt is unmeasurable", async () => {
  const { open } = fixture({
    "/actions/runs": [run(91), run(92), run(93)],
    "/actions/runs/91/attempts/1/jobs": [job(91, 1, 1, 121)],
    "/actions/runs/92/attempts/1/jobs": [],
    "/actions/runs/93/attempts/1/jobs": [job(92, 1, 2, 121)],
  });
  assert.deepEqual(
    await readPrivateGateMonthMinutes("2026-11-01", [GATE], open),
    {
      minutes: 3,
      unavailableRepositories: 1,
    },
  );
});

function state(
  workId: string,
  keyCharacter: string,
  canonicalId: number | null,
  outcome: PrivateGateReceiptV1["outcome"],
  duplicates: readonly number[] = [],
): PrivateGateStateV1 {
  const key = keyCharacter.repeat(64);
  const request: PrivateGateStateV1["request"] = {
    version: 1,
    key,
    ref: privateGateRef(key),
    commit: HEAD,
    binding: {
      workId,
      pullNumber: 2,
      issueNumber: 1,
      taskDigest: "b".repeat(64),
      base: "c".repeat(40) as GitSha,
      head: "d".repeat(40) as GitSha,
      baseRef: "main",
      headRef: "repair/fixture",
      target: TARGET,
      gate: GATE,
      workflowId: 83,
      workflowPath: WORKFLOW,
      workflowBlob: "e".repeat(40) as GitSha,
      event: "workflow_dispatch",
      expectedJobs: ["test"],
      tree: "f".repeat(40) as GitSha,
    },
  };
  const canonical = canonicalId === null ? null : {
    id: canonicalId,
    attempt: 1,
    runNumber: canonicalId,
  };
  return {
    version: 1,
    request,
    requestedAt: 1,
    sends: [{ passId: "fixture", at: 1, runId: canonicalId }],
    canonical,
    duplicates,
    receipt: canonical === null ? null : {
      version: 1,
      request,
      run: canonical,
      outcome,
      jobs: [{
        id: canonical.id,
        name: "test",
        runnerId: 14,
        conclusion: outcome === "passed" ? "success" : "failure",
      }],
      url: `https://github.com/${GATE.fullName}/actions/runs/${canonical.id}`,
    },
    commentId: canonical !== null && outcome === "passed" ? 18 : null,
  };
}

function gateRun(
  state: { request: { ref: string } },
  id: number,
  attempts = 1,
) {
  return run(id, attempts, {
    path: WORKFLOW,
    head_branch: state.request.ref,
    workflow_id: 83,
    event: "workflow_dispatch",
  });
}

Deno.test("cycle usage attributes shared base runs once and preserves measured partial usage", async () => {
  const candidate = state("repair-a", "3", 95, "passed");
  const placeholder = state("repair-a", "4", 97, "passed", [98, 99]);
  const {
    workId,
    pullNumber: _pull,
    issueNumber: _issue,
    taskDigest: _digest,
    head: _head,
    headRef: _ref,
    ...workflow
  } = placeholder.request.binding;
  const attribution: PrivateGateStateV1<PrivateGateBaseBindingV1> = {
    ...placeholder,
    request: { ...placeholder.request, binding: { ...workflow, kind: "base" } },
    attributionWorkId: workId,
    receipt: null,
    commentId: null,
  };
  const { open } = fixture({
    [candidate.request.ref]: [gateRun(candidate, 95)],
    [attribution.request.ref]: [
      gateRun(attribution, 97),
      gateRun(attribution, 98),
    ],
    "/actions/runs/95/attempts/1/jobs": [job(95, 1, 1, 60)],
    "/actions/runs/97/attempts/1/jobs": [job(97, 1, 2, 120)],
    "/actions/runs/98/attempts/1/jobs": [job(98, 1, 3, 180)],
  });
  const measured = await readPrivateGateCycleMinutes({
    delivered: [{
      receipt: candidate.receipt!,
      readRequests: () => Promise.resolve([candidate]),
    }],
    attributionRequests: [attribution, attribution],
    open,
  });
  assert.deepEqual(measured.attribution, {
    requests: 1,
    runs: 2,
    minutes: 5,
    complete: false,
  });
  assert.equal(measured.deliveredMinutes, 6);
  assert.equal(measured.measuredRepairs, 0);
  assert.equal(measured.duplicateRuns, 1);
  assert.match(
    renderPrivateGateMinutesSummary(measured),
    /Base attribution used at least 2 runs across at least 1 request \(at least 5 estimated minutes\)/,
  );
});

Deno.test("private gate cycle counts a delivered repair once with the cost of correction, refresh and duplicate dispatches", async () => {
  const red = state("repair-a", "1", 90, "failed");
  const moved = state("repair-a", "2", null, "failed");
  const passed = state("repair-a", "3", 95, "passed", [96]);
  const undelivered = state("repair-b", "4", 97, "failed", [98]);
  const delivered = {
    receipt: passed.receipt!,
    readRequests: () => Promise.resolve([red, moved, passed, passed]),
  };
  const { open, reads } = fixture({
    [red.request.ref]: [gateRun(red, 90)],
    [moved.request.ref]: [gateRun(moved, 94), gateRun(moved, 93)],
    [passed.request.ref]: [gateRun(passed, 95, 2), gateRun(passed, 96)],
    [undelivered.request.ref]: [
      gateRun(undelivered, 97),
      gateRun(undelivered, 98),
    ],
    "/actions/runs/90/attempts/1/jobs": [
      job(90, 1, 1, 61, { conclusion: "failure" }),
    ],
    "/actions/runs/93/attempts/1/jobs": [job(93, 1, 2, 60)],
    "/actions/runs/94/attempts/1/jobs": [job(94, 1, 3, 120)],
    "/actions/runs/95/attempts/1/jobs": [job(95, 1, 4, 60)],
    "/actions/runs/95/attempts/2/jobs": [job(95, 2, 5, 61)],
    "/actions/runs/96/attempts/1/jobs": [job(96, 1, 6, 180)],
    "/actions/runs/97/attempts/1/jobs": [job(97, 1, 7, 600)],
    "/actions/runs/98/attempts/1/jobs": [job(98, 1, 8, 240)],
  });
  const summary = await readPrivateGateCycleMinutes({
    delivered: [delivered, delivered],
    observedRequests: [passed, undelivered],
    open,
  });
  assert.deepEqual(summary, {
    deliveredRepairs: 1,
    measuredRepairs: 1,
    deliveredMinutes: 11,
    duplicateMinutes: 9,
    duplicateRuns: 3,
    incompleteRequests: 0,
  });
  assert.equal(reads.filter((item) => item === "repo").length, 1);
  assert.equal(reads.filter((item) => item === passed.request.ref).length, 1);
  const report = renderPrivateGateMinutesSummary(summary);
  assert.match(report, /\| 1 \| 11 \| 11\.00 \| 3 \| 9 \|/);
  assert.doesNotMatch(report, /example\/gate|repair-a|workflow id/);
});

Deno.test("private gate cycle holds the ratio when a known duplicate is pending or missing", async () => {
  const passed = state("repair-a", "3", 10, "passed", [11, 12]);
  const wrongCommit = "b".repeat(40) as GitSha;
  const { open } = fixture({
    [passed.request.ref]: [
      gateRun(passed, 10),
      { ...gateRun(passed, 11), status: "in_progress" },
      { ...gateRun(passed, 13), path: ".github/workflows/unrelated.yml" },
      { ...gateRun(passed, 14), head_sha: wrongCommit },
    ],
    "/actions/runs/10/attempts/1/jobs": [job(10, 1, 1, 121)],
    "/actions/runs/11/attempts/1/jobs": [
      job(11, 1, 2, 60),
      job(11, 1, 3, 121, { status: "in_progress", completed_at: null }),
    ],
    "/actions/runs/14/attempts/1/jobs": [
      job(14, 1, 4, 60, { head_sha: wrongCommit }),
    ],
  });
  const summary = await readPrivateGateCycleMinutes({
    delivered: [{
      receipt: passed.receipt!,
      readRequests: () => Promise.resolve([passed]),
    }],
    open,
  });
  assert.deepEqual(summary, {
    deliveredRepairs: 1,
    measuredRepairs: 0,
    deliveredMinutes: 5,
    duplicateMinutes: 2,
    duplicateRuns: 2,
    incompleteRequests: 1,
  });
  assert.match(
    renderPrivateGateMinutesSummary(summary),
    /\| 1 \| at least 5 \| unavailable \| at least 2 \| at least 2 \|/,
  );
});

Deno.test("private gate cycle does not create a delivery from a failed gate or read without a summary destination", async () => {
  const failed = state("repair-b", "4", 12, "failed");
  const { open, reads } = fixture({});
  let historyReads = 0;
  await emitPrivateGateMinutesSummary({
    delivered: [{
      receipt: failed.receipt!,
      readRequests: () => {
        historyReads++;
        return Promise.resolve([failed]);
      },
    }],
    observedRequests: [failed],
    open,
    appendFile: () => Promise.reject(new Error("unexpected append")),
  });
  const noDelivery = await readPrivateGateCycleMinutes({
    delivered: [{
      receipt: failed.receipt!,
      readRequests: () => {
        historyReads++;
        return Promise.resolve([failed]);
      },
    }],
    open,
  });
  assert.equal(historyReads, 0);
  assert.deepEqual(reads, []);
  assert.match(
    renderPrivateGateMinutesSummary(noDelivery),
    /\| 0 \| 0 \| unavailable \| 0 \| 0 \|/,
  );
});

function repairedWork(gate: PrivateGateStateV1, nextStep: "delivery" | "done") {
  const binding = gate.request.binding;
  return workRecord(binding.workId, {
    source: { kind: "issue", id: String(binding.issueNumber), revision: HEAD },
    repository: { owner: "example", name: "target", installationId: 14 },
    related: { incidentId: null, issueNumber: binding.issueNumber },
    target: {
      base: binding.base,
      head: binding.head,
      branch: binding.headRef,
      checkpoint: null,
      pr: binding.pullNumber,
    },
    nextStep,
    updatedAt: nextStep === "done" ? T0 + 1 : T0,
  });
}

function repairSnapshot(
  sequence: number,
  work: RepairStateSnapshotV1["work"],
): RepairStateSnapshotV1 {
  return {
    version: "v1",
    kind: "repair_state_snapshot",
    sequence,
    stateHead: HEAD,
    updatedAt: T0 + sequence,
    incidents: [],
    evidence: [],
    work,
    reservations: [],
    reviews: [],
    replays: [],
    releaseRequests: [],
    githubCooldowns: [],
    attemptMemory: [],
    lessons: [],
  };
}

Deno.test("private gate finalizer counts only newly completed, authenticated App landings", async () => {
  const landed = "d".repeat(40) as GitSha;
  const pinned = (row: PrivateGateStateV1): PrivateGateStateV1 => ({
    ...row,
    landing: {
      reference: {
        requestKey: row.request.key,
        runId: row.receipt!.run.id,
        attempt: row.receipt!.run.attempt,
      },
      workId: row.request.binding.workId,
      pullNumber: row.request.binding.pullNumber,
      base: row.request.binding.base,
      head: row.request.binding.head,
      tree: row.request.binding.tree,
      mergeSha: landed,
    },
  });
  const passed = pinned(state("repair-a", "3", 95, "passed", [96]));
  const earlier = state("repair-a", "2", 93, "failed");
  const doneEarlier = state("repair-b", "4", 97, "passed");
  const human = state("repair-c", "5", 99, "passed");
  const pending = state("repair-d", "6", 100, "failed", [101]);
  const unposted = {
    ...state("repair-unposted", "9", 104, "passed"),
    commentId: null,
  };
  const ambiguous = pinned(state("repair-e", "7", 102, "passed"));
  const unknown = state("repair-f", "8", 103, "passed");
  const untagged = state("repair-untagged", "a", 105, "passed");
  const start = "1".repeat(40) as GitSha;
  const end = "2".repeat(40) as GitSha;
  const readIds: string[] = [];
  const before = repairSnapshot(7, [
    repairedWork(passed, "delivery"),
    repairedWork(doneEarlier, "done"),
    repairedWork(human, "delivery"),
    repairedWork(ambiguous, "delivery"),
    repairedWork(unposted, "delivery"),
    repairedWork(unknown, "delivery"),
    repairedWork(untagged, "delivery"),
  ]);
  const now = repairSnapshot(8, [
    repairedWork(passed, "done"),
    repairedWork(doneEarlier, "done"),
    repairedWork(human, "done"),
    repairedWork(pending, "delivery"),
    repairedWork(ambiguous, "done"),
    repairedWork(unposted, "done"),
    repairedWork(unknown, "done"),
    repairedWork(untagged, "done"),
  ]);
  const enrollment = {
    target: TARGET,
    gate: GATE,
    workflowPath: WORKFLOW,
    workflowBlob: HEAD,
    event: "workflow_dispatch" as const,
    dispatchCoversPullRequest: true,
    ciPaths: [],
  };
  const result = await readFinalizedPrivateGateMinutes({
    startHead: start,
    state: {
      readRepair: () =>
        Promise.resolve(
          portOk({ status: "found", head: end, snapshot: now, ref: null }),
        ),
      readRepairAt: ({ commit, expectedHead }) => {
        assert.equal(commit, start);
        assert.equal(expectedHead, end);
        return Promise.resolve(
          portOk({ status: "found", head: start, snapshot: before, ref: null }),
        );
      },
    },
    enrollments: [enrollment],
    listForRepair: (targetId, workId) => {
      assert.equal(targetId, TARGET.id);
      readIds.push(workId);
      if (workId === passed.request.binding.workId) {
        return Promise.resolve(portOk([earlier, passed]));
      }
      if (workId === unknown.request.binding.workId) {
        return Promise.resolve(portError("unavailable", "restricted"));
      }
      const row = [human, pending, ambiguous, unposted, untagged].find((item) =>
        item.request.binding.workId === workId
      );
      assert.ok(row);
      return Promise.resolve(portOk([row]));
    },
    verifyLanding: (receipt, mergeSha) => {
      assert.notEqual(receipt, unposted.receipt);
      assert.notEqual(receipt, untagged.receipt);
      assert.equal(mergeSha, landed);
      return receipt.run.id === ambiguous.canonical?.id
        ? Promise.reject(new Error("restricted"))
        : Promise.resolve(receipt === passed.receipt);
    },
    verifyUncreditedLanding: (_target, row) =>
      Promise.resolve(row.id === untagged.request.binding.workId),
  });
  assert.deepEqual(readIds, [
    "repair-a",
    "repair-c",
    "repair-d",
    "repair-e",
    "repair-unposted",
    "repair-f",
    "repair-untagged",
  ]);
  assert.equal(result.incompleteDeliveries, true);
  assert.equal(result.incompleteRequests, true);
  assert.equal(result.landedWithoutReceipt, 1);
  assert.deepEqual(result.delivered.map(({ receipt }) => receipt), [
    passed.receipt,
  ]);
  assert.equal(result.delivered.length, 1);
  assert.deepEqual(await result.delivered[0].readRequests(), [earlier, passed]);
  assert.deepEqual(result.observedRequests, [
    earlier,
    passed,
    human,
    pending,
    ambiguous,
    unposted,
    untagged,
  ]);
});

Deno.test("private gate finalizer reports a newer authenticated human landing without gate credit", async () => {
  const prior = state("repair-human", "3", 95, "passed");
  const { binding, key } = prior.request;
  const receipt = prior.receipt!;
  const sha = "7".repeat(40) as GitSha;
  const newHead = "8".repeat(40) as GitSha;
  const actor = "example-maintainer";
  const pinned = {
    ...prior,
    landing: {
      reference: {
        requestKey: key,
        runId: receipt.run.id,
        attempt: receipt.run.attempt,
      },
      workId: binding.workId,
      base: binding.base,
      head: binding.head,
      pullNumber: binding.pullNumber,
      tree: binding.tree,
      mergeSha: sha,
    },
  };
  const work = {
    ...repairedWork(prior, "done"),
    evidence: [
      humanMergeProvenanceRef(binding.pullNumber, newHead, sha, actor),
    ],
  };
  const repo = { id: TARGET.id, full_name: TARGET.fullName, private: true };
  const pull = {
    number: binding.pullNumber,
    merged: true,
    merged_by: { login: actor },
    head: { sha: newHead, ref: binding.headRef, repo },
    base: { ref: binding.baseRef, repo },
    merge_commit_sha: sha,
  };
  const readTarget =
    (live = pull, commitSha = sha) => (target: typeof TARGET) => {
      assert.deepEqual(target, TARGET);
      return Promise.resolve({
        json: (path: string) =>
          Promise.resolve(
            path === `/pulls/${binding.pullNumber}`
              ? live
              : path === `/git/commits/${sha}`
              ? { sha: commitSha }
              : assert.fail(`unexpected path ${path}`),
          ),
      });
    };
  const current = "9".repeat(40) as GitSha;
  const landed = await readFinalizedPrivateGateMinutes({
    startHead: HEAD,
    state: {
      readRepair: () =>
        Promise.resolve(
          portOk({
            status: "found",
            head: current,
            snapshot: repairSnapshot(2, [work]),
            ref: null,
          }),
        ),
      readRepairAt: () =>
        Promise.resolve(
          portOk({
            status: "found",
            head: HEAD,
            snapshot: repairSnapshot(1, [repairedWork(prior, "delivery")]),
            ref: null,
          }),
        ),
    },
    enrollments: [{
      target: TARGET,
      gate: GATE,
      workflowPath: WORKFLOW,
      workflowBlob: HEAD,
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      ciPaths: [],
    }],
    listForRepair: () => Promise.resolve(portOk([pinned])),
    verifyLanding: (row, revision) =>
      verifyPrivateGateLanding(readTarget(), row, revision),
    verifyUncreditedLanding: (target, row) =>
      verifyLandingWithoutGateReceipt(readTarget(), target, row),
  });
  assert.deepEqual(landed.delivered, []);
  assert.equal(landed.landedWithoutReceipt, 1);
  assert.equal(landed.incompleteDeliveries, false);
  assert.equal(work.target.head, binding.head);

  for (
    const notTheLanding of [
      { ...pull, number: pull.number + 1 },
      { ...pull, head: { ...pull.head, ref: "unrelated-branch" } },
      { ...pull, head: { ...pull.head, repo: { ...repo, id: 1 } } },
      { ...pull, merge_commit_sha: HEAD },
      { ...pull, merged_by: { login: "another-actor" } },
    ]
  ) {
    assert.equal(
      await verifyLandingWithoutGateReceipt(
        readTarget(notTheLanding),
        TARGET,
        work,
      ),
      false,
    );
  }
  assert.equal(
    await verifyLandingWithoutGateReceipt(readTarget(pull, HEAD), TARGET, work),
    false,
  );
  assert.equal(
    await verifyLandingWithoutGateReceipt(readTarget(), TARGET, {
      ...work,
      evidence: [],
    }),
    false,
  );
});

Deno.test("private gate landing binds the App, PR refs and exact landed commit", async () => {
  const stateRow = state("repair-a", "3", 95, "passed");
  const receipt = stateRow.receipt!;
  const binding = stateRow.request.binding;
  const landed = "7".repeat(40) as GitSha;
  const repo = { id: TARGET.id, full_name: TARGET.fullName, private: true };
  const pull = {
    number: binding.pullNumber,
    merged: true,
    merged_by: { login: "ubiquity-sentinel[bot]" },
    head: { sha: binding.head, ref: binding.headRef, repo },
    base: { ref: binding.baseRef, repo },
    merge_commit_sha: landed,
  };
  const commit = {
    sha: landed,
    parents: [{ sha: binding.base }, { sha: binding.head }],
    tree: { sha: binding.tree },
  };
  const check = async (pullData: unknown, commitData: unknown) =>
    await verifyPrivateGateLanding(
      (repository) => {
        assert.deepEqual(repository, TARGET);
        return Promise.resolve({
          json: (path: string) =>
            Promise.resolve(
              path === `/pulls/${binding.pullNumber}`
                ? pullData
                : path === `/git/commits/${landed}`
                ? commitData
                : assert.fail(`unexpected read ${path}`),
            ),
        });
      },
      receipt,
    );
  assert.equal(await check(pull, commit), true);
  assert.equal(
    await check(pull, { ...commit, parents: [commit.parents[0]] }),
    false,
  );
  assert.equal(await check({ ...pull, merged: false }, commit), false);
  assert.equal(
    await check({ ...pull, merged_by: { login: "human" } }, commit),
    false,
  );
  assert.equal(
    await check(pull, { ...commit, parents: [...commit.parents].reverse() }),
    false,
  );
  assert.equal(await check(pull, { ...commit, tree: { sha: HEAD } }), false);
});

Deno.test("private gate finalizer does no state, journal or landing reads without enrollment", async () => {
  const unavailable = () => assert.fail("read without enrollment");
  const result = await readFinalizedPrivateGateMinutes({
    startHead: HEAD,
    state: { readRepair: unavailable, readRepairAt: unavailable },
    enrollments: [],
    listForRepair: unavailable,
    verifyLanding: unavailable,
  });
  assert.deepEqual(result, {
    delivered: [],
    observedRequests: [],
    incompleteDeliveries: false,
    incompleteRequests: false,
  });
});

Deno.test("private gate month counts a first attempt by each job start across UTC midnight", async () => {
  const previousMonth = "2026-10-31T23:58:00Z";
  const current = run(90);
  const { open, reads } = fixture({
    "/actions/runs>=2026-11-01": [current],
    "/actions/runs": [
      current,
      run(91, 1, { created_at: previousMonth, updated_at: STARTED }),
      run(92, 1, { created_at: previousMonth, updated_at: previousMonth }),
    ],
    "/actions/runs/90/attempts/1/jobs": [
      job(90, 1, 1, 60),
      job(90, 1, 2, 0, {
        started_at: "2026-12-01T00:00:00Z",
        completed_at: "2026-12-01T00:09:00Z",
      }),
    ],
    "/actions/runs/91/attempts/1/jobs": [
      job(91, 1, 3, 0, {
        started_at: "2026-10-31T23:59:30Z",
        completed_at: "2026-11-01T00:01:00Z",
      }),
      job(91, 1, 4, 125, { started_at: "2026-11-02T00:00:05Z" }),
    ],
  });
  assert.deepEqual(
    await readPrivateGateMonthMinutes("2026-11-01", [GATE], open),
    { minutes: 1 + 2, unavailableRepositories: 0 },
  );
  assert(!reads.some((path) => path.includes("/92/")));
});

Deno.test("private gate usage settles authenticated terminal attempts with no runner allocation", async () => {
  const { open } = fixture({
    "/actions/runs/91/attempts/1/jobs": [],
    "/actions/runs/91/attempts/2/jobs": [
      job(91, 2, 1, 0, { runner_id: 0, conclusion: "failure" }),
      job(91, 2, 2, 0, { runner_id: null, conclusion: "cancelled" }),
      job(91, 2, 3, 0, { runner_id: 0, conclusion: "timed_out" }),
      job(91, 2, 4, 0, { runner_id: null, conclusion: "skipped" }),
      job(91, 2, 5, 0, {
        runner_id: null,
        status: "queued",
        conclusion: null,
        started_at: null,
        completed_at: null,
      }),
    ],
    "/actions/runs/92/attempts/1/jobs": [],
  });
  const scope = await open(GATE);
  assert.deepEqual(
    await readPrivateGateRunMinutes(scope, {
      id: 91,
      attempt: 2,
      head: HEAD,
      completed: true,
    }),
    { minutes: 0, complete: true },
  );
  for (const completed of [true, false]) {
    assert.deepEqual(
      await readPrivateGateRunMinutes(scope, {
        id: 92,
        attempt: 1,
        head: HEAD,
        completed,
      }),
      { minutes: 0, complete: completed },
    );
  }
});

Deno.test("private gate usage retains executed jobs when the runner id is missing", async () => {
  const started = new Date(STARTED);
  const ended = new Date(started.getTime() + 61_000).toISOString();
  const executed = job(91, 1, 1, 61, {
    runner_id: null,
    steps: [{
      status: "completed",
      conclusion: "success",
      started_at: STARTED,
      completed_at: ended,
    }],
  });
  const { open } = fixture({
    "/actions/runs/91/attempts/1/jobs": [executed],
    "/actions/runs/92/attempts/1/jobs": [{
      ...executed,
      id: 2,
      run_id: 92,
      completed_at: null,
    }],
  });
  const scope = await open(GATE);
  for (
    const [id, minutes, complete] of [[91, 2, true], [92, 0, false]] as const
  ) {
    assert.deepEqual(
      await readPrivateGateRunMinutes(scope, {
        id,
        attempt: 1,
        head: HEAD,
        completed: true,
      }),
      { minutes, complete },
    );
  }
});

Deno.test("private gate monthly usage counts jobs with an omitted runner id from proven execution", async () => {
  const { runner_id: _runnerId, ...jobDetails } = job(91, 1, 1, 61);
  const steps = [{
    status: "completed",
    conclusion: "success",
    started_at: jobDetails.started_at,
    completed_at: jobDetails.completed_at,
  }];
  for (
    const [completedAt, expected] of [
      [jobDetails.completed_at, { minutes: 2, unavailableRepositories: 0 }],
      [null, { minutes: 0, unavailableRepositories: 1 }],
    ] as const
  ) {
    const { open } = fixture({
      "/actions/runs": [run(91)],
      "/actions/runs/91/attempts/1/jobs": [{
        ...jobDetails,
        completed_at: completedAt,
        steps,
      }],
    });
    assert.deepEqual(
      await readPrivateGateMonthMinutes("2026-11-01", [GATE], open),
      expected,
    );
  }
});
