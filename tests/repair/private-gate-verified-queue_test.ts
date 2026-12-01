import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  type Clock,
  type MergeRequestV1,
  portError,
  portOk,
} from "../../src/contracts/ports.ts";
import {
  PRIVATE_GATE_CANDIDATE_ABSENT,
  type PrivateGateBindingV1,
  type PrivateGateDecisionV1,
  type PrivateGateDeliveryPortV1,
  privateGateKey,
  type PrivateGateLandingV1,
  privateGateRef,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-receipt.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type { WorkRecordV1 } from "../../src/contracts/work-record.ts";
import {
  mergeIntentKey,
  reviewOperationKey,
  reviewReceiptId,
} from "../../src/repair/keys.ts";
import {
  createRunBounds,
  loadRepairContext,
  runRepairCycle,
} from "../../src/repair/loop.ts";
import { requestReviewFor } from "../../src/repair/loop-review-request.ts";
import { scopeLocalRepairIssues } from "../../src/host/local-github.ts";
import { SHA1, SHA2, SHA3, T0 } from "../state/helpers.ts";
import { check } from "./ci-first-rig.ts";
import { APP, queueRig } from "./delivery-queue-rig.ts";
import { completedReceipt } from "./loop-review-fixtures.ts";
import { MINUTE, sha } from "./review-round-cap-rig.ts";

const REPOSITORY = {
  owner: "example-org",
  name: "repair-target",
  installationId: 7,
};
const LOW = 1;
const HIGH = 2;
const pullNumber = (issue: number) => 100 + issue;
const candidateHead = (issue: number) => sha(0x100 + issue);

type GateOutcome = "passed" | "failed" | "waiting" | "unavailable" | "stale";

async function gateDecision(
  subject: PrivateGateSubjectV1,
  outcome: GateOutcome,
): Promise<PrivateGateDecisionV1> {
  if (outcome === "unavailable") throw new Error("gate read unavailable");
  if (outcome === "waiting") return { kind: "waiting", reason: "run pending" };
  const binding: PrivateGateBindingV1 = {
    ...subject,
    target: { fullName: `${REPOSITORY.owner}/${REPOSITORY.name}`, id: 7 },
    gate: { fullName: "example-org/ci-gate", id: 9 },
    workflowId: 12,
    workflowPath: ".github/workflows/ci.yml",
    workflowBlob: SHA1,
    event: "workflow_dispatch",
    expectedJobs: ["validate"],
    tree: SHA3,
    base: outcome === "stale" ? SHA2 : subject.base,
  };
  const key = await privateGateKey(binding);
  const verdict = outcome === "failed" ? "failed" : "passed";
  return {
    kind: verdict,
    receipt: {
      version: 1,
      request: {
        version: 1,
        binding,
        key,
        ref: privateGateRef(key),
        commit: SHA2,
      },
      run: {
        id: subject.issueNumber,
        runNumber: subject.issueNumber,
        attempt: 1,
      },
      outcome: verdict,
      jobs: [{
        id: subject.issueNumber,
        name: "validate",
        runnerId: 10,
        conclusion: verdict === "passed" ? "success" : "failure",
      }],
      url:
        `https://github.com/example-org/ci-gate/actions/runs/${subject.issueNumber}`,
    },
  };
}

async function reviewed(issue: number, base = SHA1) {
  const pr = pullNumber(issue);
  const head = candidateHead(issue);
  return completedReceipt(pr, head, base, {
    id: await reviewReceiptId(reviewOperationKey(pr, head, 1), head),
    repository: REPOSITORY,
    expectedReviewer: APP,
    observedReviewer: APP,
    requestId: `review-${issue}`,
    resultId: `result-${issue}`,
    taskAcceptance: {
      issueNumber: issue,
      taskDigest: await reviewTaskStatementDigest({
        issueNumber: issue,
        title: `issue ${issue}`,
        body: "",
      }),
      verdict: "fulfilled",
      evidence: ["The candidate fulfills the task."],
    },
  });
}

async function fixture(options: {
  enroll?: boolean;
  lowGate?: GateOutcome;
  lowBase?: GitSha;
  lowReview?: boolean;
  lowFailedCheck?: boolean;
  lowNativeState?: "unreadable" | "pending";
  lowIssue?: "edited" | "opted_out";
  unapproved?: number;
  intents?: Record<number, number>;
  highBase?: GitSha;
  highNeedsReview?: boolean;
  count?: number;
  candidateLane?: (clock: Clock) => PrivateGateDeliveryPortV1;
  gateOutcome?: (issue: number, mode: "advance" | "verify") => GateOutcome;
} = {}) {
  const count = options.count ?? 2;
  const queue = await queueRig(count, {
    repository: REPOSITORY,
    reviewer: APP,
    reviews: [
      ...(options.highNeedsReview
        ? []
        : [await reviewed(HIGH, options.highBase)]),
      ...await Promise.all(
        Array.from({ length: count - 2 }, (_, index) => reviewed(index + 3)),
      ),
      ...(options.lowReview === false
        ? []
        : [await reviewed(LOW, options.lowBase)]),
    ],
    shape: (records) =>
      records.toReversed().map((row): WorkRecordV1 => ({
        ...row,
        nextStep: row.related.issueNumber === HIGH && options.highNeedsReview
          ? "review"
          : "delivery",
        target: {
          ...row.target,
          base: row.related.issueNumber === LOW
            ? options.lowBase ?? SHA1
            : options.highBase ?? SHA1,
        },
        createdAt: row.related.issueNumber === HIGH ? T0 - 4_000 : T0 - 2_000,
        updatedAt: row.related.issueNumber === HIGH ? T0 - 1_000 : T0,
        counters: {
          ...row.counters,
          reviewRounds:
            row.related.issueNumber === HIGH && options.highNeedsReview ? 0 : 1,
        },
        intent: options.intents?.[row.related.issueNumber!] === undefined
          ? null
          : {
            kind: "merge",
            key: mergeIntentKey(row.target.pr!, row.target.head!),
            startedAt: options.intents[row.related.issueNumber!],
            branch: row.target.branch,
            pr: row.target.pr,
            expectedHead: row.target.head,
            observedBase: row.related.issueNumber === LOW
              ? options.lowBase ?? SHA1
              : options.highBase ?? SHA1,
            requestId: `review-${row.related.issueNumber}`,
            resultId: `result-${row.related.issueNumber}`,
          },
      })),
  });
  const { github } = queue;
  const readIssue = github.readIssue.bind(github);
  github.readIssue = async (issue) => {
    const read = await readIssue(issue);
    if (issue !== LOW || !read.ok || read.value === null) return read;
    return portOk({
      ...read.value,
      ...(options.lowIssue === "edited"
        ? { body: "The task was edited." }
        : {}),
      ...(options.lowIssue === "opted_out"
        ? { labels: ["sentinel:skip"] }
        : {}),
    });
  };
  if (options.lowFailedCheck) {
    github.checksByHead.set(candidateHead(LOW), [
      {
        ...check("validate", candidateHead(LOW), "failure"),
        app: "github-actions",
      },
    ]);
  }
  if (options.lowNativeState !== undefined) {
    const head = candidateHead(LOW);
    github.checksByHead.set(head, [
      options.lowNativeState === "unreadable"
        ? {
          ...check("validate", head, "failure"),
          app: "github-actions",
          actionsJob: { kind: "unreadable" },
        }
        : check("validate", head, null, "in_progress"),
    ]);
  }
  const calls: { issue: number; mode: "advance" | "verify" }[] = [];
  const landings: PrivateGateLandingV1[] = [];
  const gate: PrivateGateDeliveryPortV1 = {
    evaluate: (subject, mode) => {
      calls.push({ issue: subject.issueNumber, mode });
      return gateDecision(
        subject,
        options.gateOutcome?.(subject.issueNumber, mode) ??
          (subject.issueNumber === LOW
            ? options.lowGate ?? "passed"
            : "passed"),
      );
    },
    recordLanding(landing) {
      landings.push(landing);
      return Promise.resolve(portOk(undefined));
    },
  };
  const connectedGate = options.candidateLane?.(queue.clock) ?? gate;
  const launcherSurface = github.launcherSurface.bind(github);
  github.launcherSurface = () => {
    const ordinary = launcherSurface();
    return {
      ...ordinary,
      readBaseTip: (ref) =>
        ref === "development"
          ? ordinary.readBaseTip(ref)
          : Promise.resolve(github.heads.get(ref) ?? null),
      readIssueFacts: async (issue) => {
        const facts = await ordinary.readIssueFacts?.(issue);
        return facts == null ? null : {
          ...facts,
          labels: issue === LOW && options.lowIssue === "opted_out"
            ? ["sentinel:skip"]
            : [],
        };
      },
      ...(options.enroll === false ? {} : {
        privateGate: connectedGate,
        privateGateChecks: async (head) => {
          const result = await github.readChecks(head as GitSha);
          return result.ok ? result.value.checks : null;
        },
      }),
    };
  };
  if (options.enroll !== false) {
    Object.defineProperty(github, "privateGate", { value: connectedGate });
    const read = github.readPullRequest.bind(github);
    Object.assign(github, {
      publicationIdentity: APP,
      canMergePrivateGate: (request: MergeRequestV1) =>
        Promise.resolve(
          request.pullRequestNumber !== pullNumber(options.unapproved ?? 0),
        ),
      readPullRequest: async (number: number) => {
        const pull = await read(number);
        if (!pull.ok || pull.value === null) return pull;
        return portOk({
          ...pull.value,
          author: APP,
          mergedBy: pull.value.state === "merged" ? APP : null,
        });
      },
    });
  }
  const callsAtMerge: typeof calls[number][][] = [];
  const merge = github.mergePullRequest.bind(github);
  Object.assign(github, {
    readCommitTree: () => Promise.resolve(portOk(SHA3)),
    mergePullRequest: async (request: Parameters<typeof merge>[0]) => {
      if (
        options.unapproved !== undefined &&
        request.pullRequestNumber === pullNumber(options.unapproved)
      ) {
        return portOk({
          outcome: "blocked" as const,
          reason: "review_required" as const,
          head: request.expectedHead,
        });
      }
      callsAtMerge.push([...calls]);
      const base = github.remoteBase;
      const result = await merge(request);
      const pull = github.pulls.get(request.pullRequestNumber);
      if (
        result.ok && result.value.outcome === "merged" && pull !== undefined
      ) {
        pull.mergedOnto = base;
      }
      return result;
    },
  });
  const runtime = async () =>
    await runRepairCycle(queue.deps, {
      deadline: queue.clock.now() + 60 * MINUTE,
      stepLimit: 1,
    });
  return { ...queue, calls, callsAtMerge, landings, runtime };
}

function mergeIntentOwners(
  writes: readonly RepairStateSnapshotV1[],
): number[] {
  return [
    ...new Set(
      writes.flatMap((snapshot) =>
        snapshot.work.filter((row) => row.intent?.kind === "merge")
          .map((row) => row.related.issueNumber!)
      ),
    ),
  ];
}

Deno.test("private gate repair cycle elects the lowest verified issue despite older delivery peers", async () => {
  const rig = await fixture();
  const before = await rig.snapshot();
  const result = await rig.runtime();
  assert.equal(rig.github.merged[0], pullNumber(LOW), JSON.stringify(result));
  assert.deepEqual(mergeIntentOwners(rig.writes), [LOW]);
  assert.deepEqual(rig.callsAtMerge[0]?.slice(0, 2), [
    { issue: HIGH, mode: "advance" },
    { issue: LOW, mode: "verify" },
  ]);
  assert.equal(rig.landings[0]?.pullNumber, pullNumber(LOW));
  assert.deepEqual((await rig.snapshot()).reservations, before.reservations);
});

Deno.test("private gate launcher leaves potentially contested merge intents for the native election", async () => {
  const rig = await fixture();
  const before = await rig.snapshot();
  const actions = await rig.launcher();
  assert.deepEqual(mergeIntentOwners(rig.writes), [], actions.join("\n"));
  assert.match(actions.join("\n"), /private_gate_runtime_election/);
  assert.deepEqual(rig.github.launcherMerges, []);
  assert.deepEqual((await rig.snapshot()).reservations, before.reservations);
  assert.ok(rig.calls.length > 0);
  assert.ok(rig.calls.every(({ mode }) => mode === "verify"));
});

Deno.test("private gate launcher leaves ordinary oldest-first delivery when enrollment is off", async () => {
  const rig = await fixture({ enroll: false });
  await rig.launcher();
  assert.deepEqual(rig.github.launcherMerges.map(({ pr }) => pr), [
    pullNumber(HIGH),
  ]);
  assert.deepEqual(rig.calls, []);
});

const faultCases: Record<string, Parameters<typeof fixture>[0]> = {
  "stale recorded base": { lowBase: SHA2 },
  "receipt for a stale base": { lowGate: "stale" },
  "gate verification is unavailable": { lowGate: "unavailable" },
  "gate verification is pending": { lowGate: "waiting" },
  "gate was verified red": { lowGate: "failed" },
  "current native review is missing": { lowReview: false },
  "target CI ran and failed": { lowFailedCheck: true },
  "issue acceptance is stale": { lowIssue: "edited" },
  "issue opted out": { lowIssue: "opted_out" },
};

Deno.test("private gate repair and launcher let the verified issue pass each faulty lower peer", async (t) => {
  for (const [description, options] of Object.entries(faultCases)) {
    await t.step(description, async () => {
      const runtime = await fixture(options);
      const before = await runtime.snapshot();
      const result = await runtime.runtime();
      assert.equal(
        runtime.github.merged[0],
        pullNumber(HIGH),
        JSON.stringify(result),
      );
      assert.deepEqual(mergeIntentOwners(runtime.writes), [HIGH]);
      assert.ok(
        runtime.callsAtMerge[0]?.every(
          ({ issue, mode }) => issue !== LOW || mode === "verify",
        ),
      );
      assert.deepEqual(
        (await runtime.snapshot()).reservations,
        before.reservations,
      );
      const launcher = await fixture(options);
      const actions = await launcher.launcher();
      const owners = mergeIntentOwners(launcher.writes);
      assert.ok(
        owners.length <= 1 && owners.every((issue) => issue === HIGH),
        actions.join("\n"),
      );
      assert.ok(launcher.calls.every(({ mode }) => mode === "verify"));
      await launcher.runtime();
      assert.deepEqual(launcher.github.merged, [pullNumber(HIGH)]);
      assert.deepEqual(launcher.github.launcherMerges, []);
    });
  }
});

Deno.test("private gate runtime repeats the election before persisting intent", async () => {
  let lowerReads = 0;
  const rig = await fixture({
    gateOutcome: (issue, mode) =>
      issue === LOW && mode === "verify" && ++lowerReads === 1
        ? "waiting"
        : "passed",
  });
  await rig.runtime();
  assert.deepEqual(mergeIntentOwners(rig.writes), [LOW]);
  assert.deepEqual(rig.callsAtMerge[0]?.slice(0, 4), [
    { issue: HIGH, mode: "advance" },
    { issue: LOW, mode: "verify" },
    { issue: HIGH, mode: "verify" },
    { issue: LOW, mode: "verify" },
  ]);
});

Deno.test("private gate already-armed merge reconciles ahead of a newly verified lower issue", async () => {
  let ready = false;
  const rig = await fixture({
    intents: { [HIGH]: T0 - 10_000 },
    gateOutcome: (issue) => issue === LOW && !ready ? "waiting" : "passed",
  });
  const before = await rig.snapshot();
  await rig.launcher();
  assert.equal(
    (await rig.snapshot()).work.find((work) =>
      work.related.issueNumber === HIGH
    )?.intent?.kind,
    "merge",
  );
  ready = true;
  await rig.launcher();
  assert.equal(
    (await rig.snapshot()).work.find((work) => work.related.issueNumber === LOW)
      ?.intent,
    null,
  );
  await rig.runtime();
  assert.deepEqual(rig.github.merged, [pullNumber(HIGH)]);
  assert.equal(rig.landings[0]?.pullNumber, pullNumber(HIGH));
  assert.deepEqual((await rig.snapshot()).reservations, before.reservations);
});

Deno.test("an older merge intent lacking approval cannot hold an eligible peer", async () => {
  const rig = await fixture({
    intents: { [LOW]: T0 - 10_000 },
    unapproved: LOW,
  });
  await rig.runtime();
  assert.deepEqual(rig.github.merged, [pullNumber(HIGH)]);
});

Deno.test("two eligible saved intents elect the older attempt before issue or state order", async () => {
  const rig = await fixture({
    intents: { [LOW]: T0 - 10_000, [HIGH]: T0 - 5_000 },
  });
  await rig.runtime();
  assert.deepEqual(rig.github.merged, [pullNumber(LOW)]);
});

Deno.test("an on-tip intent without approval does not hold the enrolled refresh queue", async () => {
  const rig = await fixture({
    highBase: SHA2,
    intents: { [LOW]: T0 - 10_000 },
    unapproved: LOW,
  });
  await rig.runtime();
  const high = (await rig.snapshot()).work.find((work) =>
    work.related.issueNumber === HIGH
  );
  assert.ok(
    high?.intent?.kind === "base_refresh" || high?.target.base === SHA1,
  );
});

Deno.test("pre-review refresh only yields to an enrolled peer with live merge authority", async (t) => {
  for (
    const [label, enroll, lowGate, refresh] of [
      ["unenrolled", false, "unavailable", false],
      ["enrolled with an unreadable peer", true, "unavailable", true],
      ["enrolled with a verified peer", true, "passed", false],
    ] as const
  ) {
    await t.step(label, async () => {
      const rig = await fixture({
        enroll,
        lowGate,
        highBase: SHA2,
        highNeedsReview: true,
      });
      const context = await loadRepairContext(
        rig.deps,
        createRunBounds(rig.deps, { deadline: rig.clock.now() + 60 * MINUTE }),
      );
      assert.ok(context);
      const record = context.snapshot.work.find((work) =>
        work.related.issueNumber === HIGH
      );
      assert.ok(record);
      const reservations = context.snapshot.reservations;
      const result = await requestReviewFor(
        rig.deps,
        context,
        record,
        pullNumber(HIGH),
      );
      const after = await rig.snapshot();
      const current = after.work.find((work) => work.id === record.id);
      assert.ok(current);
      if (refresh) {
        assert.equal(result.kind, "progress", JSON.stringify(result));
        assert.equal(current.intent?.kind, "base_refresh");
        assert.equal(current.intent.observedBase, SHA1);
      } else {
        assert.equal(result.kind, "deferred");
        assert.match(result.detail, /issue-1 goes first$/);
        assert.equal(current.intent, null);
      }
      assert.deepEqual(
        rig.calls,
        enroll ? [{ issue: LOW, mode: "verify" }] : [],
      );
      assert.deepEqual(rig.github.reviewed, []);
      assert.deepEqual(after.reservations, reservations);
    });
  }
});

function observedCandidateLane() {
  const requests: {
    subject: PrivateGateSubjectV1;
    settlesAt: number;
    landed: boolean;
    retired?: true;
  }[] = [];
  let maxInFlight = 0;
  const same = (left: PrivateGateSubjectV1, right: PrivateGateSubjectV1) =>
    left.workId === right.workId && left.base === right.base &&
    left.head === right.head && left.taskDigest === right.taskDigest;
  return {
    requests,
    maxInFlight: () => maxInFlight,
    connect(clock: Clock): PrivateGateDeliveryPortV1 {
      return {
        async evaluate(subject, mode) {
          const existing = requests.find((row) => same(row.subject, subject));
          if (existing !== undefined) {
            return clock.now() < existing.settlesAt
              ? { kind: "waiting", reason: "fixture run in progress" }
              : await gateDecision(subject, "passed");
          }
          if (mode === "verify") {
            return { kind: "waiting", reason: PRIVATE_GATE_CANDIDATE_ABSENT };
          }
          requests.push({
            subject,
            settlesAt: clock.now() + 20 * MINUTE,
            landed: false,
          });
          maxInFlight = Math.max(
            maxInFlight,
            requests.filter((row) => !row.landed && row.retired !== true)
              .length,
          );
          return { kind: "waiting", reason: "fixture run in progress" };
        },
        candidateOwner(baseRef) {
          const owner = requests.find((row) =>
            row.subject.baseRef === baseRef && !row.landed &&
            row.retired !== true
          );
          return Promise.resolve(portOk(owner?.subject ?? null));
        },
        retireCandidate(subject) {
          const prior = requests.find((row) => same(row.subject, subject));
          if (!prior || clock.now() < prior.settlesAt) {
            return Promise.resolve(
              portError("unavailable", "fixture run has not settled"),
            );
          }
          prior.retired = true;
          return Promise.resolve(portOk(undefined));
        },
        recordLanding(landing, observation) {
          const landed = requests.find((row) =>
            row.subject.workId === landing.workId &&
            row.subject.head === landing.head &&
            row.subject.base === landing.base
          );
          assert.ok(landed);
          assert.equal(observation.baseRef, landed.subject.baseRef);
          assert.deepEqual(observation.parents, [landing.base, landing.head]);
          landed.landed = true;
          return Promise.resolve(portOk(undefined));
        },
      };
    },
  };
}

Deno.test("four ready private repairs land with four serialized candidate gate requests", async () => {
  const lane = observedCandidateLane();
  const rig = await fixture({ count: 4, candidateLane: lane.connect });
  // A concurrent maintenance pass can observe, but never owns a paid start.
  await Promise.all([rig.launcher(), rig.runtime()]);
  await rig.drive(35, { launcher: true });
  assert.equal(lane.maxInFlight(), 1);
  assert.deepEqual(lane.requests.map(({ subject }) => subject.issueNumber), [
    1,
    2,
    3,
    4,
  ]);
  assert.deepEqual(rig.github.merged, [1, 2, 3, 4].map(pullNumber));
  assert.deepEqual(lane.requests.map(({ subject }) => subject.base), [
    SHA1,
    ...rig.github.merged.slice(0, -1).map((pr) =>
      rig.github.pulls.get(pr)!.mergeSha!
    ),
  ]);
  assert.ok(lane.requests.every(({ landed }) => landed));
});

Deno.test("a later lower issue cannot displace an in-flight private candidate", async () => {
  const lane = observedCandidateLane();
  const rig = await fixture({ candidateLane: lane.connect });
  let lowerReady = false;
  const readIssue = rig.github.readIssue.bind(rig.github);
  rig.github.readIssue = async (issue) => {
    const read = await readIssue(issue);
    return lowerReady || issue !== LOW || !read.ok || read.value === null
      ? read
      : portOk({ ...read.value, labels: ["sentinel:skip"] });
  };
  await rig.runtime();
  assert.deepEqual(lane.requests.map(({ subject }) => subject.issueNumber), [
    HIGH,
  ]);
  lowerReady = true;
  await rig.drive(1, { launcher: true });
  assert.deepEqual(lane.requests.map(({ subject }) => subject.issueNumber), [
    HIGH,
  ]);
  await rig.drive(20, { launcher: true });
  assert.deepEqual(lane.requests.map(({ subject }) => subject.issueNumber), [
    HIGH,
    LOW,
  ]);
  assert.equal(lane.maxInFlight(), 1);
  assert.deepEqual(rig.github.merged, [HIGH, LOW].map(pullNumber));
});

Deno.test("unreadable native evidence cannot win or advance a private candidate request", async (t) => {
  for (
    const [state, expected] of [["unreadable", HIGH], ["pending", LOW]] as const
  ) {
    await t.step(state, async () => {
      const lane = observedCandidateLane();
      const rig = await fixture({
        candidateLane: lane.connect,
        lowNativeState: state,
      });
      await rig.drive(1);
      assert.deepEqual(
        lane.requests.map(({ subject }) => subject.issueNumber),
        [expected],
      );
    });
  }
});

Deno.test("a settled stale candidate releases its private gate lane without credit", async (t) => {
  for (
    const change of [
      "closed pull",
      "external push",
      "owner wait",
      "edited task",
      "opted-out issue",
      "unreadable opt-out",
      "unreadable branch",
    ] as const
  ) {
    await t.step(change, async () => {
      const lane = observedCandidateLane();
      const rig = await fixture({ candidateLane: lane.connect });
      await rig.runtime();
      assert.deepEqual(
        lane.requests.map(({ subject }) => subject.issueNumber),
        [LOW],
      );
      const lowPull = rig.github.pulls.get(pullNumber(LOW))!;
      const original = lane.requests[0]!.subject;
      let unfilteredUnavailable = change === "unreadable opt-out";
      if (change === "closed pull") {
        const read = rig.github.readPullRequest.bind(rig.github);
        rig.github.readPullRequest = async (number) => {
          const current = await read(number);
          return number === lowPull.number && current.ok &&
              current.value !== null
            ? portOk({ ...current.value, state: "closed" as const })
            : current;
        };
      } else if (change === "external push" || change === "unreadable branch") {
        rig.github.heads.set(lowPull.branch, sha(0x999));
      } else if (change === "owner wait") {
        const prior = await rig.state.readRepair();
        assert.ok(prior.ok && prior.value.status === "found");
        const { snapshot, head } = prior.value;
        const now = rig.clock.now();
        const next = await rig.state.writeRepair({
          ...snapshot,
          stateHead: head,
          sequence: snapshot.sequence + 1,
          work: snapshot.work.map((row) =>
            row.related.issueNumber !== LOW ? row : {
              ...row,
              ownerLanding: { paths: [".github"], since: now },
              wait: { reason: "manual", since: now, until: null },
            }
          ),
        }, head);
        assert.ok(
          next.ok && next.value.status === "applied",
          JSON.stringify(next),
        );
      } else if (
        change === "opted-out issue" || change === "unreadable opt-out"
      ) {
        const read = rig.github.readIssue.bind(rig.github);
        const optedOut = async (issueNumber: number) => {
          const current = await read(issueNumber);
          return issueNumber === LOW && current.ok && current.value !== null
            ? portOk({ ...current.value, labels: ["Sentinel:Skip"] })
            : current;
        };
        Object.assign(rig.github, {
          readIssue: optedOut,
          readUnfilteredIssue: (issueNumber: number) =>
            unfilteredUnavailable
              ? Promise.resolve(
                portError(
                  "unavailable",
                  "fixture unfiltered issue unavailable",
                ),
              )
              : optedOut(issueNumber),
        });
        scopeLocalRepairIssues(rig.github);
        assert.deepEqual(await rig.github.readIssue(LOW), portOk(null));
      } else {
        const read = rig.github.readIssue.bind(rig.github);
        rig.github.readIssue = async (issue) => {
          const current = await read(issue);
          return issue === LOW && current.ok && current.value !== null
            ? portOk({ ...current.value, body: "The source task changed." })
            : current;
        };
      }

      // A stale subject can release its slot only once the prior paid run settles.
      await rig.drive(1, { launcher: true });
      assert.equal(lane.requests[0]!.retired, undefined);
      assert.equal(lane.requests.length, 1);
      rig.clock.advance(21 * MINUTE);
      if (change === "unreadable branch") {
        const read = rig.github.readRef.bind(rig.github);
        rig.github.readRef = (ref) =>
          ref === `refs/heads/${lowPull.branch}`
            ? Promise.resolve(
              portError("unavailable", "fixture branch unavailable"),
            )
            : read(ref);
        await rig.drive(2, { launcher: true });
        assert.equal(lane.requests[0]!.retired, undefined);
        assert.equal(lane.requests.length, 1);
        rig.github.readRef = read;
      }
      if (change === "unreadable opt-out") {
        await rig.drive(2, { launcher: true });
        assert.equal(lane.requests[0]!.retired, undefined);
        assert.equal(lane.requests.length, 1);
        unfilteredUnavailable = false;
      }
      for (
        let cycle = 0;
        cycle < 12 && rig.github.merged.length === 0;
        cycle++
      ) {
        await rig.drive(1, { launcher: true });
      }
      assert.deepEqual(rig.github.merged, [pullNumber(HIGH)]);
      assert.deepEqual(
        lane.requests.slice(0, 2).map(({ subject }) => subject.issueNumber),
        [LOW, HIGH],
      );
      assert.equal(
        lane.requests.filter(({ subject }) =>
          subject.workId === original.workId &&
          subject.base === original.base &&
          subject.head === original.head &&
          subject.taskDigest === original.taskDigest
        ).length,
        1,
      );
      assert.equal(lane.requests[0]!.retired, true);
      assert.equal(lane.requests[0]!.landed, false);
      assert.equal(lane.requests[1]!.landed, true);
      assert.equal(lane.maxInFlight(), 1);
    });
  }
});
