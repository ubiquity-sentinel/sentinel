import assert from "node:assert/strict";
import { asGitSha, type GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  PRIVATE_GATE_CANDIDATE_ABSENT,
  type PrivateGateCommentStateV1,
  type PrivateGateEnrollmentV1,
  type PrivateGateExecutionBindingV1,
  type PrivateGateGitV1,
  privateGateKey,
  type PrivateGateReceiptV1,
  privateGateRef,
  type PrivateGateRemoteV1,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
  type PrivateGateStateV1,
  type PrivateGateStoreV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import { REPEAT_FAILURE_PARK_THRESHOLD } from "../../src/repair/attempt-policy.ts";
import { REVIEW_BOUND_MS } from "../../src/repair/loop-bounds.ts";

const BASE = asGitSha("a".repeat(40));
const HEAD = asGitSha("b".repeat(40));
const TREE = asGitSha("c".repeat(40));
const COMMIT = asGitSha("d".repeat(40));
const STARTED_AT = 100;
const SUBJECT: PrivateGateSubjectV1 = {
  workId: "issue-7",
  issueNumber: 7,
  pullNumber: 11,
  taskDigest: "e".repeat(64),
  base: BASE,
  head: HEAD,
  baseRef: "main",
  headRef: "sentinel/candidate",
};

const ENROLLMENT: PrivateGateEnrollmentV1 = {
  target: { fullName: "example/source", id: 1 },
  gate: { fullName: "example/private-gate", id: 2 },
  workflowPath: ".github/workflows/ci.yml",
  workflowBlob: BASE,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  ciPaths: [],
  expectedJobs: ["validate"],
};

const RUN_1: PrivateGateRunV1 = { id: 15, runNumber: 5, attempt: 1 };
const RUN_2: PrivateGateRunV1 = { id: 12, runNumber: 6, attempt: 1 };

class Fixture {
  now = STARTED_AT;
  readonly evidence = new Map<string, {
    revision: GitSha;
    value: PrivateGateStateV1<PrivateGateExecutionBindingV1>;
  }>();
  readonly commentJournal = new Map<string, {
    revision: GitSha;
    value: PrivateGateCommentStateV1;
  }>();
  writes = 0;
  staged = new Set<string>();
  stageCalls = 0;
  stageInterrupted = false;
  changedCi = false;
  enrollmentCalls = 0;
  sends: string[] = [];
  nextRun: PrivateGateRunV1 | null = RUN_1;
  dispatchInterrupted = false;
  beforeDispatchWrite: (() => void) | null = null;
  beforeListingResult: (() => Promise<void>) | null = null;
  beforeVerify: ((run: PrivateGateRunV1) => void) | null = null;
  runs = new Map<string, PrivateGateRunV1[]>();
  runsById = new Map<number, PrivateGateRunV1>();
  readRunIds: number[] = [];
  unreadableRunIds = new Set<number>();
  verified: PrivateGateRunV1[] = [];
  verdicts = new Map<number, "passed" | "failed">();
  unproven = new Map<
    number,
    "run_cancelled" | "never_started" | "job_unproven"
  >();
  incompleteList = false;
  badReceipt = false;
  comments = new Map<GitSha, {
    id: number;
    receipt: PrivateGateReceiptV1;
  }>();
  commentCreates = 0;
  commentInterrupted = false;
  beforeCommentWrite: (() => Promise<void>) | null = null;
  liveBase: GitSha | null = null;
  validated = 0;
  driftOnValidation: { at: number; reason: string } | null = null;
  failAdmission: "conflict" | "ambiguous" | null = null;
  failAcknowledgement = false;
  observeAtAcknowledgement = false;

  readonly store: PrivateGateStoreV1 = {
    readCandidate: () =>
      Promise.resolve(portOk({ value: null, revision: null })),
    listForTree: (targetId, workflowBlob, tree) =>
      Promise.resolve(
        portOk(
          [...this.evidence.values()].map(({ value }) => value).filter((
            { request: { binding } },
          ) =>
            binding.target.id === targetId &&
            binding.workflowBlob === workflowBlob && binding.tree === tree
          ),
        ),
      ),
    readComment: ({ target, pullNumber, head }) =>
      Promise.resolve(portOk(structuredClone(
        this.commentJournal.get(`${target.id}/${pullNumber}/${head}`) ??
          { revision: null, value: null },
      ))),
    writeComment: ({ target, pullNumber, head }, expected, next) => {
      const key = `${target.id}/${pullNumber}/${head}`;
      const prior = this.commentJournal.get(key);
      if ((prior?.revision ?? null) !== expected) {
        return Promise.resolve(portOk("conflict"));
      }
      this.commentJournal.set(key, {
        revision: asGitSha((++this.writes).toString(16).padStart(40, "0")),
        value: structuredClone(next),
      });
      return Promise.resolve(portOk("applied"));
    },
    read: (key) =>
      Promise.resolve(portOk(
        structuredClone(
          this.evidence.get(key) ?? { revision: null, value: null },
        ),
      )),
    write: (expected, next) => {
      const key = next.request.key;
      const current = this.evidence.get(key);
      if ((current?.revision ?? null) !== expected) {
        return Promise.resolve(portOk("conflict"));
      }
      const before = current?.value;
      const adding = before !== undefined &&
        next.sends.length > before.sends.length;
      if (adding && this.failAdmission !== null) {
        return Promise.resolve(portOk(this.failAdmission));
      }
      if (
        this.failAcknowledgement && before?.sends.at(-1)?.runId === null &&
        next.sends.at(-1)?.runId !== null
      ) {
        return Promise.resolve(
          portError("unavailable", "fixture lost ACK write"),
        );
      }
      if (
        this.observeAtAcknowledgement && before?.sends.at(-1)?.runId === null &&
        next.sends.at(-1)?.runId !== null
      ) {
        this.observeAtAcknowledgement = false;
        this.evidence.set(key, {
          revision: asGitSha((++this.writes).toString(16).padStart(40, "0")),
          value: { ...before, canonical: this.nextRun },
        });
        return Promise.resolve(portOk("conflict"));
      }
      this.evidence.set(key, {
        revision: asGitSha((++this.writes).toString(16).padStart(40, "0")),
        value: structuredClone(next),
      });
      return Promise.resolve(portOk("applied"));
    },
  };

  readonly git: PrivateGateGitV1 = {
    prepare: async (enrollment, subject, workflowId, kind = "candidate") => {
      if (this.changedCi) {
        return {
          ok: false,
          error: {
            kind: "invalid",
            detail: "gate_changed_ci",
            changedPaths: [".github/workflows/ci.yml"],
          },
        };
      }
      const workflow = {
        target: enrollment.target,
        gate: enrollment.gate,
        workflowId,
        workflowPath: enrollment.workflowPath,
        workflowBlob: enrollment.workflowBlob,
        expectedJobs: ["validate"],
        event: enrollment.event,
        tree: TREE,
      };
      const binding: PrivateGateExecutionBindingV1 = kind === "base"
        ? { kind, base: subject.base, baseRef: subject.baseRef, ...workflow }
        : { ...subject, ...workflow };
      const key = await privateGateKey(binding);
      return portOk({
        request: {
          version: 1,
          binding,
          key,
          ref: privateGateRef(key),
          commit: COMMIT,
        },
        defaultTip: { branch: "gate-default", commit: COMMIT },
        ...(kind === "base" ? { subject } : {}),
      });
    },
    stage: async (enrollment, { request }, beforeWrite) => {
      const valid = await beforeWrite();
      if (!valid.ok) return valid;
      assert.deepEqual(enrollment.target, ENROLLMENT.target);
      assert.deepEqual(enrollment.gate, ENROLLMENT.gate);
      assert.deepEqual(this.state(request.key).request, request);
      this.stageCalls++;
      this.staged.add(request.ref);
      if (this.stageInterrupted) throw new Error("fixture stage interruption");
      return portOk(undefined);
    },
  };

  readonly remote: PrivateGateRemoteV1 = {
    recoverComment: (request, claim) => {
      const existing = this.comments.get(request.binding.head);
      return Promise.resolve(portOk(
        existing?.receipt.request.key === request.key &&
          existing.receipt.run.id === claim.run.id &&
          existing.receipt.run.attempt === claim.run.attempt
          ? existing.id
          : null,
      ));
    },
    commentDeleted: () => Promise.resolve(portOk(false)),
    checkEnrollment: () => {
      this.enrollmentCalls++;
      return Promise.resolve(portOk({ workflowId: 5 }));
    },
    stageState: (request) =>
      Promise.resolve(
        portOk(this.staged.has(request.ref) ? "exact" : "absent"),
      ),
    readRun: (request, id) => {
      this.readRunIds.push(id);
      const run = this.runs.get(request.ref)?.find((run) => run.id === id) ??
        this.runsById.get(id);
      return Promise.resolve(
        run === undefined || this.unreadableRunIds.has(id)
          ? portError("unavailable", "fixture acknowledged run unavailable")
          : portOk(run),
      );
    },
    listRuns: async (request) => {
      await this.beforeListingResult?.();
      return this.incompleteList
        ? portError("unavailable", "fixture run listing incomplete")
        : portOk(structuredClone(this.runs.get(request.ref) ?? []));
    },
    dispatch: async (request, beforeWrite) => {
      this.beforeDispatchWrite?.();
      const ready = await beforeWrite();
      if (!ready.ok) return { ...ready, notSent: true };
      assert(this.staged.has(request.ref));
      assert.equal(this.state(request.key).sends.at(-1)?.at, this.now);
      this.sends.push(request.ref);
      const run = this.nextRun;
      if (run !== null) {
        this.runs.set(request.ref, [...this.runs.get(request.ref) ?? [], run]);
        this.runsById.set(run.id, run);
      }
      return Promise.resolve(
        this.dispatchInterrupted || run === null
          ? portError("unavailable", "fixture lost dispatch response")
          : portOk(run.id),
      );
    },
    verify: (request, run) => {
      this.beforeVerify?.(run);
      this.verified.push(run);
      const unproven = this.unproven.get(run.id);
      if (unproven !== undefined) {
        return Promise.resolve({ kind: "unproven", reason: unproven });
      }
      const outcome = this.verdicts.get(run.id);
      if (outcome === undefined) {
        return Promise.resolve({
          kind: "waiting",
          reason: "fixture run is pending",
        });
      }
      const receipt = {
        version: 1 as const,
        request: this.badReceipt ? { ...request, commit: HEAD } : request,
        run,
        outcome,
        jobs: [{
          id: run.attempt,
          name: "validate",
          runnerId: 3,
          conclusion: outcome === "passed" ? "success" : "failure",
        }],
        url: privateGateRunUrl(request, run),
        ...(outcome === "failed"
          ? { feedback: "bounded fixture log tail" }
          : {}),
      };
      return Promise.resolve({ kind: outcome, receipt });
    },
    publishComment: async (request, receipt, knownId, beforeWrite) => {
      assert.deepEqual(this.state(request.key).receipt, receipt);
      assert.equal(receipt.feedback, undefined);
      const existing = this.comments.get(request.binding.head);
      if (knownId !== null) assert.equal(existing?.id, knownId);
      if (
        existing?.receipt.request.key === request.key &&
        existing?.receipt.run.attempt === receipt.run.attempt
      ) return portOk(existing.id);
      const before = this.beforeCommentWrite;
      this.beforeCommentWrite = null;
      if (before !== null) await before();
      const ready = await beforeWrite();
      if (!ready.ok) return ready;
      const id = existing?.id ?? ++this.commentCreates;
      this.comments.set(request.binding.head, { id, receipt });
      if (this.commentInterrupted) {
        throw new Error("fixture lost comment response");
      }
      return Promise.resolve(portOk(id));
    },
  };

  pass(
    id: string,
    startedAt: number = this.now,
    enrollment = ENROLLMENT,
  ) {
    return createPrivateGateController({
      enrollment,
      store: this.store,
      git: this.git,
      remote: this.remote,
      clock: { now: () => this.now },
      pass: { id, startedAt },
      validate: (subject) => {
        if (this.liveBase !== null && subject.base !== this.liveBase) {
          return Promise.resolve(portError("conflict", "moved base"));
        }
        const drift = this.driftOnValidation;
        return Promise.resolve(
          drift !== null && ++this.validated === drift.at
            ? portError("conflict", drift.reason)
            : portOk(undefined),
        );
      },
    });
  }

  state(key?: string): PrivateGateStateV1<PrivateGateExecutionBindingV1> {
    const value = key === undefined
      ? [...this.evidence.values()].at(-1)
      : this.evidence.get(key);
    assert(value);
    return value.value;
  }

  request(): PrivateGateRequestV1<PrivateGateExecutionBindingV1> {
    return this.state().request;
  }
}

Deno.test("private gate proves green with a restarted controller and read-only exact re-verification", async () => {
  const rig = new Fixture();
  assert.equal(
    (await rig.pass("read-only").evaluate(SUBJECT, "verify")).kind,
    "waiting",
  );
  assert.equal(rig.writes, 0);
  assert.deepEqual(await rig.pass("first").evaluate(SUBJECT, "advance"), {
    kind: "waiting",
    reason: "private gate run is pending",
  });
  assert.deepEqual(rig.state().sends, [{
    passId: "first",
    at: STARTED_AT,
    runId: RUN_1.id,
  }]);
  assert.equal(
    (await rig.pass("second").evaluate(SUBJECT, "advance")).kind,
    "waiting",
  );
  rig.verdicts.set(RUN_1.id, "passed");
  const result = await rig.pass("third").evaluate(SUBJECT, "advance");
  assert.equal(result.kind, "passed");
  assert.equal(rig.state().commentId, 1);
  assert.equal(rig.stageCalls, 1);
  assert.equal(rig.sends.length, 1);
  const writes = rig.writes;
  assert.deepEqual(
    await rig.pass("fourth").evaluate(SUBJECT, "verify"),
    result,
  );
  assert.equal(rig.writes, writes);
  rig.incompleteList = true;
  assert.equal(
    (await rig.pass("fifth").evaluate(SUBJECT, "verify")).kind,
    "waiting",
  );
  assert.equal(rig.writes, writes);
});

Deno.test("private gate abandons unsent generations without consuming its park bound", async () => {
  const rig = new Fixture();
  rig.stageInterrupted = true;
  for (let i = 0; i <= REPEAT_FAILURE_PARK_THRESHOLD; i++) {
    const passId = `interrupted-${i}`;
    const pass = rig.pass(passId);
    assert.equal((await pass.evaluate(SUBJECT, "advance")).kind, "waiting");
    assert.deepEqual(rig.state().sends, []);
    assert.deepEqual(Reflect.get(rig.state(), "abandoned"), { passId });
    await pass.evaluate(SUBJECT, "advance");
    assert.equal(rig.staged.size, i + 1);
  }
  rig.stageInterrupted = false;
  await rig.pass("restart").evaluate(SUBJECT, "advance");
  assert.equal(rig.staged.size, REPEAT_FAILURE_PARK_THRESHOLD + 2);
  assert.deepEqual(rig.sends, [rig.request().ref]);
});

Deno.test("private gate recovers an accepted run after a lost POST response or acknowledgement write", async (t) => {
  for (const boundary of ["dispatch response", "acknowledgement write"]) {
    await t.step(boundary, async () => {
      const rig = new Fixture();
      rig.dispatchInterrupted = boundary === "dispatch response";
      rig.failAcknowledgement = !rig.dispatchInterrupted;
      await rig.pass("interrupted").evaluate(SUBJECT, "advance");
      const ref = rig.request().ref;
      assert.equal(rig.state().sends[0].runId, null);
      rig.dispatchInterrupted = rig.failAcknowledgement = false;
      rig.now += REVIEW_BOUND_MS;
      rig.verdicts.set(RUN_1.id, "passed");
      assert.equal(
        (await rig.pass("restart").evaluate(SUBJECT, "advance")).kind,
        "passed",
      );
      assert.deepEqual(rig.sends, [ref]);
      assert.deepEqual(rig.state().canonical, RUN_1);
    });
  }
});

Deno.test("private gate recovers a possibly issued dispatch only from a later eligible pass start", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  const first = rig.pass("interrupted");
  await first.evaluate(SUBJECT, "advance");
  const ref = rig.request().ref;
  rig.now += REVIEW_BOUND_MS;
  rig.nextRun = RUN_1;
  await first.evaluate(SUBJECT, "advance");
  await rig.pass("interrupted").evaluate(SUBJECT, "advance");
  await rig.pass("too-early", rig.now - 1).evaluate(SUBJECT, "advance");
  assert.deepEqual(rig.sends, [ref]);
  await rig.pass("later").evaluate(SUBJECT, "advance");
  assert.deepEqual(rig.sends, [ref, ref]);
  assert.deepEqual(rig.state().sends, [
    { passId: "interrupted", at: STARTED_AT, runId: null },
    { passId: "later", at: STARTED_AT + REVIEW_BOUND_MS, runId: RUN_1.id },
  ]);
});

