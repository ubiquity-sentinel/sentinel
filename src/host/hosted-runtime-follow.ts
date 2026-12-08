import type { HttpTransportV1 } from "../github/http.ts";
import { HOSTED_CONTROLLER_DEPLOYMENT } from "../contracts/hosted-controller-deployment.ts";
import {
  activeSupervisorRuns,
  FOLLOW_DEVELOPMENT_REF,
  FOLLOW_LAUNCHER_REF,
  FOLLOW_REPOSITORY,
  FOLLOW_SCAN_RETRY,
  FOLLOW_STATE_REF,
  FollowError,
  HostedRuntimeFollowApi,
  positive,
  record,
  sha,
} from "./hosted-runtime-follow-api.ts";
import {
  FOLLOW_REQUIRED_CHECK,
  type FollowCiProof,
  readFollowCi,
  recheckFollowCi,
} from "./hosted-runtime-follow-ci.ts";
import {
  type FollowExecution,
  readFollowState,
} from "./hosted-runtime-follow-state.ts";
import { matrixWaveOpen } from "./hosted-runtime-follow-matrix.ts";

/** A successful ref mutation can reach the read replica a few seconds late. */
const FOLLOW_READBACK_ATTEMPTS = 6;
const FOLLOW_READBACK_PAUSE_MS = 5_000;

export interface HostedRuntimeFollowJournal {
  observedDevelopmentSha: string | null;
  previousLauncherSha: string | null;
  installedRevision: string | null;
  candidateSha: string | null;
  ciRunId: number | null;
  ciAttempt: number | null;
  checkName: string;
  decision: "advanced" | "unchanged" | "dry_run" | "deferred" | "failed";
  reason: string;
  /** Set only when a completed recorded execution no longer blocks the follow. */
  staleExecution?: { runId: number; runAttempt: number };
}

export interface HostedRuntimeFollowResult {
  journal: HostedRuntimeFollowJournal;
  launcherSha: string | null;
  safeToDispatch: boolean;
  exitCode: number;
}

export interface HostedRuntimeFollowDeps {
  http: HttpTransportV1;
  token: string;
  /** Only the exact repository-variable value `on` permits a write. */
  flag?: string;
  log?: (journal: HostedRuntimeFollowJournal) => void;
  maxDepth?: number;
  deadlineMs?: number;
  maxPages?: number;
  /** Injected clock for the matrix-wave age bound; defaults to Date.now. */
  clock?: { now(): number };
  /** Pause before a bounded read or listing retry; injected in tests. */
  pause?: (ms: number) => Promise<void>;
}

