import assert from "node:assert/strict";
import { asGitSha } from "../../src/contracts/brands.ts";
import {
  type PrivateGateBaseBindingV1,
  type PrivateGateBindingV1,
  privateGateKey,
  privateGateRef,
  privateGateRunUrl,
  type PrivateGateStateV1,
} from "../../src/contracts/private-gate.ts";
import { GitStateStore } from "../../src/state/mod.ts";
import {
  GitPrivateGateStore,
  PRIVATE_GATE_STATE_REF,
} from "../../src/state/private-gate-store.ts";
import { REVIEW_BOUND_MS } from "../../src/repair/loop-bounds.ts";
import { DenoGitRunner, type GitRunnerV1 } from "../../src/state/state-git.ts";
import { appliedHead, repairSnapshot } from "./git-state-fixtures.ts";
import {
  gitRun,
  makeRemoteCtx,
  SHA1,
  SHA2,
  SHA3,
  testGitEnv,
} from "./helpers.ts";

async function rowFor(
  overrides: Partial<PrivateGateBindingV1> = {},
): Promise<PrivateGateStateV1> {
  const binding: PrivateGateBindingV1 = {
    target: { fullName: "example/source", id: 9 },
    gate: { fullName: "example/gate", id: 6 },
    workId: "issue-7",
    issueNumber: 7,
    pullNumber: 19,
    taskDigest: "f".repeat(64),
    head: SHA2,
    headRef: "sentinel/candidate",
    base: SHA1,
    baseRef: "main",
    tree: SHA3,
    workflowPath: ".github/workflows/ci.yml",
    workflowId: 10,
    workflowBlob: SHA1,
    event: "workflow_dispatch",
    expectedJobs: ["validate"],
    ...overrides,
  };
  const key = await privateGateKey(binding);
  return {
    version: 1,
    request: {
      version: 1,
      binding,
      key,
      ref: privateGateRef(key),
      commit: SHA3,
    },
    requestedAt: 10,
    sends: [],
    canonical: null,
    duplicates: [],
    receipt: null,
    commentId: null,
  };
}

