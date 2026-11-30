import assert from "node:assert/strict";
import type {
  IssueCandidateReviewRowV1,
  IssueCandidateReviewStoreV1,
} from "../../src/contracts/issue-candidate-review.ts";
import {
  type ModelRunReceiptV1,
  portError,
  portOk,
} from "../../src/contracts/ports.ts";
import { parseRepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import { MaxItems } from "../../src/contracts/validation.ts";
import {
  parseWorkRecordV1,
  type WorkRecordV1,
} from "../../src/contracts/work-record.ts";
import { planMatrixWave } from "../../src/host/matrix-planner.ts";
import {
  holdIssueCandidate,
  isIssueCandidateMode,
  markCandidateReviewAttempt,
  REVIEW_FIRST_MIGRATED_REF,
} from "../../src/repair/issue-candidate-markers.ts";
import {
  candidateBranch,
  candidatePreservationRef,
  implementationIntentKey,
} from "../../src/repair/keys.ts";
import { runRepairCycle } from "../../src/repair/loop-cycle.ts";
import { prepareMatrixIntakeV1 } from "../../src/repair/loop-intake.ts";
import { handleModelReceipt } from "../../src/repair/loop-implementation-result.ts";
import type { RepairCycleOptionsV1 } from "../../src/repair/loop-types.ts";
import { legacyReviewRef } from "../../src/repair/review-first-migration-classification.ts";
import { parseStepLine } from "../../src/repair/step-line.ts";
import { reservation, SHA1, SHA3, T0, workRecord } from "../state/helpers.ts";
import {
  existingPrLifecycleRig,
  seedFreshTakeoverIssue,
} from "./existing-pr-lifecycle-fixtures.ts";
import { FakeModel } from "./helpers.ts";
import { seededSnapshot } from "./loop-rig.ts";
import {
  BRANCH,
  intentFor,
  PRODUCER,
  setup,
} from "./review-first-migration-fixture.ts";

const CYCLE = { stepLimit: 1, deadline: T0 + 7_000_000 };
const CAPACITY = MaxItems.evidenceRefs;
const MIGRATED = {
  kind: "review_receipt",
  ref: REVIEW_FIRST_MIGRATED_REF,
} as const;
const STAMP = { digest: "4".repeat(64), deadline: T0 + 60_000 };
const UNPUBLISHED = {
  pr: null,
  pull: null,
  publishedHead: null,
  branch: null,
  wait: null,
} as const;

function historicalEvidence(count: number): WorkRecordV1["evidence"] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "review_receipt",
    ref: "artifact:historical-review/" + index,
  }));
}

type Rig = Awaited<ReturnType<typeof setup>>;

function seedPeer(rig: Rig, first: WorkRecordV1) {
  rig.deps.github.readLiveInputs = (request) =>
    Promise.resolve(portOk({
      issues: request.issues.map((number) => ({ number, state: "open" })),
      pulls: request.pulls.map((number) => ({ number, pull: null })),
      branches: request.branches.map((branch) => ({ branch, tip: SHA1 })),
    }));
  const peer = workRecord("issue-2", {
    source: { kind: "issue", id: "2", revision: SHA1 },
    related: { incidentId: null, issueNumber: 2 },
    classification: { severity: "P3", priority: 1 },
  });
  rig.state.repair = parseRepairStateSnapshotV1(seededSnapshot([first, peer]));
  return {
    current: () => rig.state.repair!.work.find(({ id }) => id === first.id),
    peer: () => rig.state.repair!.work.find(({ id }) => id === peer.id),
    peerBranch: candidateBranch(peer.id),
  };
}

async function capture<T>(run: () => Promise<T>) {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => lines.push(String(line));
  try {
    const result = await run();
    const deferrals = lines.filter((line) => line.includes('"sentinel_step"'))
      .map((line) => parseStepLine(JSON.parse(line)))
      .filter((line) => line?.outcome === "deferred");
    return { result, deferrals };
  } finally {
    console.log = original;
  }
}

function pass(rig: Rig, options: Partial<RepairCycleOptionsV1> = {}) {
  return capture(() => runRepairCycle(rig.deps, { ...CYCLE, ...options }));
}