Deno.test("private gate acknowledged runs hold, win precedence, and prevent a second dispatch", async (t) => {
  for (const listed of [[], [RUN_2]]) {
    await t.step(
      listed.length === 0 ? "empty complete listing" : "later visible run",
      async () => {
        const rig = new Fixture();
        await rig.pass("sent").evaluate(SUBJECT, "advance");
        const ref = rig.request().ref;
        rig.runs.set(ref, listed);
        rig.unreadableRunIds.add(RUN_1.id);
        rig.verdicts.set(RUN_2.id, "passed");
        rig.now += REVIEW_BOUND_MS;
        const held = await rig.pass("acknowledged-unreadable").evaluate(
          SUBJECT,
          "advance",
        );
        assert.deepEqual(held, {
          kind: "waiting",
          reason: "fixture acknowledged run unavailable",
        });
        assert.deepEqual(rig.readRunIds, [RUN_1.id]);
        assert.deepEqual(rig.verified, []);
        assert.deepEqual(rig.sends, [ref]);

        rig.unreadableRunIds.clear();
        rig.verdicts.set(RUN_1.id, "failed");
        const resolved = await rig.pass("read-acknowledged").evaluate(
          SUBJECT,
          "advance",
        );
        assert.equal(resolved.kind, "failed");
        assert.deepEqual(rig.state().canonical, RUN_1);
        assert.deepEqual(rig.state().duplicates, listed.map(({ id }) => id));
        assert.deepEqual(rig.readRunIds, [RUN_1.id, RUN_1.id]);
        assert.deepEqual(rig.sends, [ref]);
      },
    );
  }
});

