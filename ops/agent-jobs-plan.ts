/**
 * EXPERIMENTAL manual agent-job lane: the `plan` step.
 *
 * An operator hands Sentinel a list of coding jobs (repository, base branch,
 * prompt). This step checks the request's shape and packs the jobs into
 * Actions cells, each running `agentsPerCell` agents side by side. It reads no
 * credential, starts no model and writes no authoritative state; the lane
 * never touches repair accounting.
 *
 * Packing uses width before depth: every job gets its own runner until the
 * cell budget is spent, and only then do cells take a second, third... agent.
 * A cell holds jobs of one repository owner and runner kind. The separate
 * publisher mints an App token for the cell's admitted repositories.
 *
 * The only bounds are platform facts: a matrix holds 256 jobs and a hosted
 * job ends after six hours.
 */

import {
  isBoundedTaskText,
  MAX_REVIEW_TASK_BODY,
} from "../src/contracts/review-task-acceptance.ts";
import {
  agentJobsUseStagedBaseV1,
  type HostedControllerProfileV1,
  PUBLIC_CONTROLLER_PROFILE,
} from "../src/contracts/hosted-controller-deployment.ts";

/** GitHub's matrix size limit. */
export const AGENT_JOBS_MAX_CELLS = 256;
/** The Free plan's concurrent-job limit; more cells would only queue. */
export const AGENT_JOBS_DEFAULT_CELLS = 20;
export const AGENT_JOBS_DEFAULT_AGENTS_PER_CELL = 4;
/** GitHub ends a hosted job at 360 minutes. */
export const AGENT_JOBS_CELL_TIMEOUT_MINUTES = 360;
/** Agent time inside that: the rest is toolchain install and upload. */
export const AGENT_JOBS_MAX_MINUTES = 350;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,199}$/;
// A gateway model id: plain segments, optionally namespaced with single
// slashes (`vendor/model`). The id is only ever passed as one argument.
const MODEL_PATTERN =
  /^(?=.{1,96}$)[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

// Effort values advertised in the gateway's Codex model catalog.
const AGENT_JOB_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;
export type AgentJobReasoningEffort =
  typeof AGENT_JOB_REASONING_EFFORTS[number];

/**
 * Hosted runner kinds a job may ask for, and the `runs-on` label of each.
 * The default stays the x64 Linux runner every job used before this field.
 */
export const AGENT_JOB_RUNNERS = {
  "linux-x64": "ubuntu-latest",
  "linux-arm64": "ubuntu-24.04-arm",
  // A newer image whose packages (Clang 21, Boost 1.90) build current C++
  // trees without compiling a toolchain first.
  "linux-arm64-26": "ubuntu-26.04-arm",
  "macos-arm64": "macos-latest",
} as const;
export type AgentJobRunner = keyof typeof AGENT_JOB_RUNNERS;

/** One validated coding job; one job is one agent. */
export interface AgentJobV1 {
  id: string;
  repository: string;
  /** Base branch; `null` means the repository default branch. */
  base: string | null;
  /** Exact Git object resolved by the hosted planner. Never a request field. */
  baseSha?: string;
  prompt: string;
  /** Host commands run in the checkout before the model starts. */
  setup: string[];
  minutes: number;
  /** Gateway model override; `null` keeps the workflow's model. */
  model: string | null;
  /** Codex effort. Older serialized plans may omit it. */
  reasoningEffort?: AgentJobReasoningEffort;
  /** Open a draft pull request for the pushed branch. */
  pr: boolean;
  /** Run native code review unless the operator explicitly opts out. */
  review?: boolean;
  /** Hosted runner kind the agent runs on. */
  runner: AgentJobRunner;
}

export interface AgentJobsCellV1 {
  cellId: string;
  owner: string;
  /** Comma-separated repository names for the App token mint. */
  repositories: string;
  /** `runs-on` label; every job of a cell asked for this runner kind. */
  runner: string;
  timeoutMinutes: number;
  jobs: AgentJobV1[];
}

export interface AgentJobsPlanV1 {
  schema: "sentinel.agent-jobs.plan/v1";
  /** First admission time used by the hosted review deadline. */
  createdAtMs?: number;
  /**
   * A workflow_dispatch request whose sender was verified as a User with
   * write access to this deployment. It is set by the planner, never by a
   * request document, and lets the publisher carry the operator's provenance
   * through the same CI-executable-path gate as a trusted issue author.
   */
  trustedOperator?: boolean;
  cells: AgentJobsCellV1[];
}

/** Publication provenance of one planned cell: trusted only for a verified operator. */
export function agentJobPlanTrust(
  plan: Pick<AgentJobsPlanV1, "trustedOperator">,
): "trusted" | "unavailable" {
  return plan.trustedOperator === true ? "trusted" : "unavailable";
}

function fail(message: string): never {
  throw new Error(`agent jobs request refused: ${message}`);
}

export function resolveAgentJobReasoningEffort(
  value: unknown,
  jobId: string,
): AgentJobReasoningEffort {
  if (value === undefined) return "max";
  const effort = AGENT_JOB_REASONING_EFFORTS.find((allowed) =>
    allowed === value
  );
  if (effort === undefined) {
    fail(
      `job ${jobId}: reasoningEffort must be one of ${
        AGENT_JOB_REASONING_EFFORTS.join(", ")
      }`,
    );
  }
  return effort;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestBody(request: unknown): Record<string, unknown> & {
  jobs: unknown[];
} {
  const body = Array.isArray(request) ? { jobs: request } : request;
  if (!record(body) || !Array.isArray(body.jobs)) {
    fail('expected {"jobs":[...]} with at least one job');
  }
  if (
    Object.keys(body).some((key) =>
      !["jobs", "agentsPerCell", "maxCells"].includes(key)
    )
  ) fail("unknown request field");
  return { ...body, jobs: body.jobs };
}

function boundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const number = typeof value === "string" ? Number(value) : value;
  if (
    typeof number !== "number" || !Number.isInteger(number) || number < min ||
    number > max
  ) fail(`${name} must be an integer from ${min} to ${max}`);
  return number;
}

function parseJob(
  value: unknown,
  defaultRunner: AgentJobRunner,
  position: number,
): AgentJobV1 {
  if (!record(value)) fail("every job must be an object");
  const known = [
    "id",
    "repository",
    "base",
    "prompt",
    "setup",
    "minutes",
    "model",
    "reasoningEffort",
    "pr",
    "review",
    "runner",
  ];
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) fail("unknown job field");
  }
  const { id, repository, base, prompt, setup, model, pr, review, runner } =
    value;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    fail("job id must match [a-z0-9][a-z0-9-]{0,39}");
  }
  if (typeof repository !== "string" || !REPOSITORY_PATTERN.test(repository)) {
    fail(`job ${position}: repository must be owner/name`);
  }
  if (
    base !== undefined && base !== null &&
    (typeof base !== "string" || !REF_PATTERN.test(base) || base.includes(".."))
  ) fail(`job ${position}: base is not a plain branch name`);
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    fail(`job ${position}: prompt must not be empty`);
  }
  if (!isBoundedTaskText(prompt, MAX_REVIEW_TASK_BODY)) {
    fail(`job ${position}: prompt exceeds the task receipt text bounds`);
  }
  const commands = setup ?? [];
  if (
    !Array.isArray(commands) ||
    commands.some((item) => typeof item !== "string" || item.length === 0)
  ) fail(`job ${position}: setup must be a list of commands`);
  if (
    model !== undefined && model !== null &&
    (typeof model !== "string" || !MODEL_PATTERN.test(model))
  ) fail(`job ${position}: model is not a plain model id`);
  if (pr !== undefined && typeof pr !== "boolean") {
    fail(`job ${position}: pr must be a boolean`);
  }
  if (review !== undefined && typeof review !== "boolean") {
    fail(`job ${position}: review must be a boolean`);
  }
  if (
    runner !== undefined && runner !== null &&
    (typeof runner !== "string" || !Object.hasOwn(AGENT_JOB_RUNNERS, runner))
  ) {
    fail(
      `job ${position}: runner must be one of ${
        Object.keys(AGENT_JOB_RUNNERS).join(", ")
      }`,
    );
  }
  return {
    id,
    repository,
    base: base ?? null,
    prompt,
    setup: commands as string[],
    minutes: boundedInt(
      value.minutes,
      AGENT_JOBS_MAX_MINUTES,
      1,
      AGENT_JOBS_MAX_MINUTES,
      `job ${position}: minutes`,
    ),
    model: model ?? null,
    reasoningEffort: resolveAgentJobReasoningEffort(
      value.reasoningEffort,
      String(position),
    ),
    pr: pr ?? false,
    review: review ?? true,
    runner: (runner ?? defaultRunner) as AgentJobRunner,
  };
}