Deno.test("review-first isolation defers a full migration and keeps older evidence", async (t) => {
  for (
    const [name, mode] of [
      ["preserved work", "hold"],
      ["open legacy pull request", "legacy"],
      ["ranked hold after migration", "ranked"],
    ] as const
  ) {
    await t.step(name, async () => {
      const rig = await setup(mode === "legacy" ? {} : UNPUBLISHED);
      const evidence = historicalEvidence(
        CAPACITY - (mode === "ranked" ? 0 : 1),
      );
      if (mode === "ranked") evidence[evidence.length - 1] = MIGRATED;
      const full = parseWorkRecordV1({
        ...rig.record,
        classification: { severity: "P3", priority: 2 },
        evidence,
        stepInputs: STAMP,
      });
      const rows = seedPeer(rig, full);

      const { result, deferrals } = await pass(rig);

      assert.equal(result.status, "step_limit", JSON.stringify(result));
      assert.deepEqual(rows.current(), full);
      assert.equal(rows.peer()?.target.branch, rows.peerBranch);
      assert.equal(rig.state.repairWrites, 1);
      assert.ok(
        deferrals.some((line) =>
          line?.recordId === full.id &&
          line.reason === "review_first_evidence_capacity"
        ),
        JSON.stringify(deferrals),
      );
    });
  }
});

Deno.test("review-first isolation counts deduplicated references at the V1 limit", async (t) => {
  await t.step("existing migration marker saves one hold slot", async () => {
    const rig = await setup(UNPUBLISHED);
    const evidence = [...historicalEvidence(CAPACITY - 2), MIGRATED];
    const source = parseWorkRecordV1({
      ...rig.record,
      classification: { severity: "P3", priority: 2 },
      evidence,
    });
    const rows = seedPeer(rig, source);

    const { result } = await pass(rig);

    assert.equal(result.status, "step_limit", JSON.stringify(result));
    const held = rows.current()!;
    assert.ok(isIssueCandidateMode(held));
    assert.equal(held.evidence.length, CAPACITY);
    assert.deepEqual(held.evidence.slice(0, evidence.length), evidence);
  });

  await t.step(
    "existing exact legacy reference saves one migration slot",
    async () => {
      const rig = await setup();
      const evidence = [...historicalEvidence(CAPACITY - 2), {
        kind: "review_receipt",
        ref: legacyReviewRef(rig.record),
      }];
      const rows = seedPeer(
        rig,
        parseWorkRecordV1({ ...rig.record, evidence }),
      );

      const { result } = await pass(rig);

      assert.equal(result.status, "step_limit", JSON.stringify(result));
      assert.deepEqual(rows.current()?.evidence, [...evidence, MIGRATED]);
    },
  );
});

Deno.test("review-first isolation defers row state faults in work, review and delivery", async (t) => {
  for (const phase of ["work", "review", "delivery"] as const) {
    await t.step(phase, async () => {
      const rig = await setup({ ...UNPUBLISHED, step: phase });
      const highPriority = {
        ...rig.record,
        classification: { severity: "P3", priority: 2 },
      } as const;
      const malformed = parseWorkRecordV1(
        phase === "work"
          ? {
            ...highPriority,
            evidence: [MIGRATED],
            intent: { ...intentFor("review_request"), kind: "merge" },
          }
          : {
            ...holdIssueCandidate(highPriority, T0 + 1000),
            nextStep: phase,
            ...(phase === "delivery" ? { evidence: [MIGRATED] } : {}),
            wait: null,
          },
      );
      const rows = seedPeer(rig, malformed);
      const ordered: string[] = [];

      const { result, deferrals } = await pass(rig, {
        onStep: (id) => ordered.push(id),
      });

      assert.equal(result.status, "step_limit", JSON.stringify(result));
      assert.deepEqual(ordered, [malformed.id, rows.peer()?.id]);
      assert.deepEqual(rows.current(), malformed);
      assert.equal(rows.peer()?.target.branch, rows.peerBranch);
      assert.ok(
        deferrals.some((line) =>
          line?.recordId === malformed.id &&
          line.reason === (phase === "work"
              ? "review_first_invalid_operation"
              : "review_first_missing_pull_identity")
        ),
        JSON.stringify(deferrals),
      );
    });
  }
});