Deno.test("private gate adopts an unacknowledged run that becomes visible at the retry write", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  await rig.pass("interrupted").evaluate(SUBJECT, "advance");
  const ref = rig.request().ref;
  rig.now += REVIEW_BOUND_MS;
  rig.nextRun = RUN_2;
  rig.verdicts.set(RUN_1.id, "passed");
  rig.beforeDispatchWrite = () => rig.runs.set(ref, [RUN_1]);

  const observed = await rig.pass("retry").evaluate(SUBJECT, "advance");
  assert.equal(observed.kind, "passed");
  assert.deepEqual(rig.state().canonical, RUN_1);
  assert.deepEqual(rig.sends, [ref]);
  assert.equal(rig.state().sends.length, 1);
});

Deno.test("private gate refuses a retry when an earlier acknowledgement is saved during the final listing", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  await rig.pass("interrupted").evaluate(SUBJECT, "advance");
  const request = rig.request();
  rig.now += REVIEW_BOUND_MS;
  rig.nextRun = RUN_2;

  rig.beforeDispatchWrite = () => {
    rig.beforeListingResult = async () => {
      const saved = await rig.store.read(request.key);
      assert(saved.ok && saved.value.value);
      const { revision, value } = saved.value;
      const [original, ...otherSends] = value.sends;
      assert.equal(
        (await rig.store.write(revision, {
          ...value,
          sends: [{ ...original, runId: RUN_1.id }, ...otherSends],
        })).ok,
        true,
      );
    };
  };

  const held = await rig.pass("retry").evaluate(SUBJECT, "advance");
  assert.deepEqual(held, {
    kind: "waiting",
    reason: "private gate dispatch intent changed",
  });
  assert.deepEqual(rig.sends, [request.ref]);
  assert.equal(rig.state().sends[0].runId, RUN_1.id);
  assert.equal(rig.state().sends.length, 1);
});

Deno.test("private gate closes terminal unproven generations and parks at the existing repeat failure bound", async () => {
  const rig = new Fixture();
  const refs: string[] = [];
  for (
    let generation = 0;
    generation < REPEAT_FAILURE_PARK_THRESHOLD;
    generation++
  ) {
    const run = { id: 50 + generation, runNumber: 5 + generation, attempt: 1 };
    rig.nextRun = run;
    await rig.pass(`send-${generation}`).evaluate(SUBJECT, "advance");
    const saved = rig.state();
    refs.push(saved.request.ref);
    assert.equal(saved.request.generation ?? 0, generation);
    rig.unproven.set(run.id, "run_cancelled");

    const outcome = await rig.pass(`finish-${generation}`).evaluate(
      SUBJECT,
      "advance",
    );
    assert.deepEqual(rig.state(saved.request.key).unproven, {
      at: rig.now,
      reason: "run_cancelled",
    });
    assert(outcome.kind === "parked" || outcome.kind === "waiting");
    assert.equal(
      outcome.kind,
      generation + 1 === REPEAT_FAILURE_PARK_THRESHOLD ? "parked" : "waiting",
    );
    assert.match(outcome.reason, /run_cancelled/);
    await rig.pass(`too-soon-${generation}`).evaluate(SUBJECT, "advance");
    assert.deepEqual(rig.sends, refs);
    rig.now += REVIEW_BOUND_MS;
  }
  assert.equal(new Set(refs).size, REPEAT_FAILURE_PARK_THRESHOLD);
  const parked = await rig.pass("later").evaluate(SUBJECT, "advance");
  assert.equal(parked.kind, "parked");
  assert.deepEqual(rig.sends, refs);
});

