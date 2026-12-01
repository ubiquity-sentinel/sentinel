import assert from "node:assert/strict";
import { asGitSha, type GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateEnrollmentV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  type PrivateGatePlanV1,
  privateGateRef,
  privateGateRequestForGeneration,
  type PrivateGateRequestV1,
  type PrivateGateRunV1,
  type PrivateGateStateV1,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import type { FetchLikeV1 } from "../../src/github/http.ts";
import { createPrivateGateRestV1 } from "../../src/github/private-gate-rest.ts";
import { createPrivateGateController } from "../../src/host/private-gate-controller.ts";
import { REVIEW_BOUND_MS } from "../../src/repair/loop-bounds.ts";
import {
  candidateAddress,
  candidateOwnsLane,
  candidatePath,
} from "../../src/state/private-gate-candidate-index.ts";
import {
  GitPrivateGateStore,
  PRIVATE_GATE_STATE_REF,
} from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import { parseStateTreeListing } from "../../src/state/state-repair-tier-layout.ts";
import { fixtureGit } from "../host/backup-ci-test-repo.ts";
import { makeRig, type RigV1 } from "../repair/loop-rig.ts";
import { REPO, SHA1, SHA3, T0 } from "../state/helpers.ts";

const sha = (value: string) => value.repeat(40) as GitSha;
export const TARGET = { fullName: REPO.owner + "/" + REPO.name, id: 71 };
const GATE = { fullName: "example/ci-gate", id: 72 };
const ROOT = sha("a");
const BASE_TREE = sha("b");
const SOURCE_COMMIT = sha("c");
const BASE_COMMIT = sha("d");
const GITHUB_TREE = sha("e");
const WORKFLOW_TREE = sha("f");
const DEFAULT_TIP = { branch: "bootstrap", commit: sha("1") };
const APP = { id: 4, login: "fixture[bot]", appId: 5 };
const OLD = { id: 43, file: "prior.yml", blob: sha("2") };
const NEW = { id: 44, file: "current.yml", blob: sha("3") };
const WORKFLOW_DIR = ".github/workflows/";
const STARTED = new Date(T0).toISOString();
const COMPLETED = new Date(T0 + 60_000).toISOString();

type Request = PrivateGateRequestV1<PrivateGateExecutionBindingV1>;
type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type RequestKind = "candidate" | "base";
type Workflow = typeof OLD;
export type RunPhase =
  | "queued"
  | "in_progress"
  | "success"
  | "failure"
  | "cancelled";
export type SavedState =
  | "unsent"
  | "one issued"
  | "two issued"
  | "acknowledged"
  | "listed"
  | "earlier unproven";

interface ProviderRun extends PrivateGateRunV1 {
  request: Request;
  phase: RunPhase;
  hideFromListing?: true;
  listedAttempt?: number;
  unreadable?: "direct" | "attempt";
  directHeadRepository?: typeof TARGET | null;
}

interface FixtureOptions {
  admission?: "drain" | "open";
  changedWorkflow?: boolean;
  live?: PrivateGateSubjectV1;
}

function repository(identity: typeof TARGET, branch: string) {
  return {
    id: identity.id,
    full_name: identity.fullName,
    private: true,
    visibility: "private",
    default_branch: branch,
  };
}

function workflowEnrollment(workflow: Workflow): PrivateGateEnrollmentV1 {
  return {
    target: TARGET,
    gate: GATE,
    workflowPath: WORKFLOW_DIR + workflow.file,
    workflowBlob: workflow.blob,
    event: "workflow_dispatch",
    dispatchCoversPullRequest: true,
    expectedJobs: ["validate"],
    ciPaths: [],
  };
}

function workflowTree(path: string) {
  const tree = path === GITHUB_TREE
    ? [{ path: "workflows", sha: WORKFLOW_TREE, type: "tree", mode: "040000" }]
    : path === WORKFLOW_TREE
    ? [OLD, NEW].map(({ file, blob }) => ({
      path: file,
      sha: blob,
      type: "blob",
      mode: "100644",
    }))
    : [{ path: ".github", sha: GITHUB_TREE, type: "tree", mode: "040000" }];
  return { sha: path, truncated: false, tree };
}

function runWire(run: ProviderRun) {
  const waiting = run.phase === "queued" || run.phase === "in_progress";
  return {
    id: run.id,
    run_number: run.runNumber,
    run_attempt: run.attempt,
    created_at: STARTED,
    status: waiting ? run.phase : "completed",
    conclusion: waiting ? null : run.phase,
    head_sha: run.request.commit,
    head_commit: { id: run.request.commit },
    head_branch: run.request.ref,
    repository: repository(GATE, DEFAULT_TIP.branch),
    head_repository: repository(GATE, DEFAULT_TIP.branch),
    workflow_id: run.request.binding.workflowId,
    path: run.request.binding.workflowPath,
    event: "workflow_dispatch",
  };
}

function jobsWire(run: ProviderRun) {
  if (run.phase === "cancelled") return { total_count: 0, jobs: [] };
  return {
    total_count: 1,
    jobs: [{
      id: run.id + 10_000,
      name: "validate",
      run_id: run.id,
      run_attempt: run.attempt,
      head_branch: run.request.ref,
      head_sha: run.request.commit,
      status: "completed",
      conclusion: run.phase,
      runner_id: 7,
      started_at: STARTED,
      completed_at: COMPLETED,
      steps: [{
        name: "Validate",
        status: "completed",
        conclusion: run.phase,
        started_at: STARTED,
        completed_at: COMPLETED,
      }],
    }],
  };
}

/** Use the actual REST client and journal. Only Git staging and provider I/O are fake. */
export function gateLivenessFixture(rig: RigV1, options: FixtureOptions = {}) {
  const currentWorkflow = options.changedWorkflow ? NEW : OLD;
  const enrollment = {
    ...workflowEnrollment(currentWorkflow),
    admission: options.admission ?? "open",
  } satisfies PrivateGateEnrollmentV1;
  const store = new GitPrivateGateStore({
    scratchDir: rig.ctx.tmp + "/gate",
    remoteUrl: rig.ctx.remoteUrl,
  });
  const staged = new Map<string, Request>();
  const runs = new Map<number, ProviderRun>();
  const comments = new Map<number, object>();
  const effects: string[] = [];
  const posts: string[] = [];
  const runObservations: { id: number; attempt: number; phase: RunPhase }[] =
    [];
  let runNumber = 0;
  let passNumber = 0;
  let refuseDefaultTip = false;

  const addRun = (request: Request, phase: RunPhase): ProviderRun => {
    const run = {
      request,
      phase,
      id: 1000 + ++runNumber,
      runNumber,
      attempt: 1,
    };
    runs.set(run.id, run);
    return run;
  };

  const providerResponse = (...[address, init]: Parameters<FetchLikeV1>) => {
    const url = new URL(address);
    assert.equal(url.origin, "https://api.github.com");
    const [, , owner, name, ...parts] = url.pathname.split("/");
    const repo = owner + "/" + name;
    const target = repo === TARGET.fullName;
    assert(target || repo === GATE.fullName);
    const namespace = parts.join("/");
    const method = init?.method;
    effects.push(method + " " + repo + "/" + namespace);
    const response = (value: unknown) => Response.json(value);
    const notFound = () => Response.json({}, { status: 404 });
    if (!namespace) {
      return response(
        target
          ? repository(TARGET, "development")
          : repository(GATE, "bootstrap"),
      );
    }
    if (namespace.startsWith("git/commits/")) {
      const commit = parts[2];
      const tree = target || commit === BASE_COMMIT ? BASE_TREE : ROOT;
      return response({ sha: commit, parents: [], tree: { sha: tree } });
    }
    if (namespace.startsWith("git/trees/")) {
      return response(workflowTree(parts[2]));
    }
    if (namespace.startsWith("git/ref/heads/")) {
      const branch = parts.slice(3).join("/");
      if (branch === DEFAULT_TIP.branch) {
        if (refuseDefaultTip) return Response.json({}, { status: 503 });
        return response({
          ref: "refs/heads/" + branch,
          object: { type: "commit", sha: DEFAULT_TIP.commit },
        });
      }
      const request = staged.get(branch);
      return request === undefined ? notFound() : response({
        ref: "refs/heads/" + branch,
        object: { type: "commit", sha: request.commit },
      });
    }
    if (parts[0] === "pulls" && target && options.live !== undefined) {
      const { pullNumber, base, baseRef, head, headRef } = options.live;
      const repo = repository(TARGET, "development");
      return response({
        number: pullNumber,
        state: "open",
        draft: false,
        base: { sha: base, ref: baseRef, repo },
        head: { sha: head, ref: headRef, repo },
      });
    }
    if (namespace === "actions/runs") {
      assert.equal(url.searchParams.get("event"), "workflow_dispatch");
      const listed = [...runs.values()].filter(({ request, hideFromListing }) =>
        hideFromListing !== true &&
        request.ref === url.searchParams.get("branch")
      );
      return response({
        total_count: listed.length,
        workflow_runs: listed.map((run) =>
          runWire({ ...run, attempt: run.listedAttempt ?? run.attempt })
        ),
      });
    }
    if (namespace.startsWith("actions/workflows/")) {
      const workflow = [OLD, NEW].find(({ id, file }) =>
        parts[2] === String(id) || parts[2] === file
      );
      if (workflow === undefined) return notFound();
      if (parts[3] === "dispatches" && method === "POST") {
        const ref = JSON.parse(init?.body ?? "{}").ref;
        const request = staged.get(ref);
        assert(request?.binding.workflowId === workflow.id);
        posts.push(ref);
        return response({ workflow_run_id: addRun(request, "queued").id });
      }
      return response({
        id: workflow.id,
        path: WORKFLOW_DIR + workflow.file,
        state: workflow === currentWorkflow ? "active" : "disabled_manually",
      });
    }
    if (namespace.startsWith("actions/runs/")) {
      const run = runs.get(Number(parts[2]));
      if (run === undefined) return notFound();
      const read = parts[3] === "attempts" ? "attempt" : "direct";
      if (run.unreadable === read) return Response.json({}, { status: 503 });
      if (parts[3] === "attempts" && Number(parts[4]) !== run.attempt) {
        return notFound();
      }
      const { id, attempt, phase } = run;
      if (parts[5] !== "jobs") runObservations.push({ id, attempt, phase });
      if (read === "direct" && run.directHeadRepository !== undefined) {
        return response({
          ...runWire(run),
          head_repository: run.directHeadRepository === null
            ? null
            : repository(run.directHeadRepository, "development"),
        });
      }
      return response(parts[5] === "jobs" ? jobsWire(run) : runWire(run));
    }
    if (namespace.startsWith("actions/jobs/")) return notFound();
    if (target && parts[0] === "issues" && parts[2] === "comments") {
      if (method === "GET") return response([...comments.values()]);
      assert.equal(method, "POST");
      const { body } = JSON.parse(init?.body ?? "{}");
      const id = 100 + comments.size;
      const written = {
        id,
        body,
        issue_url: "https://api.github.com/repos/" + TARGET.fullName +
          "/issues/" + parts[1],
        user: { id: APP.id, login: APP.login, type: "Bot" },
        performed_via_github_app: { id: APP.appId },
      };
      comments.set(id, written);
      return Response.json(written, { status: 201 });
    }
    if (target && namespace.startsWith("issues/comments/")) {
      assert.equal(method, "PATCH");
      const id = Number(parts[2]);
      const existing = comments.get(id);
      if (existing === undefined) return notFound();
      const { body } = JSON.parse(init?.body ?? "{}");
      const edited = { ...existing, body };
      comments.set(id, edited);
      return response(edited);
    }
    assert.fail("Unexpected fixture provider request " + namespace);
  };
  const fetch: FetchLikeV1 = (...args) =>
    Promise.resolve(providerResponse(...args));
  const remote = createPrivateGateRestV1({
    fetch,
    tokenFor: (repo) =>
      repo.id === TARGET.id ? "fixture-target" : "fixture-gate",
    appAuthor: APP,
  });

  const prepare = async (
    subject: PrivateGateSubjectV1,
    kind: RequestKind,
    workflow: Workflow,
  ): Promise<PrivateGatePlanV1> => {
    const spec = workflowEnrollment(workflow);
    const workflowBinding = {
      target: TARGET,
      gate: GATE,
      workflowId: workflow.id,
      workflowPath: spec.workflowPath,
      workflowBlob: spec.workflowBlob,
      expectedJobs: ["validate"],
      event: "workflow_dispatch" as const,
    };
    const binding: PrivateGateExecutionBindingV1 = kind === "candidate"
      ? { ...workflowBinding, ...subject, tree: ROOT }
      : {
        ...workflowBinding,
        kind: "base",
        tree: BASE_TREE,
        base: subject.base,
        baseRef: subject.baseRef,
      };
    const key = await privateGateKey(binding);
    return {
      request: {
        version: 1,
        key,
        ref: privateGateRef(key),
        binding,
        commit: kind === "candidate" ? SOURCE_COMMIT : BASE_COMMIT,
      },
      defaultTip: DEFAULT_TIP,
      ...(kind === "base" ? { subject } : {}),
    };
  };

  const read = async (request: Request) => {
    const result = await store.read(request.key);
    assert(
      result.ok && result.value.value !== null,
      "missing journal " + request.ref,
    );
    return result.value;
  };

  const requestPath = (request: Request) => `v1/requests/${request.key}.json`;
  const revision = async (request: Request) =>
    asGitSha(
      await fixtureGit(rig.ctx.bare, [
        "rev-parse",
        `${PRIVATE_GATE_STATE_REF}:${requestPath(request)}`,
      ]),
    );

  // A cohort shares one exact Git readback. Check candidate aliases against
  // their primary row's blob as the production reader does.
  const snapshot = async () => {
    const tip = await fixtureGit(rig.ctx.bare, [
      "rev-parse",
      PRIVATE_GATE_STATE_REF,
    ]);
    const listed = parseStateTreeListing(
      await fixtureGit(rig.ctx.bare, [
        "ls-tree",
        "-r",
        tip,
        "--",
        "v1/requests",
        "v1/candidates",
      ]),
    );
    assert(listed.ok);
    const entries = new Map(listed.value.map(({ path, sha }) => [path, sha]));
    const ids = [...new Set(entries.values())];
    const batch = await new DenoGitRunner(rig.ctx.tmp).runGit(
      ["cat-file", "--batch=%(objectname) %(objecttype)"],
      {
        cwd: rig.ctx.bare,
        stdin: new TextEncoder().encode(ids.join("\n") + "\n"),
      },
    );
    assert(batch.ok, batch.stderr);
    const lines = batch.stdout.split("\n");
    const rows = new Map(ids.map((id, index) => {
      // Canonical JSON has one line and a trailing newline; Git adds an
      // object header and one framing newline.
      assert.equal(lines[index * 3], id + " blob");
      return [id, JSON.parse(lines[index * 3 + 1]) as GateState];
    }));
    const read = (request: Request) => {
      const revision = entries.get(requestPath(request));
      const value = revision === undefined ? undefined : rows.get(revision);
      assert(
        revision && value && value.request.key === request.key,
        request.ref,
      );
      return { revision, value };
    };
    const ownerKey = async (baseRef: string) => {
      const alias = entries.get(await candidatePath(TARGET.id, baseRef));
      if (alias === undefined) return null;
      const value = rows.get(alias);
      assert(value && candidateAddress(value, TARGET.id, baseRef));
      assert.equal(alias, read(value.request).revision);
      return candidateOwnsLane(value) ? value.request.key : null;
    };
    return { read, ownerKey };
  };

  const seed = async (
    subject: PrivateGateSubjectV1,
    kind: RequestKind,
    state: SavedState,
    phase: RunPhase = "success",
  ) => {
    const { request } = await prepare(subject, kind, OLD);
    const requestedAt = rig.clock.now() - REVIEW_BOUND_MS * 3;
    const initialize = (request: Request): GateState => ({
      version: 1,
      request,
      requestedAt,
      sends: [],
      canonical: null,
      duplicates: [],
      receipt: null,
      ...(kind === "base" ? { attributionWorkId: subject.workId } : {}),
    });
    const write = async (state: GateState, previous: GitSha | null) => {
      assert.deepEqual(await store.write(previous, state), portOk("applied"));
    };
    const first = initialize(request);
    await write(first, null);
    if (state === "unsent") return { request, run: undefined };
    staged.set(request.ref, request);
    const run = state === "acknowledged" || state === "listed"
      ? addRun(request, phase)
      : undefined;
    const sent: GateState = {
      ...first,
      sends: [{
        passId: "first issued",
        at: requestedAt,
        runId: state === "acknowledged" ? run!.id : null,
      }],
    };
    await write(sent, await revision(request));
    if (state === "two issued" || state === "earlier unproven") {
      const twice: GateState = {
        ...sent,
        sends: [...sent.sends, {
          passId: "second issued",
          at: requestedAt + REVIEW_BOUND_MS,
          runId: null,
        }],
      };
      await write(twice, await revision(request));
      if (state === "earlier unproven") {
        await write({
          ...twice,
          unproven: {
            at: requestedAt + REVIEW_BOUND_MS * 2,
            reason: "dispatch_unobservable",
          },
        }, await revision(request));
        const later = await privateGateRequestForGeneration(request, 1);
        await write(initialize(later), null);
        return { request: later, run: undefined, earlier: request };
      }
    }
    return { request, run };
  };

  const controller = () =>
    createPrivateGateController({
      enrollment,
      remote,
      store,
      clock: rig.clock,
      pass: { id: "pass-" + ++passNumber, startedAt: rig.clock.now() },
      validate: (subject) =>
        Promise.resolve(
          options.live === undefined ||
            (subject.base === options.live.base &&
              subject.head === options.live.head &&
              subject.taskDigest === options.live.taskDigest)
            ? portOk(undefined)
            : portError("conflict", "fixture source changed"),
        ),
      git: {
        prepare: async (_enrollment, subject, _workflowId, kind) =>
          portOk(await prepare(subject, kind ?? "candidate", currentWorkflow)),
        stage: async (_enrollment, plan, guard) => {
          const admitted = await guard();
          if (!admitted.ok) return admitted;
          effects.push("stage " + plan.request.ref);
          staged.set(plan.request.ref, plan.request);
          return admitted;
        },
      },
    });

  const entry = () => {
    Object.defineProperty(rig.github, "privateGate", {
      value: controller(),
      configurable: true,
    });
    return rig.entry();
  };

  return {
    entry,
    seed,
    addRun,
    read,
    snapshot,
    controller,
    prepare: (subject: PrivateGateSubjectV1, kind: RequestKind = "candidate") =>
      prepare(subject, kind, currentWorkflow),
    store,
    posts,
    effects,
    runObservations,
    refuseDefaultTip: () => {
      refuseDefaultTip = true;
    },
  };
}

type SettlementCase =
  | "contradicted listing"
  | "direct read unavailable"
  | "malformed direct read"
  | "exact attempt unavailable"
  | "acknowledgement for another ref"
  | "acknowledgement for a fork head";

export async function checkHistoricalGateSettlement(scenario: SettlementCase) {
  const rig = await makeRig("gate-run-settlement");
  try {
    const gate = gateLivenessFixture(rig, { admission: "drain" });
    const subject: PrivateGateSubjectV1 = {
      workId: "fixture-work",
      issueNumber: 8,
      pullNumber: 9,
      base: SHA1,
      baseRef: "development",
      head: SHA3,
      headRef: "fixture/repair",
      taskDigest: "12".repeat(32),
    };
    const { request, run } = await gate.seed(
      subject,
      "candidate",
      "acknowledged",
    );
    assert(run);
    const settle = () =>
      gate.controller().settleTarget({
        deadline: rig.clock.now() + REVIEW_BOUND_MS,
        recoverySubject: () => assert.fail("drain tried to recover a dispatch"),
      });
    const expected = { id: run.id, runNumber: run.runNumber, attempt: 1 };
    const unrelatedAck = scenario === "acknowledgement for another ref" ||
      scenario === "acknowledgement for a fork head";
    let initial = null;
    if (scenario === "contradicted listing") {
      run.listedAttempt = 2;
    } else if (scenario === "direct read unavailable") {
      run.unreadable = "direct";
    } else if (scenario === "malformed direct read") {
      run.directHeadRepository = null;
    } else if (scenario === "exact attempt unavailable") {
      run.phase = "queued";
      assert.deepEqual(await settle(), portOk([]));
      initial = { ...expected };
      run.phase = "success";
      run.attempt = 2;
      expected.attempt = run.attempt;
      run.unreadable = "attempt";
    } else {
      if (scenario === "acknowledgement for another ref") {
        run.request = { ...request, ref: "fixture/unrelated" };
      } else {
        run.directHeadRepository = TARGET;
        run.hideFromListing = true;
      }
      const listed = gate.addRun(request, "success");
      expected.id = listed.id;
      expected.runNumber = listed.runNumber;
    }

    const first = await settle();
    const afterFirst = (await gate.read(request)).value;
    const firstPassEffects = gate.effects.length;
    assert(afterFirst);
    if (unrelatedAck) {
      assert.deepEqual(first, portOk([]));
    } else {
      delete run.listedAttempt;
      delete run.unreadable;
      delete run.directHeadRepository;
      rig.clock.advance(REVIEW_BOUND_MS);
      assert.deepEqual(await settle(), portOk([]));
      assert.deepEqual(first, portOk([request.key]));
      assert.deepEqual(afterFirst.canonical, initial);
      assert.equal(afterFirst.receipt, null);
      const retriedPath = scenario === "exact attempt unavailable"
        ? `/actions/runs/${run.id}/attempts/${run.attempt}`
        : `/actions/runs/${run.id}`;
      assert(
        gate.effects.slice(firstPassEffects).some((effect) =>
          effect.endsWith(retriedPath)
        ),
      );
    }

    const { value } = await gate.read(request);
    assert(value);
    assert.deepEqual(value.canonical, expected);
    assert.deepEqual(value.receipt?.run, expected);
    assert.equal(value.receipt?.outcome, "passed");
    assert.deepEqual(value.sends, afterFirst.sends);
    assert.equal(value.sends.length, 1);
    assert.equal(value.sends[0].runId, run.id);
    assert.deepEqual(gate.posts, []);
    assert.deepEqual(
      await gate.store.readCandidate(TARGET.id, subject.baseRef),
      portOk({ value: null, revision: null }),
    );
  } finally {
    await rig.ctx.cleanup();
  }
}