Deno.test("review-first isolation defers a malformed journal in pre-ranking charge recovery", async () => {
  const rig = await setup(UNPUBLISHED);
  const held = markCandidateReviewAttempt(rig.record, {
    key: "b".repeat(64),
    round: 1,
  }, rig.clock.now());
  const record = parseWorkRecordV1({ ...held, nextStep: "review", wait: null });
  const rows = seedPeer(rig, record);
  rig.state.repair = parseRepairStateSnapshotV1({
    ...rig.state.repair!,
    reservations: [reservation("test-native-review-charge", {
      taskId: record.id,
      purpose: "review_request",
      head: SHA3,
    })],
  });
  let journalReads = 0;
  const journal: IssueCandidateReviewStoreV1 = {
    read: () => {
      journalReads++;
      return Promise.resolve(portOk({} as IssueCandidateReviewRowV1));
    },
    append: () => {
      throw new Error("a malformed journal must prevent a write");
    },
  };
  Object.assign(rig.state, { issueCandidateReviews: journal });
  const ordered: string[] = [];

  const { result, deferrals } = await pass(rig, {
    onStep: (id) => ordered.push(id),
  });

  assert.equal(result.status, "step_limit", JSON.stringify(result));
  assert.deepEqual(ordered, [rows.peer()?.id]);
  assert.equal(journalReads, 1);
  assert.deepEqual(rows.current(), record);
  assert.equal(rows.peer()?.target.branch, rows.peerBranch);
  assert.ok(
    deferrals.some((line) =>
      line?.recordId === record.id &&
      line.reason === "review_first_invalid_evidence"
    ),
    JSON.stringify(deferrals),
  );
});

async function serialRig(evidence: WorkRecordV1["evidence"]) {
  const rig = await setup({ ...UNPUBLISHED, preserve: false });
  const record = parseWorkRecordV1({
    ...rig.record,
    target: {
      base: SHA1,
      branch: BRANCH,
      head: null,
      pr: null,
      checkpoint: null,
    },
    counters: { attempts: 0, retries: 0, reviewRounds: 0 },
    classification: { severity: "P3", priority: 2 },
    evidence,
    stepInputs: STAMP,
  });
  const model = new FakeModel({ head: SHA3, changedPaths: ["src/fix.ts"] });
  rig.deps.model = model;
  rig.state.repair = parseRepairStateSnapshotV1(seededSnapshot([record]));
  const admissions: string[] = [], settlements: string[] = [];
  const reserve = rig.deps.budget.reserveModelStart.bind(rig.deps.budget);
  const settle = rig.deps.budget.settleModelStart.bind(rig.deps.budget);
  rig.deps.budget.reserveModelStart = (request) => {
    admissions.push(request.taskId);
    return reserve(request);
  };
  rig.deps.budget.settleModelStart = (request) => {
    settlements.push(request.id);
    return settle(request);
  };
  return { ...rig, record, model, admissions, settlements };
}

Deno.test("review-first serial isolation checks evidence before reserving across two passes", async () => {
  const rig = await serialRig(historicalEvidence(CAPACITY - 1));
  const rows = seedPeer(rig, rig.record);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { result, deferrals } = await pass(rig);
    assert.equal(result.status, "step_limit", JSON.stringify(result));
    assert.deepEqual(rows.current(), rig.record);
    assert.deepEqual(rows.current()?.evidence, rig.record.evidence);
    assert.equal(rig.admissions.includes(rig.record.id), false);
    assert.equal(
      rig.model.requests.some(({ taskId }) => taskId === rig.record.id),
      false,
    );
    assert.equal(
      rig.state.repair!.reservations.some(({ taskId }) =>
        taskId === rig.record.id
      ),
      false,
    );
    assert.ok(
      deferrals.some((line) =>
        line?.recordId === rig.record.id &&
        line.reason === "review_first_evidence_capacity"
      ),
      JSON.stringify(deferrals),
    );
  }
  assert.equal(rows.peer()?.target.branch, rows.peerBranch);
  assert.equal(rows.peer()?.target.head, SHA3);
  assert.equal(rig.model.requests.length, 1);
  assert.deepEqual(rig.admissions, [rows.peer()!.id]);
});