Deno.test("private gate adopts one fully proved orphan run and holds orphan staging without exact evidence", async (t) => {
  for (
    const variant of [
      "verified",
      "terminal unproven",
      "never started",
      "ambiguous jobs",
      "no run",
      "duplicate runs",
      "contradictory proof",
    ]
  ) {
    await t.step(variant, async () => {
      const rig = new Fixture();
      await rig.pass("initial").evaluate(SUBJECT, "advance");
      const request = rig.request();
      rig.evidence.clear();
      rig.verdicts.set(RUN_1.id, "passed");
      const terminal = variant === "terminal unproven"
        ? "run_cancelled"
        : variant === "never started"
        ? "never_started"
        : undefined;
      if (terminal !== undefined) rig.unproven.set(RUN_1.id, terminal);
      if (variant === "ambiguous jobs") {
        rig.unproven.set(RUN_1.id, "job_unproven");
      }
      if (variant === "no run") rig.runs.delete(request.ref);
      if (variant === "duplicate runs") {
        rig.runs.set(request.ref, [RUN_1, RUN_2]);
      }
      if (variant === "contradictory proof") rig.badReceipt = true;

      const recovered = await rig.pass("recover-orphan").evaluate(
        SUBJECT,
        "advance",
      );
      if (variant === "verified") {
        assert.equal(recovered.kind, "passed");
        const adopted = rig.state(request.key);
        assert.equal(adopted.adopted, true);
        assert.deepEqual(adopted.canonical, RUN_1);
        assert.deepEqual(adopted.sends, []);
      } else if (terminal !== undefined) {
        assert(recovered.kind === "waiting");
        assert(recovered.reason.includes(terminal));
        const adopted = rig.state(request.key);
        assert.equal(adopted.adopted, true);
        assert.deepEqual(adopted.canonical, RUN_1);
        assert.deepEqual(adopted.unproven, {
          at: rig.now,
          reason: terminal,
        });
        await rig.pass("too-soon").evaluate(SUBJECT, "advance");
      } else {
        assert.equal(recovered.kind, "waiting");
        assert(!rig.evidence.has(request.key));
      }
      assert.deepEqual(rig.sends, [request.ref]);
      assert.equal(rig.stageCalls, 1);
      if (terminal !== undefined) {
        rig.now += REVIEW_BOUND_MS;
        rig.nextRun = RUN_2;
        await rig.pass("after-settlement").evaluate(SUBJECT, "advance");
        assert.equal(rig.sends.length, 2);
        assert.notEqual(rig.sends[1], request.ref);
      }
    });
  }
});

Deno.test("private gate holds if a complete listing omits its observed canonical run", async () => {
  const rig = new Fixture();
  rig.dispatchInterrupted = true;
  await rig.pass("sent").evaluate(SUBJECT, "advance");
  await rig.pass("observe").evaluate(SUBJECT, "advance");
  assert.deepEqual(rig.state().canonical, RUN_1);
  const ref = rig.request().ref;
  rig.now += REVIEW_BOUND_MS;
  for (const listed of [[], [RUN_2]]) {
    rig.runs.set(ref, listed);
    assert.deepEqual(await rig.pass("missing").evaluate(SUBJECT, "advance"), {
      kind: "waiting",
      reason: "private gate run listing contradicts saved state",
    });
  }
  assert.deepEqual(rig.sends, [ref]);
  assert.deepEqual(rig.state().canonical, RUN_1);
});

Deno.test("private gate records the acknowledgement even when a native observation wins the first CAS", async () => {
  const rig = new Fixture();
  rig.observeAtAcknowledgement = true;
  assert.deepEqual(await rig.pass("sent").evaluate(SUBJECT, "advance"), {
    kind: "waiting",
    reason: "private gate run is pending",
  });
  assert.deepEqual(rig.state().canonical, RUN_1);
  assert.equal(rig.state().sends[0].runId, RUN_1.id);
  assert.equal(rig.sends.length, 1);
});

Deno.test("private gate takes no paid action if the admission CAS is lost or ambiguous", async (t) => {
  for (const status of ["conflict", "ambiguous"] as const) {
    await t.step(status, async () => {
      const rig = new Fixture();
      rig.failAdmission = status;
      const result = await rig.pass("interrupted").evaluate(SUBJECT, "advance");
      assert.equal(result.kind, "waiting");
      assert.deepEqual(rig.state().sends, []);
      assert.deepEqual(rig.sends, []);
    });
  }
});

Deno.test("private gate refuses to send after another pass records a run", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  await rig.pass("interrupted").evaluate(SUBJECT, "advance");
  const key = rig.request().key;
  rig.now += REVIEW_BOUND_MS;
  rig.beforeDispatchWrite = () => {
    const admitted = rig.state(key);
    rig.evidence.set(key, {
      revision: asGitSha("9".repeat(40)),
      value: { ...admitted, canonical: RUN_1 },
    });
  };
  assert.deepEqual(await rig.pass("retry").evaluate(SUBJECT, "advance"), {
    kind: "waiting",
    reason: "private gate dispatch intent changed",
  });
  assert.deepEqual(rig.sends, [rig.request().ref]);
  assert.deepEqual(rig.state(key).canonical, RUN_1);
});

Deno.test("private gate revalidates a closed pull, moved head/base and edited task immediately before POST", async (t) => {
  for (
    const reason of ["closed pull", "moved head", "moved base", "edited task"]
  ) {
    await t.step(reason, async () => {
      const rig = new Fixture();
      rig.driftOnValidation = { at: 4, reason };
      const result = await rig.pass("drift").evaluate(SUBJECT, "advance");
      assert.deepEqual(result, { kind: "waiting", reason });
      assert.deepEqual(rig.state().sends, []);
      const samePass = await rig.pass("drift").evaluate(SUBJECT, "verify");
      assert.deepEqual(samePass, {
        kind: "waiting",
        reason: "private gate request was abandoned",
      });
      assert.deepEqual(rig.sends, []);
      if (reason === "moved base") {
        const prior = rig.request().ref;
        const moved = { ...SUBJECT, base: asGitSha("f".repeat(40)) };
        rig.driftOnValidation = null;
        await rig.pass("refresh").evaluate(moved, "advance");
        assert.notEqual(rig.request().ref, prior);
        assert.deepEqual(rig.sends, [rig.request().ref]);
      }
    });
  }
});