/** The follow step has no state writer, App identity, model or promotion port. */
export async function runHostedRuntimeFollow(
  deps: HostedRuntimeFollowDeps,
): Promise<HostedRuntimeFollowResult> {
  const journal: HostedRuntimeFollowJournal = {
    observedDevelopmentSha: null,
    previousLauncherSha: null,
    installedRevision: null,
    candidateSha: null,
    ciRunId: null,
    ciAttempt: null,
    checkName: FOLLOW_REQUIRED_CHECK,
    decision: "deferred",
    reason: "not_observed",
  };
  const api = new HostedRuntimeFollowApi(
    deps.http,
    deps.token,
    deps.deadlineMs,
    deps.maxPages,
    deps.pause,
    FOLLOW_SCAN_RETRY,
  );
  let launcherSha: string | null = null;
  let safeToDispatch = false;
  let writeSubmitted = false;
  try {
    if (deps.token === "") throw new FollowError("missing_token");
    const repository = record(await api.get(""));
    if (
      repository.full_name !== FOLLOW_REPOSITORY ||
      typeof repository.node_id !== "string" || repository.node_id.length === 0
    ) {
      throw new FollowError("repository_identity_mismatch");
    }
    const repositoryId = positive(repository.id);
    journal.observedDevelopmentSha = await api.ref(FOLLOW_DEVELOPMENT_REF);
    journal.previousLauncherSha = await api.ref(FOLLOW_LAUNCHER_REF);
    launcherSha = journal.previousLauncherSha;
    safeToDispatch = true;
    const state = await readFollowState(api);
    journal.installedRevision = state.installedRevision;
    if (state.executionInFlight) {
      if (
        state.execution === null ||
        !await completedExecutionRun(api, state.execution)
      ) throw new FollowError("execution_in_flight");
      journal.staleExecution = {
        runId: state.execution.runId,
        runAttempt: state.execution.runAttempt,
      };
    }
    if (
      await matrixWaveOpen(
        api,
        state.installedRevision,
        (deps.clock ?? { now: () => Date.now() }).now(),
      )
    ) throw new FollowError("matrix_wave_in_flight");
    if (state.installationUnresolved) {
      throw new FollowError("installation_unresolved");
    }
    if ((await activeSupervisorRuns(api)).length > 0) {
      throw new FollowError("supervisor_in_flight");
    }
    const chain = await firstParentChain(
      api,
      journal.observedDevelopmentSha,
      launcherSha,
      deps.maxDepth ?? 400,
    );
    let selected: FollowCiProof | null = null;
    // A candidate whose workflow files differ from the launcher's needs a
    // workflow-capable owner push: skip it (an older candidate may still
    // qualify) and defer, never attempt a ref write GitHub refuses.
    let launcherWorkflows: string | null | undefined;
    let workflowChanged = false;
    for (const candidate of chain) {
      if (candidate === launcherSha || state.failedRevisions.has(candidate)) {
        continue;
      }
      const proof = await readFollowCi(api, candidate, repositoryId);
      if (
        proof === null ||
        !await api.ancestor(state.installedRevision, candidate)
      ) continue;
      if (launcherWorkflows === undefined) {
        launcherWorkflows = await api.workflowsTree(launcherSha);
      }
      if (await api.workflowsTree(candidate) !== launcherWorkflows) {
        workflowChanged = true;
        continue;
      }
      journal.candidateSha = candidate;
      journal.ciRunId = proof.runId;
      journal.ciAttempt = proof.attempt;
      selected = proof;
      break;
    }
    if (selected === null) {
      const current = journal.observedDevelopmentSha === launcherSha;
      journal.decision = current ? "unchanged" : "deferred";
      journal.reason = current
        ? "launcher_current"
        : workflowChanged
        ? "workflow_change_needs_owner_advance"
        : "no_eligible_candidate";
    } else if (deps.flag !== "on") {
      journal.decision = "dry_run";
      journal.reason = "auto_follow_off";
    } else {
      const candidate = journal.candidateSha!;
      // Recheck the latest attempt, every head and active execution immediately
      // before the single expected-old-SHA, non-force mutation. No write retry.
      const proof = await recheckFollowCi(
        api,
        candidate,
        repositoryId,
        selected,
      );
      if (
        proof === null || proof.jobIds.join(",") !== selected.jobIds.join(",")
      ) throw new FollowError("ci_changed");
      if ((await activeSupervisorRuns(api)).length > 0) {
        throw new FollowError("supervisor_in_flight");
      }
      if (
        await api.ref(FOLLOW_DEVELOPMENT_REF) !==
          journal.observedDevelopmentSha ||
        await api.ref(FOLLOW_STATE_REF) !== state.head ||
        await api.ref(FOLLOW_LAUNCHER_REF) !== launcherSha
      ) throw new FollowError("heads_changed");
      writeSubmitted = true;
      await api.advance(repository.node_id, launcherSha, candidate);
      launcherSha = candidate;
      safeToDispatch = false;
      let observed = launcherSha;
      for (let attempt = 1; attempt <= FOLLOW_READBACK_ATTEMPTS; attempt++) {
        observed = await api.ref(FOLLOW_LAUNCHER_REF);
        if (observed === candidate) break;
        if (attempt < FOLLOW_READBACK_ATTEMPTS) {
          await (deps.pause ??
            ((ms: number) =>
              new Promise<void>((resolve) => setTimeout(resolve, ms))))(
              FOLLOW_READBACK_PAUSE_MS,
            );
        }
      }
      if (observed !== candidate) throw new FollowError("readback_mismatch");
      safeToDispatch = true;
      journal.decision = "advanced";
      journal.reason = "ci_green_descendant";
    }
  } catch (error) {
    journal.reason = error instanceof FollowError
      ? error.reason
      : "follow_unavailable";
    journal.decision = writeSubmitted && journal.reason !== "ref_conflict"
      ? "failed"
      : "deferred";
    if (writeSubmitted) {
      safeToDispatch = false;
      if (journal.reason === "ref_conflict") {
        try {
          safeToDispatch = await api.ref(FOLLOW_LAUNCHER_REF) === launcherSha;
        } catch {
          // Preserve the original conflict and refuse unverified dispatch.
        }
      }
    }
  } finally {
    api.dispose();
  }
  (deps.log ?? ((line) => console.log(JSON.stringify(line))))(journal);
  return {
    journal,
    launcherSha,
    safeToDispatch,
    exitCode: journal.decision === "failed" ? 1 : 0,
  };
}

/**
 * True only for the exact recorded run: it must still exist, be completed at
 * the recorded attempt, dispatch from the recorded launcher SHA and be the
 * supervisor workflow. Anything else keeps today's refusal (fail closed).
 */
async function completedExecutionRun(
  api: HostedRuntimeFollowApi,
  execution: FollowExecution,
): Promise<boolean> {
  let run: Record<string, unknown>;
  try {
    run = record(await api.get(`/actions/runs/${execution.runId}`));
  } catch {
    return false;
  }
  return run.id === execution.runId &&
    run.status === "completed" &&
    run.run_attempt === execution.runAttempt &&
    run.head_sha === execution.launcherSha &&
    run.path === HOSTED_CONTROLLER_DEPLOYMENT.supervisorWorkflowPath;
}

/**
 * The captured chain is a total ancestry order; its first green member is
 * maximal. It ends at the launcher, or at the last first-parent commit that
 * still descends from it: an integration merge can carry the launcher as a
 * later parent, and an exact first-parent hit would then never arrive.
 */
async function firstParentChain(
  api: HostedRuntimeFollowApi,
  development: string,
  launcher: string,
  maxDepth: number,
): Promise<string[]> {
  if (!await api.ancestor(launcher, development)) {
    throw new FollowError("launcher_diverged");
  }
  const chain = [development];
  const seen = new Set(chain);
  for (let depth = 0; chain[chain.length - 1] !== launcher; depth++) {
    if (depth >= maxDepth) throw new FollowError("first_parent_depth_limit");
    const current = chain[chain.length - 1];
    const commit = record(await api.get(`/commits/${current}`));
    if (commit.sha !== current || !Array.isArray(commit.parents)) {
      throw new FollowError("commit_identity_mismatch");
    }
    if (commit.parents.length === 0) throw new FollowError("launcher_diverged");
    const parent = sha(record(commit.parents[0]).sha);
    if (seen.has(parent)) throw new FollowError("commit_cycle");
    if (parent !== launcher && !await api.ancestor(launcher, parent)) break;
    seen.add(parent);
    chain.push(parent);
  }
  return chain;
}