Deno.test("review-first serial exact fit preserves and holds the produced head once", async (t) => {
  const pending = {
    kind: "review_receipt" as const,
    ref:
      `artifact:issue-review-first/v1/preserving/${SHA1}/${SHA3}/${PRODUCER}`,
  };
  for (
    const [name, markers] of [
      ["no existing markers", []],
      ["deduplicated migration marker", [MIGRATED]],
      ["replaced duplicate migration markers", [MIGRATED, MIGRATED]],
      ["replaced preservation marker", [pending]],
      ["both existing markers", [MIGRATED, pending]],
    ] as const
  ) {
    await t.step(name, async () => {
      const history = historicalEvidence(CAPACITY - 2);
      const rig = await serialRig([...history, ...markers]);
      rig.github.preserveCandidate = (request) => {
        rig.github.preservationRequests.push(structuredClone(request));
        return Promise.resolve(portOk(undefined));
      };
      const started = await pass(rig);
      assert.equal(
        started.result.status,
        "step_limit",
        JSON.stringify(started.result),
      );
      assert.equal(rig.model.requests.length, 1);
      assert.deepEqual(rig.admissions, [rig.record.id]);
      const producing = rig.state.repair!.reservations[0]!;
      assert.equal(rig.state.repair!.reservations.length, 1);
      assert.equal(producing.taskId, rig.record.id);
      assert.equal(producing.outcome, "submitted");
      assert.deepEqual(rig.settlements, [producing.id]);
      const preserving = rig.current();
      assert.equal(preserving.target.head, SHA3);
      assert.equal(preserving.intent?.kind, "candidate_preservation");
      assert.equal(preserving.intent?.requestId, producing.id);
      assert.equal(
        preserving.intent?.key,
        implementationIntentKey(producing.id),
      );
      assert.deepEqual(preserving.evidence.slice(0, history.length), history);
      assert.equal(preserving.evidence.length, CAPACITY - 1);
      assert.equal(rig.github.preservationRequests.length, 0);

      const preserved = await pass(rig);
      assert.equal(
        preserved.result.status,
        "step_limit",
        JSON.stringify(preserved.result),
      );
      const held = rig.current();
      assert.equal(held.intent, null);
      assert.equal(held.target.head, SHA3);
      assert.ok(isIssueCandidateMode(held));
      assert.equal(held.wait?.reason, "manual");
      assert.equal(held.wait?.until, null);
      assert.deepEqual(held.evidence.slice(0, history.length), history);
      assert.equal(held.evidence.length, CAPACITY);
      assert.equal(
        held.evidence.filter(({ ref }) => ref === MIGRATED.ref).length,
        1,
      );
      assert.deepEqual(held.target.candidateState?.preserved, {
        operationKey: implementationIntentKey(producing.id),
        base: SHA1,
        head: SHA3,
        ref: await candidatePreservationRef(
          rig.record.repository,
          rig.record.id,
          implementationIntentKey(producing.id),
        ),
      });
      assert.equal(held.target.candidateState?.publishedHead, null);
      assert.equal(rig.github.preservationRequests.length, 1);
      assert.deepEqual(
        rig.github.preservationRequests[0]!.candidate,
        held.target.candidateState?.preserved,
      );
      assert.equal(rig.model.requests.length, 1);
      assert.deepEqual(rig.admissions, [rig.record.id]);
      assert.deepEqual(rig.settlements, [producing.id]);
      assert.deepEqual(rig.state.repair!.reservations, [producing]);
      assert.equal(
        rig.github.calls.some((call) => call.startsWith("push")),
        false,
      );
    });
  }
});