Deno.test("private gate only verifies first-created run and retains a red receipt while the comment retries", async () => {
  const rig = new Fixture();
  rig.nextRun = RUN_2;
  await rig.pass("sent").evaluate(SUBJECT, "advance");
  rig.runs.set(rig.request().ref, [RUN_2, RUN_1]);
  rig.verdicts.set(RUN_1.id, "failed");
  rig.verdicts.set(RUN_2.id, "passed");
  rig.commentInterrupted = true;
  const held = await rig.pass("settle").evaluate(SUBJECT, "advance");
  assert.equal(held.kind, "waiting");
  assert.equal(rig.state().receipt?.feedback, undefined);
  assert.deepEqual(rig.state().canonical, RUN_1);
  assert.deepEqual(rig.state().duplicates, [RUN_2.id]);
  assert.deepEqual(rig.verified, [RUN_1]);
  assert.equal(rig.state().commentId, null);
  assert.equal(
    (await rig.pass("read-only-red").evaluate(SUBJECT, "verify")).kind,
    "waiting",
  );
  rig.commentInterrupted = false;
  rig.runs.set(rig.request().ref, [RUN_1]); // A duplicate disappeared from the provider listing.
  const red = await rig.pass("recover-comment").evaluate(SUBJECT, "advance");
  assert(red.kind === "failed");
  assert.equal(red.receipt.feedback, "bounded fixture log tail");
  assert.deepEqual(rig.state().duplicates, [RUN_2.id]);
  assert.equal(rig.commentCreates, 1);
  assert.equal(rig.state().commentId, 1);
});

Deno.test("private gate serializes comment effects across controllers and stale bases", async () => {
  const rig = new Fixture();
  await rig.pass("dispatch-old").evaluate(SUBJECT, "advance");
  const oldKey = rig.request().key;
  rig.verdicts.set(RUN_1.id, "passed");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  rig.beforeCommentWrite = () => {
    entered.resolve();
    return release.promise;
  };
  const old = rig.pass("old-writer").evaluate(SUBJECT, "advance");
  await entered.promise;
  try {
    const concurrent = await rig.pass("contender").evaluate(SUBJECT, "advance");
    assert.equal(concurrent.kind, "waiting");
    assert.equal(rig.commentCreates, 0);

    rig.now += REVIEW_BOUND_MS;
    rig.liveBase = asGitSha("f".repeat(40));
    const latest = { ...SUBJECT, base: rig.liveBase };
    rig.nextRun = RUN_2;
    await rig.pass("dispatch-current").evaluate(latest, "advance");
    rig.verdicts.set(RUN_2.id, "passed");
    assert.equal(
      (await rig.pass("current-writer").evaluate(latest, "advance")).kind,
      "passed",
    );
  } finally {
    release.resolve();
  }
  assert.equal((await old).kind, "waiting");
  assert.equal(rig.commentCreates, 1);
  assert.equal(
    rig.comments.get(HEAD)?.receipt.request.binding.base,
    rig.liveBase,
  );
  assert.equal(rig.state(oldKey).commentId, null);
});

Deno.test("private gate rerun never reuses green state from a prior attempt or a mismatched receipt", async () => {
  const rig = new Fixture();
  await rig.pass("sent").evaluate(SUBJECT, "advance");
  rig.verdicts.set(RUN_1.id, "passed");
  assert.equal(
    (await rig.pass("first-attempt").evaluate(SUBJECT, "advance")).kind,
    "passed",
  );
  const rerun = { ...RUN_1, attempt: 2 };
  rig.runs.set(rig.request().ref, [rerun]);
  rig.verdicts.delete(RUN_1.id);
  assert.equal(
    (await rig.pass("rerun-pending").evaluate(SUBJECT, "advance")).kind,
    "waiting",
  );
  assert.equal(rig.state().receipt?.run.attempt, 1);
  rig.verdicts.set(RUN_1.id, "passed");
  assert.equal(
    (await rig.pass("rerun-unsettled").evaluate(SUBJECT, "verify")).kind,
    "waiting",
  );
  rig.badReceipt = true;
  assert.equal(
    (await rig.pass("mismatched").evaluate(SUBJECT, "advance")).kind,
    "waiting",
  );
  rig.badReceipt = false;
  const result = await rig.pass("second-attempt").evaluate(SUBJECT, "advance");
  assert(result.kind === "passed");
  assert.deepEqual(result.receipt.run, rerun);
  assert.equal(rig.state().receipt?.run.attempt, 2);
  assert.equal(rig.commentCreates, 1);
  assert.equal(rig.sends.length, 1);
});

Deno.test("private gate makes no request for unqualified enrollment or changed CI", async () => {
  const rig = new Fixture();
  const unqualified = rig.pass("unqualified", rig.now, {
    ...ENROLLMENT,
    dispatchCoversPullRequest: false,
  });
  assert.equal(
    (await unqualified.evaluate(SUBJECT, "advance")).kind,
    "waiting",
  );
  assert.equal(rig.enrollmentCalls, 0);
  rig.changedCi = true;
  assert.deepEqual(await rig.pass("changed-ci").evaluate(SUBJECT, "advance"), {
    kind: "changed_ci",
    paths: [".github/workflows/ci.yml"],
  });
  assert.equal(rig.writes, 0);
  assert.equal(rig.stageCalls, 0);
  assert.deepEqual(rig.sends, []);
});

Deno.test("private gate tests the base once across repairs and reuses an exact tree receipt without commenting", async (t) => {
  const sibling = {
    ...SUBJECT,
    workId: "another-repair",
    issueNumber: 9,
    pullNumber: 10,
  };
  await t.step(
    "one separate base request across admitted repairs",
    async () => {
      const rig = new Fixture();
      const started = await rig.pass("start-base").evaluateBase?.(
        SUBJECT,
        "advance",
      );
      assert.equal(started?.kind, "waiting");
      const request = rig.request();
      assert.equal(request.binding.kind, "base");
      assert.equal(rig.state().attributionWorkId, SUBJECT.workId);
      assert.deepEqual(rig.sends, [request.ref]);

      rig.verdicts.set(RUN_1.id, "passed");
      const complete = await rig.pass("base-result").evaluateBase?.(
        sibling,
        "advance",
      );
      assert.deepEqual(complete, { kind: "passed" });
      assert.deepEqual(rig.sends, [request.ref]);
      assert.equal(rig.commentCreates, 0);
      assert.equal(rig.evidence.size, 1);
    },
  );

  await t.step(
    "prior candidate receipt on the same qualified tree",
    async () => {
      const rig = new Fixture();
      await rig.pass("start-candidate").evaluate(SUBJECT, "advance");
      const candidate = rig.request();
      rig.verdicts.set(RUN_1.id, "passed");
      assert.equal(
        (await rig.pass("finish-candidate").evaluate(SUBJECT, "advance")).kind,
        "passed",
      );
      assert.deepEqual(
        await rig.pass("reuse-tree").evaluateBase?.(sibling, "advance"),
        { kind: "passed" },
      );
      assert.deepEqual(rig.sends, [candidate.ref]);
      assert.equal(rig.commentCreates, 1);

      rig.nextRun = RUN_2;
      const changedCoverage = {
        ...ENROLLMENT,
        workflowBlob: asGitSha("f".repeat(40)),
      };
      const newBase = await rig.pass(
        "different-workflow",
        rig.now,
        changedCoverage,
      ).evaluateBase?.(sibling, "advance");
      assert.equal(newBase?.kind, "waiting");
      assert.equal(rig.sends.length, 2);
      assert.notEqual(rig.request().ref, candidate.ref);
    },
  );
});

