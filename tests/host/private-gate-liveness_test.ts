import assert from "node:assert/strict";
import { asCommandId } from "../../src/contracts/brands.ts";
import {
  type PrivateGateExecutionBindingV1,
  privateGateRequestForGeneration,
  type PrivateGateRunV1,
  type PrivateGateStateV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { REVIEW_BOUND_MS } from "../../src/repair/loop-bounds.ts";
import { ownerLandingTouch } from "../../src/repair/owner-landing.ts";
import {
  checkHistoricalGateSettlement,
  gateLivenessFixture,
  type RunPhase,
  type SavedState,
  TARGET,
} from "../fixtures/private-gate-liveness.ts";
import {
  assertGateDispatchCleanup,
  withHostedGateTransportFixture,
} from "../fixtures/private-gate-liveness-transport.ts";
import {
  check,
  ciFirstRig,
  modelCharges,
  SHA4,
  taskRecord,
} from "../repair/ci-first-rig.ts";
import { makeRig, seededSnapshot } from "../repair/loop-rig.ts";
import { SHA1, SHA3 } from "../state/helpers.ts";

type Row = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type Disposition = "passed" | "failed" | "unproven" | "abandoned";
type Gate = ReturnType<typeof gateLivenessFixture>;
type JournalSnapshot = Awaited<ReturnType<Gate["snapshot"]>>;
type Binding = "current" | "moved" | "former workflow";

function assertDisposition(row: Row, expected: Disposition) {
  const outcomes: Disposition[] = [];
  if (row.receipt) outcomes.push(row.receipt.outcome);
  if (row.unproven) outcomes.push("unproven");
  if ("abandoned" in row && row.abandoned !== undefined) {
    outcomes.push("abandoned");
  }
  assert.deepEqual(outcomes, [expected], row.request.ref);
}

async function liveRepair(name: string, nativeRed = false) {
  const result = await ciFirstRig(name, {
    reviewed: true,
    reviewRounds: 1,
    nextStep: "delivery",
    checks: {
      [SHA1]: [check("validate", SHA1, "success")],
      [SHA3]: [check("validate", SHA3, nativeRed ? "failure" : "success")],
    },
  });
  const { rig, record } = result;
  for (const [number, pull] of rig.github.candidatePullRequests) {
    rig.github.candidatePullRequests.set(number, {
      ...pull,
      author: rig.github.reviewerIdentity,
    });
  }
  Object.assign(rig.github, {
    publicationIdentity: rig.github.reviewerIdentity,
  });
  const digest = (await rig.snapshot()).reviews[0]?.taskAcceptance?.taskDigest;
  assert(digest && record.related.issueNumber !== null);
  assert(record.target.pr !== null && record.target.branch !== null);
  const subject: PrivateGateSubjectV1 = {
    workId: record.id,
    issueNumber: record.related.issueNumber,
    pullNumber: record.target.pr,
    base: SHA1,
    baseRef: "development",
    head: SHA3,
    headRef: record.target.branch,
    taskDigest: digest,
  };
  return { ...result, subject };
}

async function withLive(
  name: string,
  nativeRed: boolean,
  run: (fixture: Awaited<ReturnType<typeof liveRepair>>) => Promise<void>,
) {
  const live = await liveRepair(name, nativeRed);
  try {
    await run(live);
  } finally {
    await live.rig.ctx.cleanup();
  }
}

const modes: Array<{
  state: SavedState;
  phase?: RunPhase;
  finished?: RunPhase;
  outcome: Disposition;
}> = [
  { state: "unsent", outcome: "abandoned" },
  { state: "one issued", outcome: "unproven" },
  { state: "two issued", outcome: "unproven" },
  {
    state: "acknowledged",
    phase: "queued",
    finished: "success",
    outcome: "passed",
  },
  {
    state: "acknowledged",
    phase: "in_progress",
    finished: "failure",
    outcome: "failed",
  },
  { state: "acknowledged", phase: "success", outcome: "passed" },
  { state: "acknowledged", phase: "failure", outcome: "failed" },
  { state: "acknowledged", phase: "cancelled", outcome: "unproven" },
  {
    state: "listed",
    phase: "in_progress",
    finished: "success",
    outcome: "passed",
  },
  { state: "listed", phase: "cancelled", outcome: "unproven" },
  { state: "earlier unproven", outcome: "abandoned" },
];

type Mode = typeof modes[number];
type RequestKind = "candidate" | "base";

function modeName(mode: Mode): string {
  return mode.phase === undefined ? mode.state : `${mode.state} ${mode.phase}`;
}

async function pendingKeys(gate: Gate) {
  const pending = await gate.store.listPending(TARGET.id);
  assert(pending.ok);
  return pending.value.keys;
}

async function finishRestricted(
  gate: Gate,
  advanceInterval: () => void,
  routed: () => boolean = () => true,
) {
  for (const _pass of [1, 2]) {
    if ((await pendingKeys(gate)).length === 0 && routed()) return;
    advanceInterval();
    await gate.entry();
  }
  assert.deepEqual(await pendingKeys(gate), []);
}

async function assertFreeLane(gate: Gate, baseRef: string) {
  assert.deepEqual(
    await gate.store.readCandidate(TARGET.id, baseRef),
    portOk({ value: null, revision: null }),
  );
}

async function assertWatching(
  gate: Gate,
  request: Row["request"],
  run: PrivateGateRunV1,
  phase: RunPhase,
  snapshot?: JournalSnapshot,
) {
  const { value } = await (snapshot?.read ?? gate.read)(request);
  assert(value);
  assert.equal(value.receipt, null);
  assert.equal(value.unproven, undefined);
  assert.equal(value.abandoned, undefined);
  assert.deepEqual(value.canonical, {
    id: run.id,
    attempt: run.attempt,
    runNumber: run.runNumber,
  });
  assert(
    gate.runObservations.some((reported) =>
      reported.id === run.id && reported.attempt === run.attempt &&
      reported.phase === phase
    ),
    `GitHub did not report ${phase} for ${request.ref}`,
  );
  const baseRef = request.binding.baseRef;
  const expected = request.binding.kind === "base" ? null : request.key;
  if (snapshot) {
    assert.equal(await snapshot.ownerKey(baseRef), expected);
  } else {
    const owner = await gate.store.readCandidate(TARGET.id, baseRef);
    assert(owner.ok);
    assert.equal(owner.value.value?.request.key ?? null, expected);
  }
}

async function assertHistory(
  gate: Gate,
  { request, earlier }: { request: Row["request"]; earlier?: Row["request"] },
  mode: Mode,
  snapshot?: JournalSnapshot,
) {
  const read = snapshot?.read ?? gate.read;
  const { value } = await read(request);
  assert(value);
  assertDisposition(value, mode.outcome);
  const sends = mode.state === "unsent" || mode.state === "earlier unproven"
    ? 0
    : mode.state === "two issued"
    ? 2
    : 1;
  assert.equal(value.sends.length, sends, request.ref);
  if (mode.state === "one issued" || mode.state === "two issued") {
    assert.equal(value.unproven?.reason, "dispatch_unobservable");
  }
  if (mode.phase === "cancelled") {
    assert.equal(value.unproven?.reason, "run_cancelled");
  }
  if (earlier) {
    assert.notEqual(earlier.ref, request.ref);
    const { value: prior } = await read(earlier);
    assert(prior);
    assertDisposition(prior, "unproven");
    assert.equal(prior.sends.length, 2);
  }
}

const storedSubject: PrivateGateSubjectV1 = {
  workId: "issue-fixture",
  pullNumber: 17,
  issueNumber: 17,
  taskDigest: "ab".repeat(32),
  base: SHA1,
  baseRef: "development",
  head: SHA3,
  headRef: "candidate",
};

async function assertCursorWriteExpiry() {
  await withLive(
    "gate-next-settlement-key",
    false,
    async ({ rig, subject }) => {
      const gate = gateLivenessFixture(rig, {
        admission: "drain",
        live: subject,
      });
      const candidate = await gate.seed(subject, "candidate", "acknowledged");
      const base = await gate.seed(subject, "base", "acknowledged");
      const keys = [candidate.request.key, base.request.key].sort();
      const [first] = keys;
      const read = gate.store.read.bind(gate.store);
      const mark = gate.store.markSettlementVisit.bind(gate.store);
      const reads: string[] = [];
      let expire = true;
      gate.store.read = (key) => {
        reads.push(key);
        return read(key);
      };
      gate.store.markSettlementVisit = async (target, key) => {
        const result = await mark(target, key);
        if (expire) {
          assert.deepEqual(result, portOk("applied"));
          expire = false;
          rig.clock.advance(REVIEW_BOUND_MS);
        }
        return result;
      };
      const settle = () =>
        gate.controller().settleTarget({
          deadline: rig.clock.now() + REVIEW_BOUND_MS,
          recoverySubject: () => assert.fail("drain must not recover"),
        });
      assert.deepEqual(await settle(), portOk(keys));
      assert.deepEqual(reads, []);
      const pending = await gate.store.listPending(TARGET.id);
      assert(pending.ok);
      assert.equal(pending.value.cursor, first);
      assert.deepEqual(pending.value.keys.toSorted(), keys);

      assert.deepEqual(await settle(), portOk([]));
      assert.deepEqual(reads, keys, "restart first visits the interrupted key");
      assert.deepEqual(await pendingKeys(gate), []);
      await assertFreeLane(gate, subject.baseRef);
      assert.deepEqual(gate.posts, []);
    },
  );
}

async function assertRecoveryBesideUnreadablePeer(peerFirst: boolean) {
  await withLive(
    "gate-settle-through-recovery",
    false,
    async ({ rig, subject }) => {
      const gate = gateLivenessFixture(rig, { live: subject });
      const recovery = await gate.seed(subject, "candidate", "one issued");
      const peer = await gate.seed(storedSubject, "base", "acknowledged");
      assert(peer.run);
      peer.run.unreadable = "direct";
      const first = peerFirst ? peer.request.key : recovery.request.key;
      assert.deepEqual(
        await gate.store.markSettlementVisit(TARGET.id, first),
        portOk("applied"),
      );
      const result = await gate.controller().settleTarget({
        deadline: rig.clock.now() + REVIEW_BOUND_MS,
        recoverySubject: (row) =>
          Promise.resolve(
            row.request.key === recovery.request.key ? subject : null,
          ),
      });

      assert.deepEqual(gate.posts, [recovery.request.ref]);
      assert.deepEqual(result, portOk([peer.request.key]));
      const post = gate.effects.findIndex((event) => event.startsWith("POST "));
      const peerRead = gate.effects.findIndex((event) =>
        event.endsWith("/actions/runs/" + peer.run!.id)
      );
      assert(post >= 0 && peerRead >= 0);
      assert.equal(peerRead < post, peerFirst, gate.effects.join("\n"));
      const { value } = await gate.read(recovery.request);
      assert(value);
      assert.equal(value.sends.length, 2);
      assert(value.sends[1].runId);
    },
  );
}

Deno.test("private gate sweep completes eligible recovery beside an unreadable peer", async (t) => {
  await t.step(
    "eligible recovery precedes a later unreadable peer",
    () => assertRecoveryBesideUnreadablePeer(false),
  );
  await t.step(
    "an earlier unreadable peer does not prevent eligible recovery",
    () => assertRecoveryBesideUnreadablePeer(true),
  );
});

async function seedCohort(
  gate: Gate,
  subjectFor: (
    kind: RequestKind,
    mode: Mode,
    index: number,
  ) => PrivateGateSubjectV1,
) {
  // The cases share a target pass and a state remote, with distinct branches
  // for the candidate lanes that can own an issued request concurrently.
  const rows = [];
  for (const kind of ["candidate", "base"] as const) {
    for (const [index, mode] of modes.entries()) {
      const subject = subjectFor(kind, mode, index);
      rows.push({
        mode,
        subject,
        ...await gate.seed(subject, kind, mode.state, mode.phase),
      });
    }
  }
  return rows;
}

async function settleCohort(
  gate: Gate,
  rows: Awaited<ReturnType<typeof seedCohort>>,
  advanceInterval: () => void,
  routed?: () => boolean,
) {
  await gate.entry();
  const active = await gate.snapshot();
  for (const { mode, request, run } of rows) {
    if (mode.finished && run) {
      await assertWatching(gate, request, run, mode.phase!, active);
      run.phase = mode.finished;
      if (mode.state === "listed") run.hideFromListing = true;
    }
  }
  await finishRestricted(gate, advanceInterval, routed);
  assert.deepEqual(gate.posts, []);
  const terminal = await gate.snapshot();
  for (const row of rows) {
    await assertHistory(gate, row, row.mode, terminal);
    assert.equal(
      await terminal.ownerKey(row.subject.baseRef),
      null,
      row.request.ref,
    );
  }
}

async function drainStoredRows(binding: Binding) {
  const rig = await makeRig("gate-journal-drain", { summaries: false });
  try {
    assert((await rig.store.writeRepair(seededSnapshot([]), null)).ok);
    const gate = gateLivenessFixture(rig, {
      admission: "drain",
      changedWorkflow: binding === "former workflow",
      ...(binding === "moved"
        ? { live: { ...storedSubject, base: SHA4 } }
        : {}),
    });
    const rows = await seedCohort(gate, (kind, _mode, index) => ({
      ...storedSubject,
      workId: storedSubject.workId + "-" + index,
      baseRef: "topic/" + kind + "-" + index,
    }));
    await settleCohort(gate, rows, () => rig.clock.advance(REVIEW_BOUND_MS));
  } finally {
    await rig.ctx.cleanup();
  }
}

async function nativeRedHistoricalRows(binding: Exclude<Binding, "current">) {
  await withLive(
    "gate-native-red-historical",
    true,
    async ({ rig, subject }) => {
      const gate = gateLivenessFixture(rig, {
        live: subject,
        changedWorkflow: binding === "former workflow",
      });
      const rows = await seedCohort(gate, (kind, mode, index) => ({
        ...subject,
        base: binding === "moved" ? SHA4 : subject.base,
        baseRef: mode.state === "one issued"
          ? subject.baseRef
          : "prior/" + kind + "-" + index,
      }));
      // On the real active base lane, the old one-send candidate could have
      // recovered under open admission if either the binding or pass permitted it.
      const incumbent = rows.find(({ request }) =>
        request.binding.kind !== "base" &&
        request.binding.baseRef === subject.baseRef
      );
      assert(incumbent);
      const owner = await gate.store.readCandidate(TARGET.id, subject.baseRef);
      assert(
        owner.ok && owner.value.value?.request.key === incumbent.request.key,
      );
      const before = modelCharges(await rig.snapshot()).length;
      await settleCohort(
        gate,
        rows,
        () => rig.clock.advance(REVIEW_BOUND_MS),
        () => rig.model.requests.length > 0,
      );
      await assertFreeLane(gate, subject.baseRef);
      assert(!rig.github.calls.includes("merge"));
      assert.equal(rig.model.requests.length, 1);
      assert.notEqual(
        rig.model.requests[0].reviewFindings?.[0]?.origin,
        "private_gate",
      );
      assert.equal(modelCharges(await rig.snapshot()).length, before + 1);
    },
  );
}

async function assertBothRedWithoutBaseReceipt() {
  await withLive(
    "gate-both-red-without-base",
    true,
    async ({ rig, subject }) => {
      const gate = gateLivenessFixture(rig, { live: subject });
      const { request } = await gate.seed(
        subject,
        "candidate",
        "acknowledged",
        "failure",
      );
      const base = await gate.prepare(subject, "base");
      const before = modelCharges(await rig.snapshot()).length;
      await gate.entry();

      const { value } = await gate.read(request);
      assert(value);
      assertDisposition(value, "failed");
      await assertFreeLane(gate, subject.baseRef);
      assert.deepEqual(gate.posts, []);
      assert.deepEqual(
        await gate.store.read(base.request.key),
        portOk({ value: null, revision: null }),
      );
      assert.equal(
        rig.model.requests.length,
        1,
        "native correction in one pass",
      );
      assert.notEqual(
        rig.model.requests[0].reviewFindings?.[0]?.origin,
        "private_gate",
      );
      assert.equal(modelCharges(await rig.snapshot()).length, before + 1);
      assert(!rig.github.calls.includes("merge"));
    },
  );
}

const mixedNativeCases = [
  { kind: "candidate", recovery: false },
  { kind: "candidate", recovery: true },
  { kind: "base", recovery: false },
  { kind: "base", recovery: true },
] as const;

async function assertMixedNativeFailure(
  { kind, recovery }: typeof mixedNativeCases[number],
) {
  await withLive("gate-pending-companion", true, async ({ rig, subject }) => {
    const readChecks = rig.github.readChecks.bind(rig.github);
    const pending = recovery ? "in_progress" : "queued";
    rig.github.readChecks = (head) =>
      head === subject.head
        ? Promise.resolve(portOk({
          head,
          checks: [{
            ...check("validate", head, "failure"),
            app: "github-actions",
            actionsJob: { kind: "executed" as const, runId: 10, attempt: 1 },
          }, {
            ...check("peer checks", head, null, pending),
            app: "peer-checks",
          }],
        }))
        : readChecks(head);
    const gate = gateLivenessFixture(rig, { live: subject });
    if (kind === "base") {
      await gate.seed(subject, "candidate", "acknowledged", "failure");
    }
    const { request } = recovery
      ? await gate.seed(subject, kind, "one issued")
      : await gate.prepare(subject, kind);
    await gate.entry();

    assert.deepEqual(gate.posts, []);
    const observed = await gate.store.read(request.key);
    assert(observed.ok);
    if (recovery) {
      assert(observed.value.value);
      assertDisposition(observed.value.value, "unproven");
      assert.equal(observed.value.value.sends.length, 1);
    } else {
      assert.equal(observed.value.value, null);
    }
    await assertFreeLane(gate, subject.baseRef);
    const work = taskRecord(await rig.snapshot());
    assert.equal(work.nextStep, "delivery");
    assert.equal(work.wait?.reason, "ci_pending");
    assert.deepEqual(rig.model.requests, []);
    assert(!rig.github.calls.includes("merge"));
  });
}

async function nativeRedStored(
  mode: Mode,
  kind: RequestKind = "candidate",
) {
  await withLive("gate-native-red-state", true, async ({ rig, subject }) => {
    const gate = gateLivenessFixture(rig, { live: subject });
    if (kind === "base") {
      await gate.seed(subject, "candidate", "acknowledged", "failure");
    }
    const seeded = await gate.seed(subject, kind, mode.state, mode.phase);
    const beforeCharges = modelCharges(await rig.snapshot()).length;
    await gate.entry();
    const correction = rig.model.requests[0];
    assert.equal(rig.model.requests.length, 1, "native correction in one pass");
    assert(correction);
    assert.notEqual(correction.reviewFindings?.[0]?.origin, "private_gate");
    assert.equal(modelCharges(await rig.snapshot()).length, beforeCharges + 1);
    const { request, run } = seeded;
    if (mode.finished && run) {
      await assertWatching(gate, request, run, mode.phase!);
      run.phase = mode.finished;
      if (mode.state === "listed") run.hideFromListing = true;
    }
    await finishRestricted(gate, () => rig.clock.advance(REVIEW_BOUND_MS));
    await assertHistory(gate, seeded, mode);
    await assertFreeLane(gate, subject.baseRef);
    assert.deepEqual(gate.posts, []);
    assert(!rig.github.calls.includes("merge"));

    assert.equal(rig.model.requests.length, 1);
    assert.equal(modelCharges(await rig.snapshot()).length, beforeCharges + 1);
  });
}

async function openStored(mode: Mode, kind: RequestKind) {
  await withLive("gate-open-state", false, async ({ rig, subject }) => {
    const gate = gateLivenessFixture(rig, { live: subject });
    const attribution = kind === "base"
      ? await gate.seed(
        subject,
        "candidate",
        "acknowledged",
        "failure",
      )
      : null;
    if (attribution) {
      // A base run can be sent only after the candidate failure is saved.
      assert.deepEqual(
        await gate.controller().settleTarget({
          deadline: rig.clock.now() + REVIEW_BOUND_MS,
          recoverySubject: () =>
            assert.fail("no recovery before the base send"),
        }),
        portOk([]),
      );
      const { value } = await gate.read(attribution.request);
      assert(value);
      assertDisposition(value, "failed");
    }
    const seeded = await gate.seed(subject, kind, mode.state, mode.phase);
    const { request, run } = seeded;
    await gate.entry();
    if (attribution) {
      const { value } = await gate.read(attribution.request);
      assert(value);
      assertDisposition(value, "failed");
    }
    if (mode.finished && run) {
      await assertWatching(gate, request, run, mode.phase!);
      assert.deepEqual(gate.posts, []);
      if (mode.state === "listed") run.hideFromListing = true;
      run.phase = mode.finished;
      rig.clock.advance(REVIEW_BOUND_MS);
      await gate.entry();
    }
    if (mode.state === "one issued") {
      const { value } = await gate.read(request);
      const second = value?.sends[1]?.runId;
      assert(second != null);
      assert.deepEqual(gate.posts, [request.ref]);
      rig.clock.advance(REVIEW_BOUND_MS);
      await gate.entry();
      const waiting = (await gate.read(request)).value?.canonical;
      assert(waiting && waiting.id === second);
      await assertWatching(gate, request, waiting, "queued");
      assert.deepEqual(gate.posts, [request.ref]);
      return;
    }
    await assertHistory(gate, seeded, mode);
    assert(
      !gate.posts.includes(request.ref),
      "a terminal ref dispatched again",
    );
    if (kind === "candidate" && mode.outcome === "abandoned") {
      const next = await privateGateRequestForGeneration(
        request,
        (request.generation ?? 0) + 1,
      );
      rig.clock.advance(REVIEW_BOUND_MS);
      await gate.entry();
      assert.deepEqual(gate.posts, [next.ref]);
      assert.notEqual(next.ref, request.ref);
      await assertHistory(gate, seeded, mode);
    }
  });
}

Deno.test("private gate passes release or visibly observe every saved request", async (t) => {
  await t.step(
    "a contradicted listing yields to authenticated reads and drains",
    () => checkHistoricalGateSettlement("contradicted listing"),
  );
  await t.step(
    "target and gate candidate red without a base receipt route ordinary correction in one pass",
    assertBothRedWithoutBaseReceipt,
  );
  await t.step(
    "executed target failure with a pending companion blocks private gate sends",
    async (group) => {
      for (const mode of mixedNativeCases) {
        await group.step(
          mode.kind + (mode.recovery ? " recovery" : " first send"),
          () => assertMixedNativeFailure(mode),
        );
      }
    },
  );
  await t.step(
    "an applied but ambiguous intent is revoked without a gate POST",
    () =>
      withHostedGateTransportFixture(async (run) =>
        assertGateDispatchCleanup(
          await run("ambiguous-intent"),
          "ambiguous-intent",
        )
      ),
  );
  await t.step(
    "cursor write expiry resumes its unread key first",
    assertCursorWriteExpiry,
  );
  await t.step(
    "drain releases a candidate whose issued run is absent",
    () =>
      withLive("gate-drain-no-run", false, async ({ rig, subject }) => {
        const gate = gateLivenessFixture(rig, {
          admission: "drain",
          live: subject,
        });
        const { request } = await gate.seed(subject, "candidate", "one issued");
        await gate.entry();
        rig.clock.advance(REVIEW_BOUND_MS);
        await gate.entry();
        const { value } = await gate.read(request);
        assert(value);
        assertDisposition(value, "unproven");
        assert.equal(value.unproven?.reason, "dispatch_unobservable");
        assert.equal(value.sends.length, 1);
        assert.deepEqual(gate.posts, []);
      }),
  );

  await t.step(
    "a moved base settles its completed paid run before delivery",
    () =>
      withLive("gate-moved-base", false, async ({ rig, subject, moveBase }) => {
        const gate = gateLivenessFixture(rig, {
          live: { ...subject, base: SHA4 },
        });
        const { request, run } = await gate.seed(
          subject,
          "candidate",
          "acknowledged",
        );
        moveBase(SHA4);
        await gate.entry();
        const { value } = await gate.read(request);
        assert(value);
        assertDisposition(value, "passed");
        assert.equal(value.receipt?.run.id, run?.id);
        assert(!rig.github.calls.includes("merge"));
      }),
  );

  await t.step(
    "an inactive former workflow does not strand an acknowledged run",
    () =>
      withLive("gate-inactive-workflow", false, async ({ rig, subject }) => {
        const gate = gateLivenessFixture(rig, {
          changedWorkflow: true,
          live: subject,
        });
        const { request, run } = await gate.seed(
          subject,
          "candidate",
          "acknowledged",
        );
        await gate.entry();
        const { value } = await gate.read(request);
        assert(value);
        assertDisposition(value, "passed");
        assert(
          gate.effects.some((effect) =>
            effect.endsWith("/actions/runs/" + run?.id)
          ),
        );
        const jobs = gate.effects.findIndex((effect) =>
          effect.endsWith("/jobs")
        );
        const stage = gate.effects.findIndex((effect) =>
          effect.startsWith("stage ")
        );
        assert(jobs >= 0 && (stage < 0 || jobs < stage));
        assert(!rig.github.calls.includes("merge"));
      }),
  );

  await withHostedGateTransportFixture(async (run) => {
    await t.step(
      "a local cooldown refusal records no issued send",
      async () => {
        const observed = await run("cooldown");
        assert.deepEqual(observed.postRefs, []);
        assert.equal(observed.state.sends.length, 0);
        assertDisposition(observed.state, "abandoned");
      },
    );
    await t.step(
      "a PR changed at dispatch releases its lane in the same pass",
      async () => {
        const observed = await run("pull");
        assert.deepEqual(observed.postRefs, []);
        assert.equal(observed.state.sends.length, 0);
        assert.equal(observed.ownerKey, null);
        assertDisposition(observed.state, "abandoned");
      },
    );
  });

  await t.step(
    "a confirmed unsent request yields to ordinary native CI correction",
    () =>
      withLive(
        "gate-confirmed-unsent-native-red",
        true,
        async ({ rig, subject }) => {
          const gate = gateLivenessFixture(rig, { live: subject });
          gate.refuseDefaultTip();
          const { request } = await gate.prepare(subject);
          const before = modelCharges(await rig.snapshot()).length;
          const refused = await gate.controller().evaluate(subject, "advance");
          assert.equal(refused.kind, "waiting");
          assert.equal((await gate.read(request)).value?.sends.length, 0);
          await gate.entry();
          rig.clock.advance(REVIEW_BOUND_MS);
          await gate.entry();
          assert.deepEqual(gate.posts, []);
          const requestToCorrect = rig.model.requests[0];
          assert(
            requestToCorrect,
            "native red must reach its ordinary correction",
          );
          assert.notEqual(
            requestToCorrect.reviewFindings?.[0]?.origin,
            "private_gate",
          );
          assert.equal(modelCharges(await rig.snapshot()).length, before + 1);
        },
      ),
  );

  await t.step(
    "a former workflow with no send yields its lane",
    () =>
      withLive("gate-unsent-workflow", false, async ({ rig, subject }) => {
        const gate = gateLivenessFixture(rig, {
          changedWorkflow: true,
          live: subject,
        });
        const { request } = await gate.seed(subject, "candidate", "unsent");
        await gate.entry();
        const { value } = await gate.read(request);
        assert(value);
        assertDisposition(value, "abandoned");
        const owner = await gate.store.readCandidate(
          TARGET.id,
          subject.baseRef,
        );
        assert(owner.ok && owner.value.value?.request.key !== request.key);
      }),
  );

  await t.step("a change to the train verifier requires owner landing", () => {
    const verifier = "ops/hosted-autonomy-private-gate-train.ts";
    assert.deepEqual(
      ownerLandingTouch(
        {
          commands: {
            test: asCommandId("test"),
            replay: asCommandId("replay"),
          },
          protectedPaths: [],
        },
        [verifier],
        { owner: "ubiquity-sentinel", name: "sentinel" },
      ),
      { kind: "owner", paths: [verifier] },
    );
  });

  for (const binding of ["current", "moved", "former workflow"] as const) {
    await t.step(
      "drain without a current repair: " + binding,
      () => drainStoredRows(binding),
    );
  }

  for (const state of ["unsent", "one issued", "two issued"] as const) {
    await t.step(
      "native red settles an existing request with " + state,
      () => nativeRedStored(modes.find((mode) => mode.state === state)!),
    );
  }
  for (const mode of modes.slice(3)) {
    await t.step(
      "native red settles a current candidate with " + modeName(mode),
      () => nativeRedStored(mode),
    );
  }
  for (const binding of ["moved", "former workflow"] as const) {
    await t.step(
      "native red settles every candidate and base row with " + binding +
        " binding",
      () => nativeRedHistoricalRows(binding),
    );
  }
  for (const mode of modes) {
    await t.step(
      "native red settles base attribution with " + modeName(mode),
      () => nativeRedStored(mode, "base"),
    );
  }

  await t.step(
    "open admission recovers exactly one unobserved send and then observes its queued run",
    () =>
      withLive("gate-open-queued", false, async ({ rig, subject }) => {
        const gate = gateLivenessFixture(rig, { live: subject });
        const { request } = await gate.seed(subject, "candidate", "one issued");
        await gate.entry();
        const row = (await gate.read(request)).value;
        assert(row && row.sends[1]?.runId != null);
        assert.deepEqual(gate.posts, [request.ref]);
        assert.equal(row.receipt, null);
        const owner = await gate.store.readCandidate(
          TARGET.id,
          subject.baseRef,
        );
        assert(owner.ok && owner.value.value?.request.key === request.key);
        rig.clock.advance(REVIEW_BOUND_MS);
        await gate.entry();
        assert.deepEqual(gate.posts, [request.ref]);
        assert(
          gate.effects.some((effect) =>
            effect.endsWith("/actions/runs/" + row.sends[1].runId)
          ),
        );
      }),
  );
  for (const kind of ["candidate", "base"] as const) {
    for (const mode of modes) {
      if (kind === "candidate" && mode.state === "one issued") continue;
      await t.step(
        `open admission advances a ${kind} with ${modeName(mode)}`,
        () => openStored(mode, kind),
      );
    }
  }
});