async function withJournal<T>(
  body: (context: {
    makeStore(runner?: GitRunnerV1): GitPrivateGateStore;
    runner: GitRunnerV1;
    repo: { bare: string; work: string; remoteUrl: string };
    env: Record<string, string>;
    root: string;
  }) => Promise<T>,
): Promise<T> {
  const root = await Deno.makeTempDir({ prefix: "sentinel-gate-state-" });
  try {
    const env = testGitEnv(root);
    const repo = await makeRemoteCtx(root, env);
    const runner = new DenoGitRunner(root);
    const makeStore = (injected = runner) =>
      new GitPrivateGateStore({
        scratchDir: `${root}/private-gate`,
        remoteUrl: repo.remoteUrl,
        runner: injected,
      });
    return await body({ makeStore, repo, runner, root, env });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function revision(store: GitPrivateGateStore, state: PrivateGateStateV1) {
  const read = await store.read(state.request.key);
  assert(read.ok && read.value.revision !== null);
  assert.deepEqual(read.value.value, state);
  return read.value.revision;
}

const APPLIED = { ok: true, value: "applied" };
const CONFLICT = { ok: true, value: "conflict" };

Deno.test("private gate journal resumes exact intents and the stage 1 repair reader skips its own ref", async () => {
  await withJournal(async ({ makeStore, runner, repo, env, root }) => {
    const initial = await rowFor();
    const store = makeStore();
    assert.deepEqual(await store.read(initial.request.key), {
      ok: true,
      value: { revision: null, value: null },
    });
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const admitted = {
      ...initial,
      sends: [{ passId: "pass-1", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), admitted),
      APPLIED,
    );
    const restarted = makeStore();
    const acknowledged = {
      ...admitted,
      sends: [{ passId: "pass-1", at: 20, runId: 33 }],
    };
    assert.deepEqual(
      await restarted.write(await revision(restarted, admitted), acknowledged),
      APPLIED,
    );
    const sidecarBefore = await gitRun(root, [
      "ls-remote",
      repo.bare,
      PRIVATE_GATE_STATE_REF,
    ], env);
    const old = new GitStateStore({
      scratchDir: `${root}/stage-1`,
      remoteUrl: repo.bare,
      role: "repair",
      runner,
    });
    const snapshot = repairSnapshot();
    const head = appliedHead(await old.writeRepair(snapshot, null));
    const read = await old.readRepair();
    assert(read.ok && read.value.status === "found");
    assert.equal(read.value.head, head);
    assert.deepEqual(read.value.snapshot, snapshot);
    assert.equal(
      (await gitRun(
        root,
        ["ls-remote", repo.bare, PRIVATE_GATE_STATE_REF],
        env,
      )).stdout,
      sidecarBefore.stdout,
    );
    await revision(makeStore(), acknowledged);
  });
});

Deno.test("private gate journal grants only one CAS on identical concurrent dispatch intents", async () => {
  await withJournal(async ({ makeStore, runner }) => {
    const store = makeStore();
    const state = await rowFor();
    assert.deepEqual(await store.write(null, state), APPLIED);
    const expected = await revision(store, state);
    const ready = Promise.withResolvers<void>();
    let waiting = 0;
    const barrier: GitRunnerV1 = {
      async runGit(args, opts) {
        if (args[0] === "push") {
          if (++waiting === 2) ready.resolve();
          await ready.promise;
        }
        return await runner.runGit(args, opts);
      },
    };
    const next = {
      ...state,
      sends: [{ passId: "pass-1", at: 20, runId: null }],
    };
    const results = await Promise.all([
      makeStore(barrier).write(expected, next),
      makeStore(barrier).write(expected, next),
    ]);
    assert.equal(
      results.filter((result) => result.ok && result.value === "applied")
        .length,
      1,
    );
    assert.equal(
      results.filter((result) => result.ok && result.value === "conflict")
        .length,
      1,
    );
    assert.deepEqual(await store.write(expected, next), CONFLICT);
    await revision(makeStore(), next);
  });
});

Deno.test("private gate journal push requires the exact prior ref even after a late deletion or rewind", async (t) => {
  for (const change of ["delete", "rewind"] as const) {
    await t.step(change, async () => {
      await withJournal(async ({ makeStore, runner, repo, env }) => {
        const store = makeStore();
        const initial = await rowFor();
        const admitted = {
          ...initial,
          sends: [{ passId: "pass-1", at: 20, runId: null }],
        };
        assert.deepEqual(await store.write(null, initial), APPLIED);
        const initialHead = await gitRun(
          repo.bare,
          ["rev-parse", PRIVATE_GATE_STATE_REF],
          env,
        );
        assert(initialHead.ok);
        assert.deepEqual(
          await store.write(await revision(store, initial), admitted),
          APPLIED,
        );
        const expected = await revision(store, admitted);
        const raced = makeStore({
          async runGit(args, opts) {
            if (args[0] === "push") {
              const update = change === "delete"
                ? ["update-ref", "-d", PRIVATE_GATE_STATE_REF]
                : [
                  "update-ref",
                  PRIVATE_GATE_STATE_REF,
                  initialHead.stdout.trim(),
                ];
              assert((await gitRun(repo.bare, update, env)).ok);
            }
            // A receive pack that has the original history may accept a plain
            // fast-forward or recreate a deleted ref. Keep that history local.
            return runner.runGit(
              args.filter((arg) => arg !== "--depth=1"),
              opts,
            );
          },
        });
        const acknowledged = {
          ...admitted,
          sends: [{ ...admitted.sends[0], runId: 85 }],
        };
        assert.deepEqual(await raced.write(expected, acknowledged), CONFLICT);
        const result = await store.read(initial.request.key);
        assert(result.ok);
        assert.deepEqual(
          result.value.value,
          change === "delete" ? null : initial,
        );
      });
    });
  }
});

Deno.test("private gate journal recovers a lost push response only from its exact commit and holds unreadable readback", async () => {
  await withJournal(async ({ makeStore, runner }) => {
    const initial = await rowFor();
    let pushed = false;
    let hideReadback = false;
    const interrupted = makeStore({
      async runGit(args, opts) {
        if (hideReadback && pushed && args[0] === "ls-remote") {
          return { ok: false, stdout: "", stderr: "", code: 1 };
        }
        const result = await runner.runGit(args, opts);
        if (args[0] === "push" && result.ok) {
          pushed = true;
          return { ok: false, stdout: "", stderr: "", code: 1 };
        }
        return result;
      },
    });
    assert.deepEqual(await interrupted.write(null, initial), APPLIED);
    const expected = await revision(makeStore(), initial);
    hideReadback = true;
    pushed = false;
    const admitted = {
      ...initial,
      sends: [{ passId: "pass-1", at: 20, runId: null }],
    };
    assert.deepEqual(await interrupted.write(expected, admitted), {
      ok: true,
      value: "ambiguous",
    });
    await revision(makeStore(), admitted);
  });
});

Deno.test("private gate journal applies the remaining deadline to every Git subprocess", async () => {
  await withJournal(async ({ runner, repo, root }) => {
    let remaining = 750;
    const timeout: (number | undefined)[] = [];
    const store = new GitPrivateGateStore({
      scratchDir: `${root}/bounded-gate`,
      remoteUrl: repo.remoteUrl,
      remainingMs: () => remaining,
      runner: {
        runGit(args, options) {
          timeout.push(options.timeoutMs);
          remaining = 0;
          return runner.runGit(args, options);
        },
      },
    });
    const row = await rowFor();
    assert.equal((await store.read(row.request.key)).ok, false);
    assert.deepEqual(timeout, [750]);
  });
});

Deno.test("private gate journal isolates corrupt rows and reads only the selected repair for accounting", async () => {
  await withJournal(async ({ makeStore, repo, env }) => {
    const store = makeStore();
    const initial = await rowFor();
    const refreshed = await rowFor({ base: SHA2 });
    const unrelated = await rowFor({ workId: "issue-8", issueNumber: 8 });
    for (const row of [initial, refreshed, unrelated]) {
      assert.deepEqual(await store.write(null, row), APPLIED);
    }
    const { target, workId } = initial.request.binding;
    const found = await store.listForRepair(target.id, workId);
    assert(found.ok);
    assert.deepEqual(
      new Set(found.value.map((row) => row.request.key)),
      new Set([
        initial.request.key,
        refreshed.request.key,
      ]),
    );
    const damaged = `v1/requests/${unrelated.request.key}.json`;
    const git = async (...args: string[]) => {
      const result = await gitRun(repo.work, args, env);
      assert(result.ok, result.stderr);
    };
    await git("fetch", "-q", "origin", PRIVATE_GATE_STATE_REF);
    await git("checkout", "-q", "FETCH_HEAD");
    await Deno.writeTextFile(`${repo.work}/${damaged}`, "invalid JSON");
    await git("add", "--", damaged);
    await git("commit", "-qm", "corrupt one fixture row");
    await git("push", "-q", "origin", `HEAD:${PRIVATE_GATE_STATE_REF}`);

    assert.equal((await store.read(unrelated.request.key)).ok, false);
    assert.equal((await store.listForRepair(target.id, "issue-8")).ok, false);
    await revision(store, initial);
    assert.deepEqual(await store.listForRepair(target.id, workId), found);
    const next = {
      ...initial,
      sends: [{ passId: "pass-1", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), next),
      APPLIED,
    );
  });
});

Deno.test("private gate journal indexes base attribution separately from candidate delivery", async () => {
  await withJournal(async ({ makeStore }) => {
    const store = makeStore();
    const candidate = await rowFor();
    const {
      base,
      baseRef,
      target,
      gate,
      workflowId,
      workflowPath,
      workflowBlob,
      event,
      expectedJobs,
      tree,
      workId,
    } = candidate.request.binding;
    const binding: PrivateGateBaseBindingV1 = {
      kind: "base",
      base,
      baseRef,
      target,
      gate,
      workflowId,
      workflowPath,
      workflowBlob,
      event,
      expectedJobs,
      tree,
    };
    const key = await privateGateKey(binding);
    const attribution: PrivateGateStateV1<PrivateGateBaseBindingV1> = {
      ...candidate,
      request: {
        version: 1,
        binding,
        key,
        ref: privateGateRef(key),
        commit: SHA3,
      },
      receipt: null,
      attributionWorkId: workId,
    };
    assert.deepEqual(await store.write(null, candidate), APPLIED);
    assert.deepEqual(await store.write(null, attribution), APPLIED);
    const read = await store.read(key);
    assert(read.ok && read.value.revision !== null);
    assert.deepEqual(read.value.value, attribution);
    assert.equal(
      (await store.write(read.value.revision, {
        ...attribution,
        attributionWorkId: "other-work",
      })).ok,
      false,
    );
    assert.deepEqual(await store.listForRepair(target.id, workId), {
      ok: true,
      value: [candidate],
    });
    assert.deepEqual(await store.listAttributionForRepair(target.id, workId), {
      ok: true,
      value: [attribution],
    });
    const hits = await store.listForTree(target.id, workflowBlob, tree);
    assert(hits.ok);
    assert.deepEqual(new Set(hits.value), new Set([attribution, candidate]));
    assert.deepEqual(await store.listForTree(target.id, workflowBlob, SHA2), {
      ok: true,
      value: [],
    });
  });
});

Deno.test("private gate journal binds an immutable landing to its exact passed receipt", async () => {
  await withJournal(async ({ makeStore }) => {
    const store = makeStore();
    const initial = await rowFor();
    const { request } = initial;
    const run = { id: 81, runNumber: 11, attempt: 1 };
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const pending = {
      ...initial,
      sends: [{ passId: "send", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), pending),
      APPLIED,
    );
    const proof = {
      ...pending,
      canonical: run,
      receipt: {
        version: 1,
        request,
        run,
        outcome: "passed",
        jobs: [{
          id: 55,
          name: "validate",
          runnerId: 7,
          conclusion: "success",
        }],
        url: privateGateRunUrl(request, run),
      },
    } as const;
    assert.deepEqual(
      await store.write(await revision(store, pending), proof),
      APPLIED,
    );
    const expected = await revision(store, proof);
    const {
      base,
      head,
      tree,
      workId,
      pullNumber,
      target,
      gate,
      workflowPath,
      workflowBlob,
      event,
    } = request.binding;
    const landing = {
      reference: {
        requestKey: request.key,
        runId: run.id,
        attempt: run.attempt,
      },
      workId,
      pullNumber,
      base,
      head,
      tree,
      mergeSha: asGitSha("a".repeat(40)),
    };
    for (
      const invalid of [
        { ...landing, tree: head },
        { ...landing, base: head },
        { ...landing, workId: "different-issue" },
        { ...landing, reference: { ...landing.reference, attempt: 2 } },
      ]
    ) {
      assert.equal(
        (await store.write(expected, { ...proof, landing: invalid })).ok,
        false,
      );
    }

    const { recordPrivateGateLanding } = await import(
      "../../src/state/private-gate-landing.ts"
    );
    const enrollment = {
      target,
      gate,
      workflowPath,
      workflowBlob,
      event,
      dispatchCoversPullRequest: true,
      ciPaths: [],
    };
    // A JavaScript caller can omit a required TypeScript argument.
    const withoutProof = await Reflect.apply(recordPrivateGateLanding, null, [
      store,
      enrollment,
      landing,
    ]);
    assert.equal(withoutProof.ok, false);
    assert.equal(await revision(makeStore(), proof), expected);
    const observation = {
      baseRef: request.binding.baseRef,
      parents: [base, head],
    };
    assert.deepEqual(
      await recordPrivateGateLanding(store, enrollment, landing, observation),
      { ok: true, value: undefined },
    );
    const applied = await revision(makeStore(), { ...proof, landing });
    assert.deepEqual(
      await recordPrivateGateLanding(
        makeStore(),
        enrollment,
        landing,
        observation,
      ),
      { ok: true, value: undefined },
    );
    assert.equal(await revision(makeStore(), { ...proof, landing }), applied);
    assert.equal(
      (await recordPrivateGateLanding(makeStore(), enrollment, {
        ...landing,
        mergeSha: asGitSha("b".repeat(40)),
      }, observation)).ok,
      false,
    );
    assert.equal((await store.write(applied, proof)).ok, false);
  });
});

Deno.test("private gate journal keeps the dispatch acknowledgements and immutable settled attempt", async () => {
  await withJournal(async ({ makeStore, repo, env, root }) => {
    const store = makeStore();
    const initial = await rowFor();
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const admitted = {
      ...initial,
      sends: [{ passId: "pass-1", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), admitted),
      APPLIED,
    );
    const run = { id: 9, runNumber: 11, attempt: 1 };
    const receipt = {
      version: 1,
      request: initial.request,
      run,
      outcome: "passed",
      jobs: [{ id: 55, name: "validate", runnerId: 7, conclusion: "success" }],
      url: privateGateRunUrl(initial.request, run),
    } as const;
    const acknowledged = {
      ...admitted,
      sends: [{ passId: "pass-1", at: 20, runId: run.id }],
    };
    assert.deepEqual(
      await store.write(await revision(store, admitted), acknowledged),
      APPLIED,
    );
    const retry = {
      ...acknowledged,
      sends: [...acknowledged.sends, { passId: "pass-2", at: 30, runId: null }],
    };
    assert.equal(
      (await store.write(await revision(store, acknowledged), retry)).ok,
      false,
    );
    const received = {
      ...acknowledged,
      canonical: run,
      receipt,
    };
    assert.deepEqual(
      await store.write(await revision(store, acknowledged), received),
      APPLIED,
    );
    const expected = await revision(store, received);
    assert.equal(
      (await store.write(expected, { ...received, receipt: null })).ok,
      false,
    );
    assert.equal(
      (await store.write(expected, {
        ...received,
        sends: [
          { ...received.sends[0], runId: null },
          received.sends[1],
        ],
      })).ok,
      false,
    );
    assert.equal(
      (await store.write(expected, {
        ...received,
        sends: [...received.sends, { passId: "pass-3", at: 40, runId: null }],
      })).ok,
      false,
    );
    const previous = await gitRun(root, [
      "ls-remote",
      repo.bare,
      PRIVATE_GATE_STATE_REF,
    ], env);
    const previousHead = previous.stdout.split("\t")[0];
    const rerun = { ...run, attempt: 2 };
    assert.deepEqual(
      await store.write(expected, {
        ...received,
        canonical: rerun,
        receipt: {
          ...receipt,
          run: rerun,
          url: privateGateRunUrl(initial.request, rerun),
        },
      }),
      APPLIED,
    );
    const history = await gitRun(root, [
      `--git-dir=${repo.bare}`,
      "show",
      `${previousHead}:v1/requests/${initial.request.key}.json`,
    ], env);
    assert(history.ok);
    assert.deepEqual(JSON.parse(history.stdout), received);
  });
});

Deno.test("private gate journal persists an unobservable dispatch and refuses a third send", async () => {
  await withJournal(async ({ makeStore }) => {
    const store = makeStore();
    const initial = await rowFor();
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const sent = {
      ...initial,
      sends: [{ passId: "first", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), sent),
      APPLIED,
    );
    const retry = {
      ...sent,
      sends: [...sent.sends, {
        passId: "recovery",
        at: 20 + REVIEW_BOUND_MS,
        runId: null,
      }],
    };
    assert.deepEqual(
      await store.write(await revision(store, sent), retry),
      APPLIED,
    );
    const retryRevision = await revision(store, retry);
    const finishedAt = 20 + 2 * REVIEW_BOUND_MS;
    assert.equal(
      (await store.write(retryRevision, {
        ...retry,
        sends: [...retry.sends, {
          passId: "third",
          at: finishedAt,
          runId: null,
        }],
      })).ok,
      false,
    );
    const closed = {
      ...retry,
      unproven: { reason: "dispatch_unobservable", at: finishedAt },
    } as const;
    assert.deepEqual(await store.write(retryRevision, closed), APPLIED);
    await revision(makeStore(), closed);
  });
});

Deno.test("private gate journal seals one unobservable send without a retry or losing its history", async () => {
  await withJournal(async ({ makeStore }) => {
    const store = makeStore();
    const initial = await rowFor();
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const sent = {
      ...initial,
      sends: [{ passId: "lost", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), sent),
      APPLIED,
    );
    const closed = {
      ...sent,
      unproven: { reason: "dispatch_unobservable", at: 20 + REVIEW_BOUND_MS },
    } as const;
    assert.deepEqual(
      await store.write(await revision(store, sent), closed),
      APPLIED,
    );
    const closedRevision = await revision(makeStore(), closed);
    assert.equal(
      (await store.write(closedRevision, {
        ...closed,
        sends: [...closed.sends, { passId: "too-late", at: 21, runId: null }],
      })).ok,
      false,
    );
    await revision(makeStore(), closed);
  });
});

Deno.test("private gate journal replaces a closed verdict with an earlier proven canonical run", async () => {
  await withJournal(async ({ makeStore }) => {
    const store = makeStore();
    const initial = await rowFor();
    assert.deepEqual(await store.write(null, initial), APPLIED);
    const sent = {
      ...initial,
      sends: [{ passId: "lost", at: 20, runId: null }],
    };
    assert.deepEqual(
      await store.write(await revision(store, initial), sent),
      APPLIED,
    );
    const later = { id: 24, runNumber: 12, attempt: 1 };
    const closed = {
      ...sent,
      canonical: later,
      unproven: { reason: "run_cancelled", at: 30 },
    } as const;
    assert.deepEqual(
      await store.write(await revision(store, sent), closed),
      APPLIED,
    );
    const earlier = { id: 25, runNumber: 11, attempt: 1 };
    const received = {
      ...sent,
      canonical: earlier,
      duplicates: [later.id],
      receipt: {
        version: 1,
        request: initial.request,
        run: earlier,
        outcome: "failed",
        jobs: [{
          id: 55,
          name: "validate",
          runnerId: 7,
          conclusion: "failure",
        }],
        url: privateGateRunUrl(initial.request, earlier),
      },
    } as const;
    assert.deepEqual(
      await store.write(await revision(store, closed), received),
      APPLIED,
    );
    await revision(makeStore(), received);
  });
});