Deno.test("private gate reconciles a late earlier base run before using a saved verdict", async (t) => {
  const current = { ...SUBJECT, base: asGitSha("e".repeat(40)) };

  for (
    const prior of [
      "current attribution",
      "earlier attribution",
      "candidate receipt",
    ] as const
  ) {
    await t.step(prior, async () => {
      const rig = new Fixture();
      const subject = prior === "current attribution" ? current : SUBJECT;
      const execute = (pass: string) =>
        prior === "candidate receipt"
          ? rig.pass(pass).evaluate(subject, "advance")
          : rig.pass(pass).evaluateBase(subject, "advance");

      rig.nextRun = null;
      assert.equal(
        (await execute("first-send-unacknowledged")).kind,
        "waiting",
      );
      const request = rig.request();
      rig.now += REVIEW_BOUND_MS;
      rig.nextRun = RUN_2;
      rig.verdicts.set(RUN_2.id, "passed");
      assert.equal((await execute("retry-acknowledged")).kind, "waiting");
      assert.equal((await execute("settle-green")).kind, "passed");
      assert.deepEqual(rig.state(request.key).canonical, RUN_2);

      if (prior === "current attribution") {
        const alternate = { id: 72, runNumber: 12, attempt: 1 };
        rig.nextRun = alternate;
        rig.verdicts.set(alternate.id, "passed");
        assert.equal(
          (await rig.pass("alternate-candidate").evaluate(current, "advance"))
            .kind,
          "waiting",
        );
        assert.equal(
          (await rig.pass("settle-alternate").evaluate(current, "advance"))
            .kind,
          "passed",
        );
      }

      rig.runs.set(request.ref, [RUN_1, RUN_2]);
      rig.verdicts.set(RUN_1.id, "failed");
      const sends = rig.sends.length;
      const observed = await rig.pass("read-late-earlier").evaluateBase(
        current,
        "verify",
      );
      assert.equal(observed.kind, "waiting");
      assert.equal(rig.sends.length, sends);

      if (prior === "current attribution") {
        assert.deepEqual(
          await rig.pass("reconcile-exact").evaluateBase(current, "advance"),
          { kind: "failed" },
        );
        assert.deepEqual(rig.state(request.key).canonical, RUN_1);
        assert.equal(rig.state(request.key).receipt?.outcome, "failed");
        assert.equal(rig.sends.length, sends);
      } else {
        rig.nextRun = { id: 73, runNumber: 13, attempt: 1 };
        assert.equal(
          (await rig.pass("bind-independent-base").evaluateBase(
            current,
            "advance",
          )).kind,
          "waiting",
        );
        assert.equal(rig.sends.length, sends + 1);
        assert.notEqual(rig.request().ref, request.ref);
        assert.equal(rig.request().binding.kind, "base");
      }
    });
  }
});

Deno.test("private gate drains an unobservable dispatch and still reconciles a late run", async () => {
  const rig = new Fixture();
  const enrollment = { ...ENROLLMENT, admission: "drain" as const };
  const drain = (id: string) => rig.pass(id, rig.now, enrollment);
  const waiting = { kind: "waiting", reason: "private gate is draining" };
  assert.deepEqual(await drain("absent").evaluate(SUBJECT, "advance"), waiting);
  assert.deepEqual(
    await drain("read-only").evaluate(SUBJECT, "verify"),
    waiting,
  );
  assert.deepEqual(
    await drain("base-absent").evaluateBase(SUBJECT, "advance"),
    waiting,
  );
  assert.equal(rig.writes, 0);
  assert.equal(rig.stageCalls, 0);
  assert.deepEqual(rig.sends, []);

  rig.nextRun = null;
  await rig.pass("open").evaluate(SUBJECT, "advance");
  const request = rig.request();
  const issued = rig.state().sends;
  rig.now += REVIEW_BOUND_MS;
  assert.deepEqual(await drain("single-send").evaluate(SUBJECT, "advance"), {
    kind: "waiting",
    reason: "private gate dispatch was not observable",
  });
  assert.deepEqual(rig.sends, [request.ref]);
  assert.equal(rig.stageCalls, 1);
  assert.deepEqual(rig.state().sends, issued);
  assert.equal(rig.state().unproven?.reason, "dispatch_unobservable");
  rig.now += REVIEW_BOUND_MS;
  assert.deepEqual(
    await drain("no-successor").evaluate(SUBJECT, "advance"),
    waiting,
  );
  assert.equal(rig.evidence.size, 1);
  rig.runs.set(request.ref, [RUN_1]);
  rig.verdicts.set(RUN_1.id, "passed");
  assert.equal(
    (await drain("late").evaluate(SUBJECT, "advance")).kind,
    "passed",
  );
  assert.deepEqual(rig.state().sends, issued);
  assert.deepEqual(rig.sends, [request.ref]);

  const base = new Fixture();
  await base.pass("open-base").evaluateBase(SUBJECT, "advance");
  assert.equal(base.request().binding.kind, "base");
  base.verdicts.set(RUN_1.id, "passed");
  assert.deepEqual(
    await base.pass("drain-base", base.now, enrollment).evaluateBase(
      SUBJECT,
      "advance",
    ),
    { kind: "passed" },
  );
  assert.equal(base.state().receipt?.outcome, "passed");
  assert.equal(base.stageCalls, 1);
  assert.equal(base.sends.length, 1);
  assert.equal(base.commentCreates, 0);
});

Deno.test("private gate settlement observes only a saved candidate and never opens a successor", async () => {
  const rig = new Fixture();
  const settle = (passId: string) => rig.pass(passId).settleCandidate(SUBJECT);
  const absent = {
    kind: "waiting",
    reason: PRIVATE_GATE_CANDIDATE_ABSENT,
  };
  assert.deepEqual(await settle("absent"), absent);
  assert.equal(rig.writes, 0);
  assert.equal(rig.stageCalls, 0);
  assert.deepEqual(rig.sends, []);

  rig.stageInterrupted = true;
  await rig.pass("create").evaluate(SUBJECT, "advance");
  const request = rig.request();
  const { abandoned: _abandoned, ...prepared } = rig.state();
  const saved = rig.evidence.get(request.key)!;
  rig.evidence.set(request.key, { ...saved, value: prepared });
  rig.stageInterrupted = false;
  assert.deepEqual(await settle("pending"), absent);
  assert.deepEqual(rig.state().abandoned, { passId: "pending" });
  assert.equal(rig.stageCalls, 1);
  assert.deepEqual(rig.sends, []);

  await rig.pass("dispatch").evaluate(SUBJECT, "advance");
  rig.unproven.set(RUN_1.id, "run_cancelled");
  assert.deepEqual(await settle("closed"), absent);
  assert.equal(rig.state().unproven?.reason, "run_cancelled");
  rig.now += REVIEW_BOUND_MS;
  assert.deepEqual(await settle("no-successor"), absent);
  assert.deepEqual(
    await rig.pass("verify-next").evaluate(SUBJECT, "verify"),
    absent,
  );
  assert.equal(rig.evidence.size, 2);
  assert.notEqual(rig.request().ref, request.ref);
  assert.deepEqual(rig.sends, [rig.request().ref]);
});