Deno.test("review-first isolation checks the eventual hold before starting preservation", async () => {
  const rig = await setup(UNPUBLISHED);
  const record = parseWorkRecordV1({
    ...rig.record,
    target: {
      base: SHA1,
      branch: BRANCH,
      head: null,
      pr: null,
      checkpoint: null,
    },
    intent: {
      kind: "implementation",
      key: implementationIntentKey(PRODUCER),
      startedAt: T0,
      branch: BRANCH,
      expectedHead: null,
      observedBase: SHA1,
      pr: null,
      requestId: PRODUCER,
      resultId: null,
    },
    evidence: historicalEvidence(CAPACITY - 1),
    stepInputs: STAMP,
  });
  rig.state.repair = parseRepairStateSnapshotV1(seededSnapshot([record], {
    reservations: [reservation(PRODUCER, {
      taskId: record.id,
      outcome: "submitted",
      settledAt: T0 + 1000,
    })],
  }));
  const receipt: ModelRunReceiptV1 = {
    invocationId: "test-implementation",
    outcome: "completed",
    actual: {
      evidenceKind: "request-runtime",
      provider: "sentinel-host",
      threadId: "test-thread",
      turnId: "test-turn",
      terminalOrigin: "runtime",
      observedTerminalStatus: "completed",
      observedModel: "gpt-reserve",
      observedReasoning: "max",
      durationMs: 100,
      outputChars: 100,
    },
    candidate: {
      head: SHA3,
      checkpointSha: null,
      changedPaths: ["src/fix.ts"],
    },
    error: null,
  };

  const result = await handleModelReceipt(
    rig.deps,
    rig.context(),
    record,
    PRODUCER,
    receipt,
    rig.deps.configs[0]!,
  );

  assert.equal(result.kind, "deferred", JSON.stringify(result));
  assert.deepEqual(rig.current(), record);
  assert.equal(rig.state.repairWrites, 0);
});

Deno.test("review-first isolation continues matrix planning after a publication deferral", async () => {
  const rig = await setup({
    pr: null,
    pull: null,
    descriptorless: true,
    intent: intentFor("pull_request"),
    wait: null,
  });
  const held = holdIssueCandidate({
    ...rig.record,
    evidence: historicalEvidence(CAPACITY - 2),
  }, rig.clock.now());
  const record = parseWorkRecordV1({ ...held, wait: null, stepInputs: STAMP });
  const rows = seedPeer(rig, record);
  const fresh = rows.peer()!;
  const peer = parseWorkRecordV1({
    ...fresh,
    target: { ...fresh.target, branch: rows.peerBranch },
  });
  rig.state.repair = parseRepairStateSnapshotV1(seededSnapshot([record, peer]));
  rig.github.findPullRequestByHeadRef = () =>
    Promise.resolve(portError("unavailable", "test publication read outage"));

  const report = await planMatrixWave(rig.deps, {
    waveId: "review-first-publication-deferral",
    run: { runId: 1, runAttempt: 1, launcherSha: SHA1 },
    runtimeSha: SHA1,
    generation: 1,
    deadline: CYCLE.deadline,
    plannedAt: rig.clock.now(),
    maxCells: 1,
  });

  assert.deepEqual(report.plan.cells.map((cell) => cell.taskId), [peer.id]);
  assert.deepEqual(
    report.deferredRecords?.map(({ taskId, reason }) => [taskId, reason]),
    [[record.id, "review_first_evidence_capacity"]],
  );
  assert.deepEqual(rows.current(), record);
});

