import type { PrivateGateRepositoryV1 } from "../src/contracts/private-gate.ts";
import { sameGateRepository } from "../src/github/private-gate-read.ts";
import { completedJobNeverStarted } from "../src/github/never-started-job.ts";

export interface PrivateGateMinutesScopeV1 {
  pages(
    path: string,
    key: "workflow_runs" | "jobs",
    filters?: Record<string, string>,
  ): Promise<unknown[]>;
}

export type OpenPrivateGateMinutesV1 = (
  repository: PrivateGateRepositoryV1,
) => Promise<PrivateGateMinutesScopeV1>;

export interface PrivateGateMinutesRunV1 {
  id: number;
  attempt: number;
  head: string;
  completed: boolean;
}

export interface PrivateGateRunMinutesV1 {
  minutes: number;
  complete: boolean;
}

function unreadable(): never {
  throw new Error("gate monthly Actions minutes are unreadable");
}

export function gateMinutesObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : unreadable();
}

export function gateMinutesId(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : unreadable();
}

export function privateGateMinutesRun(
  value: unknown,
  gate: PrivateGateRepositoryV1,
): PrivateGateMinutesRunV1 {
  const run = gateMinutesObject(value);
  const { head_sha: head, status } = run;
  if (
    !sameGateRepository(run.repository, gate) ||
    typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head) ||
    typeof status !== "string"
  ) return unreadable();
  return {
    id: gateMinutesId(run.id),
    attempt: gateMinutesId(run.run_attempt),
    head,
    completed: status === "completed",
  };
}

function privateGateJobMinutes(
  job: Record<string, unknown>,
  id: number,
  run: PrivateGateMinutesRunV1,
): PrivateGateRunMinutesV1 {
  if (typeof job.status !== "string") return unreadable();
  // The legacy estimate excludes uncompleted jobs. Keep the measured subtotal,
  // but do not present it as the complete cost of a still-executing repair.
  if (job.status !== "completed") return { minutes: 0, complete: false };
  if (typeof job.conclusion !== "string") return unreadable();
  if (
    job.conclusion === "skipped" ||
    completedJobNeverStarted(job, id, run.head) === true ||
    (job.conclusion === "cancelled" &&
      (job.runner_id === null || job.runner_id === 0) &&
      Array.isArray(job.steps) && job.steps.length === 0)
  ) return { minutes: 0, complete: true };
  gateMinutesId(job.runner_id);
  const { labels, started_at: start, completed_at: end } = job;
  if (
    !Array.isArray(labels) ||
    labels.some((label) => typeof label !== "string") ||
    labels.includes("self-hosted") ||
    typeof start !== "string" || typeof end !== "string"
  ) return unreadable();
  const startedAt = Date.parse(start);
  const completedAt = Date.parse(end);
  if (
    !Number.isFinite(startedAt) || !Number.isFinite(completedAt) ||
    completedAt < startedAt
  ) return unreadable();

  // The existing private estimate rounds each job before applying the hosted
  // runner multiplier. The weights estimate allowance used, not gross dollars.
  const multiplier = labels.some((label) => label.startsWith("macos-"))
    ? 10
    : labels.some((label) => label.startsWith("windows-"))
    ? 2
    : labels.some((label) => label.startsWith("ubuntu-"))
    ? 1
    : unreadable();
  const minutes = Math.ceil((completedAt - startedAt) / 60_000) * multiplier;
  return { minutes, complete: true };
}

export async function readPrivateGateRunMinutes(
  scope: PrivateGateMinutesScopeV1,
  run: PrivateGateMinutesRunV1,
): Promise<PrivateGateRunMinutesV1> {
  let minutes = 0;
  let complete = run.completed;
  const jobsSeen = new Set<number>();
  // GitHub keeps manual re-runs under the original run id. The exact attempt
  // endpoint preserves costs for the preceding attempts as well as the latest.
  for (let attempt = 1; attempt <= run.attempt; attempt++) {
    const jobs = await scope.pages(
      `/actions/runs/${run.id}/attempts/${attempt}/jobs`,
      "jobs",
    );
    complete &&= jobs.length > 0;
    for (const raw of jobs) {
      const job = gateMinutesObject(raw);
      const id = gateMinutesId(job.id);
      if (
        job.run_id !== run.id || job.head_sha !== run.head ||
        (job.run_attempt !== undefined && job.run_attempt !== attempt) ||
        jobsSeen.has(id)
      ) return unreadable();
      jobsSeen.add(id);
      const measured = privateGateJobMinutes(job, id, run);
      minutes += measured.minutes;
      complete &&= measured.complete;
    }
  }
  if (!Number.isSafeInteger(minutes)) return unreadable();
  return { minutes, complete };
}

export interface PrivateGateMonthMinutesV1 {
  minutes: number;
  unavailableRepositories: number;
}

async function readRepositoryMonth(
  month: string,
  repository: PrivateGateRepositoryV1,
  open: OpenPrivateGateMinutesV1,
): Promise<PrivateGateRunMinutesV1> {
  const scope = await open(repository);
  const rows = await scope.pages("/actions/runs", "workflow_runs", {
    created: `>=${month}`,
  });
  const runs = new Set<number>();
  let minutes = 0;
  let complete = true;
  for (const row of rows) {
    try {
      const run = privateGateMinutesRun(row, repository);
      if (runs.has(run.id)) {
        complete = false;
        continue;
      }
      runs.add(run.id);
      const measured = await readPrivateGateRunMinutes(scope, run);
      minutes += measured.minutes;
      complete &&= measured.complete;
    } catch {
      complete = false;
    }
  }
  if (!Number.isSafeInteger(minutes)) return unreadable();
  return { minutes, complete };
}

/** Preserve each readable repository's cost if another gate is unavailable. */
export async function readPrivateGateMonthMinutes(
  month: string,
  repositories: readonly PrivateGateRepositoryV1[],
  open: OpenPrivateGateMinutesV1,
): Promise<PrivateGateMonthMinutesV1> {
  if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(month)) return unreadable();
  const gates = new Map<number, string>();
  let minutes = 0;
  let unavailableRepositories = 0;
  for (const repository of repositories) {
    const name = repository.fullName.toLowerCase();
    const seen = gates.get(repository.id);
    if (seen !== undefined) {
      if (seen !== name) return unreadable();
      continue;
    }
    gates.set(repository.id, name);
    try {
      const observed = await readRepositoryMonth(month, repository, open);
      minutes += observed.minutes;
      if (!observed.complete) unavailableRepositories++;
    } catch {
      // The gate's own identity and availability checks own its admission.
      unavailableRepositories++;
    }
  }
  if (!Number.isSafeInteger(minutes)) return unreadable();
  return { minutes, unavailableRepositories };
}