Deno.test("private gate closes an unobservable generation after exactly one recovery POST", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  for (
    let generation = 0;
    generation < REPEAT_FAILURE_PARK_THRESHOLD;
    generation++
  ) {
    const first = await rig.pass(`first-${generation}`).evaluate(
      SUBJECT,
      "advance",
    );
    assert.equal(first.kind, "waiting");
    const stalled = rig.state();
    assert.equal(stalled.request.generation ?? 0, generation);
    rig.now += REVIEW_BOUND_MS - 1;
    assert.equal(
      (await rig.pass(`early-${generation}`).evaluate(SUBJECT, "advance")).kind,
      "waiting",
    );
    assert.equal(
      rig.sends.filter((ref) => ref === stalled.request.ref).length,
      1,
    );
    assert.equal(
      (await rig.pass(`settle-first-${generation}`).settleCandidate(SUBJECT))
        .kind,
      "waiting",
    );
    assert.equal(rig.state(stalled.request.key).sends.length, 1);
    assert.equal(rig.state(stalled.request.key).unproven, undefined);
    rig.now++;
    await rig.pass(`recover-${generation}`).evaluate(SUBJECT, "advance");
    assert.equal(
      rig.sends.filter((ref) => ref === stalled.request.ref).length,
      2,
    );
    rig.now += REVIEW_BOUND_MS;
    rig.incompleteList = true;
    const unknown = await rig.pass(`unknown-${generation}`).settleCandidate(
      SUBJECT,
    );
    assert.equal(unknown.kind, "waiting");
    assert.equal(rig.state(stalled.request.key).unproven, undefined);
    rig.incompleteList = false;
    const pass = rig.pass(`close-${generation}`);
    const closed = generation === 0
      ? await pass.settleCandidate(SUBJECT)
      : await pass.evaluate(SUBJECT, "advance");
    assert.equal(
      rig.sends.filter((ref) => ref === stalled.request.ref).length,
      2,
    );
    assert.deepEqual(rig.state(stalled.request.key).unproven, {
      at: rig.now,
      reason: "dispatch_unobservable",
    });
    assert.equal(
      closed.kind,
      generation + 1 === REPEAT_FAILURE_PARK_THRESHOLD ? "parked" : "waiting",
    );
    assert("reason" in closed);
    assert.equal(
      closed.reason,
      generation === 0
        ? PRIVATE_GATE_CANDIDATE_ABSENT
        : "private gate dispatch was not observable",
    );
    rig.now += REVIEW_BOUND_MS;
  }
});

Deno.test("private gate reconciles a late earlier generation before opening or accepting its successor", async (t) => {
  for (
    const when of [
      "before opening",
      "before accepting a saved pass",
      "during successor verification",
    ]
  ) {
    await t.step(when, async () => {
      const rig = new Fixture();
      rig.nextRun = RUN_2;
      rig.dispatchInterrupted = true;
      await rig.pass("lost-first").evaluate(SUBJECT, "advance");
      const first = rig.request();
      rig.unproven.set(RUN_2.id, "run_cancelled");
      await rig.pass("cancelled").evaluate(SUBJECT, "advance");
      assert.equal(rig.state(first.key).unproven?.reason, "run_cancelled");
      rig.now += REVIEW_BOUND_MS;
      rig.nextRun = { id: 23, attempt: 1, runNumber: 7 };
      rig.dispatchInterrupted = false;

      if (when !== "before opening") {
        await rig.pass("successor").evaluate(SUBJECT, "advance");
        rig.verdicts.set(rig.nextRun.id, "passed");
        if (when === "before accepting a saved pass") {
          assert.equal(
            (await rig.pass("successor-green").evaluate(SUBJECT, "advance"))
              .kind,
            "passed",
          );
        }
      }
      const revealEarlierRun = () => {
        rig.runs.get(first.ref)!.push(RUN_1);
        rig.verdicts.set(RUN_1.id, "failed");
      };
      if (when === "during successor verification") {
        rig.beforeVerify = (run) => {
          if (run.id === rig.nextRun?.id) revealEarlierRun();
        };
      } else revealEarlierRun();

      if (when === "before accepting a saved pass") {
        assert.equal(
          (await rig.pass("confirm-green").evaluate(SUBJECT, "verify")).kind,
          "waiting",
        );
      }
      const result = await rig.pass("reconcile-prior").evaluate(
        SUBJECT,
        "advance",
      );
      assert.equal(result.kind, "failed");
      assert.equal(result.receipt.request.key, first.key);
      assert.deepEqual(result.receipt.run, RUN_1);
      assert.equal(rig.state(first.key).unproven, undefined);
      assert.deepEqual(rig.state(first.key).duplicates, [RUN_2.id]);
      assert.equal(rig.sends.length, when === "before opening" ? 1 : 2);
    });
  }
});

Deno.test("private gate reconciles predecessors when a retry or closed successor turns green", async (t) => {
  for (
    const route of [
      "retry listing",
      "reopened successor",
      "nested predecessor",
    ] as const
  ) {
    await t.step(route, async () => {
      const rig = new Fixture();
      rig.nextRun = RUN_2;
      rig.dispatchInterrupted = true;
      await rig.pass("first-lost").evaluate(SUBJECT, "advance");
      const first = rig.request();
      rig.unproven.set(RUN_2.id, "run_cancelled");
      await rig.pass("first-closed").evaluate(SUBJECT, "advance");
      assert.equal(rig.state(first.key).unproven?.reason, "run_cancelled");

      rig.now += REVIEW_BOUND_MS;
      const successorRun = { id: 23, attempt: 1, runNumber: 7 };
      rig.nextRun = route === "retry listing" ? null : successorRun;
      await rig.pass("successor-lost").evaluate(SUBJECT, "advance");
      const successor = rig.request();
      assert.equal(successor.generation, 1);
      let final: ReturnType<typeof rig.request> | undefined;
      if (route === "retry listing") {
        rig.beforeDispatchWrite = () =>
          rig.runs.set(successor.ref, [successorRun]);
        rig.verdicts.set(successorRun.id, "passed");
      } else {
        rig.unproven.set(successorRun.id, "job_unproven");
        await rig.pass("successor-closed").evaluate(SUBJECT, "advance");
        assert.equal(rig.state(successor.key).unproven?.reason, "job_unproven");
        if (route === "nested predecessor") {
          rig.now += REVIEW_BOUND_MS;
          rig.nextRun = { id: 24, attempt: 1, runNumber: 8 };
          await rig.pass("final-open").evaluate(SUBJECT, "advance");
          final = rig.request();
          assert.equal(final.generation, 2);
          rig.verdicts.set(rig.nextRun.id, "passed");
        } else {
          rig.unproven.delete(successorRun.id);
          rig.verdicts.set(successorRun.id, "passed");
        }
      }
      const sends = [...rig.sends];
      rig.now += REVIEW_BOUND_MS;
      rig.beforeVerify = (run) => {
        if (route === "nested predecessor" && run.id === rig.nextRun?.id) {
          rig.unproven.delete(successorRun.id);
          rig.verdicts.set(successorRun.id, "passed");
        }
        if (run.id === successorRun.id && rig.verdicts.has(run.id)) {
          const earlier = rig.runs.get(first.ref)!;
          if (!earlier.some(({ id }) => id === RUN_1.id)) earlier.push(RUN_1);
          rig.verdicts.set(RUN_1.id, "failed");
        }
      };

      const result = await rig.pass("final-read").evaluate(SUBJECT, "advance");
      assert.equal(result.kind, "failed");
      assert.equal(result.receipt.request.key, first.key);
      assert.deepEqual(result.receipt.run, RUN_1);
      assert.equal(rig.state(first.key).receipt?.outcome, "failed");
      assert.equal(rig.state(successor.key).receipt, null);
      if (final !== undefined) assert.equal(rig.state(final.key).receipt, null);
      assert.deepEqual(rig.sends, sends);
    });
  }
});