Deno.test("review-first isolation logs a matrix intake takeover deferral and assigns its peer", async () => {
  const rig = existingPrLifecycleRig();
  const context = await seedFreshTakeoverIssue(rig);
  const fresh = context.snapshot.work[0]!;
  const record = parseWorkRecordV1({
    ...fresh,
    evidence: [...historicalEvidence(CAPACITY - 1), MIGRATED],
  });
  const peer = workRecord("issue-2", {
    source: { kind: "issue", id: "2", revision: SHA1 },
    related: { incidentId: null, issueNumber: 2 },
  });
  rig.state.repair = parseRepairStateSnapshotV1({
    ...context.snapshot,
    work: [record, peer],
  });
  const issueDigest = "a".repeat(64);
  const { owner, name } = record.repository;
  const repository = { owner, name };
  rig.takeover.authorizeAdoption = () => Promise.resolve(portOk(undefined));
  rig.takeover.discover = ({ record: observed }) =>
    Promise.resolve(
      observed.id === record.id
        ? {
          status: "candidate",
          candidate: {
            binding: {
              repository: record.repository,
              taskId: record.id,
              issueNumber: record.related.issueNumber!,
              issueNodeId: "fixture-issue",
              issueDigest,
              pullRequest: 7,
              pullNodeId: "fixture-pull",
              headRepositoryId: "fixture-repo",
              headRepository: repository,
              headRef: "owner/issue-1",
              baseRef: "development",
              author: "owner",
            },
            head: SHA3,
            base: SHA1,
            state: "open",
            issueOpen: true,
            associationComplete: true,
            associated: true,
            reciprocalComplete: true,
            reciprocalIssues: [{
              number: 1,
              nodeId: "fixture-issue",
              repository,
            }],
            openCandidates: [{ number: 7, nodeId: "fixture-pull" }],
            headRefExists: true,
            sameRepository: true,
            writableBranch: true,
            protectedPathsClear: true,
            queueCustodyClear: true,
          },
        }
        : { status: "none", issueDigest },
    );

  const { result, deferrals } = await capture(() =>
    prepareMatrixIntakeV1(rig.deps, rig.options)
  );

  assert.equal(result.status, "idle", JSON.stringify(result));
  const after = await rig.snapshot();
  assert.deepEqual(after.work.find((row) => row.id === record.id), record);
  assert.equal(
    after.work.find((row) => row.id === peer.id)?.target.branch,
    candidateBranch(peer.id),
  );
  assert.ok(
    deferrals.some((line) =>
      line?.recordId === record.id &&
      line.reason === "review_first_evidence_capacity"
    ),
    JSON.stringify(deferrals),
  );
});

Deno.test("review-first isolation scopes a rejected local work transition to its row", async () => {
  const rig = await setup({ step: "review", wait: null });
  const record = parseWorkRecordV1({
    ...rig.record,
    evidence: [MIGRATED],
    counters: { ...rig.record.counters, stalled: Number.MAX_SAFE_INTEGER },
  });
  const rows = seedPeer(rig, record);

  const { result, deferrals } = await pass(rig);

  assert.equal(result.status, "step_limit", JSON.stringify(result));
  assert.deepEqual(rows.current(), record);
  assert.equal(rows.peer()?.target.branch, rows.peerBranch);
  assert.ok(
    deferrals.some((line) =>
      line?.recordId === record.id &&
      line.reason === "review_first_invalid_work_transition"
    ),
    JSON.stringify(deferrals),
  );
});

Deno.test("review-first isolation preserves fatal unmarked and store errors", async (t) => {
  await t.step("unmarked row error", async () => {
    const rig = await setup({ ...UNPUBLISHED, step: "delivery" });
    const rows = seedPeer(rig, rig.record);

    const { result } = await pass(rig);

    assert.deepEqual(result, {
      status: "state_error",
      detail: "delivery without PR/head identity",
    });
    assert.equal(rows.peer()?.target.branch, null);
    assert.equal(rig.state.repairWrites, 0);
  });

  for (const fault of ["read outage", "CAS ambiguity"] as const) {
    await t.step(fault, async () => {
      const rig = await setup(UNPUBLISHED);
      const record = parseWorkRecordV1({
        ...rig.record,
        classification: { severity: "P3", priority: 2 },
        evidence: [MIGRATED],
      });
      const rows = seedPeer(rig, record);

      const { result } = await pass(rig, {
        onStep: (id) => {
          assert.equal(id, record.id);
          if (fault === "read outage") {
            rig.state.readRepair = () =>
              Promise.resolve(portError("unavailable", "test state outage"));
          } else {
            rig.state.ambiguousRepairNext = true;
          }
        },
      });

      assert.deepEqual(result, {
        status: "state_error",
        detail: fault === "read outage"
          ? "repair state unavailable"
          : "checkpoint CAS conflict or ambiguity",
      });
      assert.deepEqual(rows.current(), record);
      assert.equal(rows.peer()?.target.branch, null);
    });
  }
});