/** Validate a request and pack it into cells. Pure. */
export function planAgentJobs(
  request: unknown,
  overrides: {
    agentsPerCell?: unknown;
    maxCells?: unknown;
    profile?: HostedControllerProfileV1;
    trustedOperator?: boolean;
  } = {},
): AgentJobsPlanV1 {
  const body = requestBody(request);
  if (body.jobs.length === 0) {
    fail('expected {"jobs":[...]} with at least one job');
  }
  const agentsPerCell = boundedInt(
    overrides.agentsPerCell ?? body.agentsPerCell,
    AGENT_JOBS_DEFAULT_AGENTS_PER_CELL,
    1,
    Number.MAX_SAFE_INTEGER,
    "agentsPerCell",
  );
  const maxCells = boundedInt(
    overrides.maxCells ?? body.maxCells,
    AGENT_JOBS_DEFAULT_CELLS,
    1,
    AGENT_JOBS_MAX_CELLS,
    "maxCells",
  );
  const defaultRunner = agentJobsUseStagedBaseV1(
      overrides.profile ?? PUBLIC_CONTROLLER_PROFILE,
    )
    ? "linux-arm64"
    : "linux-x64";
  const jobs = body.jobs.map((job, index) =>
    parseJob(job, defaultRunner, index + 1)
  );
  const ids = new Set(jobs.map((job) => job.id));
  if (ids.size !== jobs.length) fail("job ids must be unique");

  // A cell holds one owner and one runner kind.
  const byOwner = new Map<string, AgentJobV1[]>();
  for (const job of jobs) {
    const owner = `${job.repository.split("/")[0]}\n${job.runner}`;
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), job]);
  }
  // Minimum cells per owner, then spend the spare budget where it is densest.
  const counts = new Map<string, number>();
  let used = 0;
  for (const [owner, group] of byOwner) {
    const minimum = Math.ceil(group.length / agentsPerCell);
    counts.set(owner, minimum);
    used += minimum;
  }
  if (used > maxCells) {
    fail(
      `${jobs.length} jobs need ${used} cells at ${agentsPerCell} agents per cell; the limit is ${maxCells}`,
    );
  }
  while (used < maxCells) {
    let densest: string | null = null;
    let density = 1;
    for (const [owner, group] of byOwner) {
      const ratio = group.length / counts.get(owner)!;
      if (ratio > density) [densest, density] = [owner, ratio];
    }
    if (densest === null) break;
    counts.set(densest, counts.get(densest)! + 1);
    used += 1;
  }

  const cells: AgentJobsCellV1[] = [];
  for (const [key, group] of byOwner) {
    const count = counts.get(key)!;
    const owner = key.split("\n")[0];
    const buckets: AgentJobV1[][] = Array.from({ length: count }, () => []);
    group.forEach((job, index) => buckets[index % count].push(job));
    for (const bucket of buckets) {
      const names = [...new Set(bucket.map((job) => job.repository))]
        .map((repository) => repository.split("/")[1]);
      cells.push({
        cellId: `c${String(cells.length + 1).padStart(2, "0")}`,
        owner,
        repositories: names.join(","),
        runner: AGENT_JOB_RUNNERS[group[0].runner],
        timeoutMinutes: AGENT_JOBS_CELL_TIMEOUT_MINUTES,
        jobs: bucket,
      });
    }
  }
  return {
    schema: "sentinel.agent-jobs.plan/v1",
    ...(overrides.trustedOperator === true ? { trustedOperator: true } : {}),
    cells,
  };
}

/** Merge several request documents (push-triggered inbox files) into one. */
export function mergeAgentJobRequests(documents: unknown[]): unknown {
  return { jobs: documents.flatMap((document) => requestBody(document).jobs) };
}