Deno.test("private gate retries the final admission read after the complete retry listing", async () => {
  const rig = new Fixture();
  rig.nextRun = null;
  await rig.pass("lost").evaluate(SUBJECT, "advance");
  rig.now += REVIEW_BOUND_MS;
  let lists = 0;
  rig.beforeListingResult = () => {
    if (++lists === 2) rig.liveBase = asGitSha("f".repeat(40));
    return Promise.resolve();
  };
  assert.deepEqual(await rig.pass("retry").evaluate(SUBJECT, "advance"), {
    kind: "waiting",
    reason: "private gate dispatch was not observable",
  });
  assert.equal(lists, 2);
  assert.equal(rig.state().unproven?.reason, "dispatch_unobservable");
  assert.deepEqual(rig.sends, [rig.request().ref]);
});

Deno.test("private gate base reuse cannot bypass a closed earlier generation that now has jobs", async (t) => {
  for (const changedIdentity of [false, true]) {
    await t.step(
      changedIdentity ? "earlier run appears" : "same attempt gains proof",
      async () => {
        const rig = new Fixture();
        rig.nextRun = RUN_2;
        rig.dispatchInterrupted = true;
        await rig.pass("lost-first").evaluate(SUBJECT, "advance");
        const first = rig.request();
        rig.unproven.set(RUN_2.id, "job_unproven");
        await rig.pass("closed").evaluate(SUBJECT, "advance");
        assert.equal(rig.state(first.key).unproven?.reason, "job_unproven");

        rig.now += REVIEW_BOUND_MS;
        rig.nextRun = { id: 23, attempt: 1, runNumber: 7 };
        rig.dispatchInterrupted = false;
        await rig.pass("successor").evaluate(SUBJECT, "advance");
        rig.verdicts.set(rig.nextRun.id, "passed");
        assert.equal(
          (await rig.pass("successor-green").evaluate(SUBJECT, "advance")).kind,
          "passed",
        );

        const firstCreated = changedIdentity ? RUN_1 : RUN_2;
        if (changedIdentity) rig.runs.get(first.ref)!.push(RUN_1);
        rig.unproven.delete(firstCreated.id);
        rig.verdicts.set(firstCreated.id, "failed");

        const testedBase = await rig.pass("base").evaluateBase(
          SUBJECT,
          "advance",
        );
        assert.equal(testedBase.kind, "failed");
        assert.equal(rig.sends.length, 2);
        const exact = await rig.pass("earlier-job-proof").evaluate(
          SUBJECT,
          "advance",
        );
        assert.equal(exact.kind, "failed");
        assert.deepEqual(exact.receipt.run, firstCreated);
        assert.equal(rig.state(first.key).unproven, undefined);
      },
    );
  }
});

Deno.test("private gate base reuse rechecks predecessors of a newly green closed generation", async (t) => {
  for (const mode of ["verify", "advance"] as const) {
    await t.step(mode, async () => {
      const rig = new Fixture();
      rig.nextRun = RUN_2;
      rig.dispatchInterrupted = true;
      await rig.pass("first-lost").evaluate(SUBJECT, "advance");
      const first = rig.request();
      rig.unproven.set(RUN_2.id, "run_cancelled");
      await rig.pass("first-closed").evaluate(SUBJECT, "advance");
      assert.equal(rig.state(first.key).unproven?.reason, "run_cancelled");

      rig.now += REVIEW_BOUND_MS;
      const middleRun = { id: 23, attempt: 1, runNumber: 7 };
      rig.nextRun = middleRun;
      await rig.pass("middle-open").evaluate(SUBJECT, "advance");
      const middle = rig.request();
      rig.unproven.set(middleRun.id, "job_unproven");
      await rig.pass("middle-closed").evaluate(SUBJECT, "advance");
      assert.equal(rig.state(middle.key).unproven?.reason, "job_unproven");

      rig.now += REVIEW_BOUND_MS;
      const lastRun = { id: 24, attempt: 1, runNumber: 8 };
      rig.nextRun = lastRun;
      rig.dispatchInterrupted = false;
      await rig.pass("last-open").evaluate(SUBJECT, "advance");
      const last = rig.request();
      rig.verdicts.set(lastRun.id, "passed");
      assert.equal(
        (await rig.pass("last-proved").evaluate(SUBJECT, "advance")).kind,
        "passed",
      );
      assert.equal(last.generation, 2);

      rig.unproven.delete(middleRun.id);
      rig.verdicts.set(middleRun.id, "passed");
      rig.beforeVerify = (run) => {
        if (run.id !== middleRun.id) return;
        const earlier = rig.runs.get(first.ref)!;
        if (!earlier.some(({ id }) => id === RUN_1.id)) earlier.push(RUN_1);
        rig.verdicts.set(RUN_1.id, "failed");
      };
      const before = [...rig.sends];
      assert.deepEqual(
        await rig.pass("base-reuse").evaluateBase(SUBJECT, mode),
        { kind: "failed" },
      );
      assert.deepEqual(rig.verified.at(-1), RUN_1);
      assert.deepEqual(rig.sends, before);
      assert.equal(rig.state(middle.key).receipt, null);
    });
  }
});

Deno.test("private gate base reuse waits on unreadable candidate jobs before paying for attribution", async () => {
  const rig = new Fixture();
  rig.verdicts.set(RUN_1.id, "passed");
  await rig.pass("candidate").evaluate(SUBJECT, "advance");
  assert.equal(
    (await rig.pass("candidate-proved").evaluate(SUBJECT, "advance")).kind,
    "passed",
  );
  const candidate = rig.request();
  rig.verdicts.delete(RUN_1.id);
  assert.deepEqual(
    await rig.pass("jobs-unreadable").evaluateBase(SUBJECT, "advance"),
    {
      kind: "waiting",
      reason: "fixture run is pending",
    },
  );
  assert.deepEqual(rig.sends, [candidate.ref]);

  rig.verdicts.set(RUN_1.id, "passed");
  assert.deepEqual(
    await rig.pass("jobs-healthy").evaluateBase(SUBJECT, "advance"),
    { kind: "passed" },
  );
  assert.deepEqual(rig.sends, [candidate.ref]);
});
