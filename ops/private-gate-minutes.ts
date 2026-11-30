import type { PrivateGateRepositoryV1 } from "../src/contracts/private-gate.ts";
import { sameGateRepository } from "../src/github/private-gate-read.ts";
import { hasExecutedGateStep } from "../src/github/private-gate-verification.ts";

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

interface GateMonth {
  start: number;
  end: number;
}

function instant(value: unknown): number | null {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
}

function inMonth(value: number, month: GateMonth): boolean {
  return month.start <= value && value < month.end;
}

function privateGateJobMinutes(
  job: Record<string, unknown>,
  finished: boolean,
  month?: GateMonth,
): PrivateGateRunMinutesV1 {
  if (typeof job.status !== "string") return unreadable();
  if (job.status !== "completed" && !finished) {
    return { minutes: 0, complete: false };
  }
  if (
    job.conclusion === "skipped" || job.runner_id === null ||
    job.runner_id === 0
  ) {
    const executionClaimed = Array.isArray(job.steps) &&
      job.steps.some((raw) => {
        const step = gateMinutesObject(raw);
        return step.status === "completed" && step.conclusion !== "skipped" &&
          (step.started_at != null || step.completed_at != null ||
            step.conclusion === "success" || step.conclusion === "failure");
      });
    if (!executionClaimed) return { minutes: 0, complete: true };
    if (!hasExecutedGateStep(job)) return unreadable();
  } else gateMinutesId(job.runner_id);

  const startedAt = instant(job.started_at);
  if (startedAt === null) return unreadable();
  if (month !== undefined && !inMonth(startedAt, month)) {
    return { minutes: 0, complete: true };
  }
  const completedAt = instant(job.completed_at);
  const labels = job.labels;
  if (
    completedAt === null || completedAt < startedAt ||
    !Array.isArray(labels) ||
    labels.some((label) => typeof label !== "string") ||
    labels.includes("self-hosted")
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
  monthly?: { month: GateMonth; includeReruns: boolean },
): Promise<PrivateGateRunMinutesV1> {
  let minutes = 0;
  const attempts = monthly?.includeReruns === false ? 1 : run.attempt;
  let complete = run.completed || attempts < run.attempt;
  const jobsSeen = new Set<number>();
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const finished = run.completed || attempt < run.attempt;
    try {
      const jobs = await scope.pages(
        `/actions/runs/${run.id}/attempts/${attempt}/jobs`,
        "jobs",
      );
      let measuredMinutes = 0;
      let measuredComplete = true;
      for (const raw of jobs) {
        const job = gateMinutesObject(raw);
        const id = gateMinutesId(job.id);
        if (
          job.run_id !== run.id || job.head_sha !== run.head ||
          (job.run_attempt !== undefined && job.run_attempt !== attempt) ||
          jobsSeen.has(id)
        ) unreadable();
        jobsSeen.add(id);
        const measured = privateGateJobMinutes(
          job,
          finished,
          attempt === 1 ? monthly?.month : undefined,
        );
        measuredMinutes += measured.minutes;
        measuredComplete &&= measured.complete;
      }
      minutes += measuredMinutes;
      complete &&= measuredComplete;
    } catch {
      complete = false;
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
  month: GateMonth,
  repository: PrivateGateRepositoryV1,
  open: OpenPrivateGateMinutesV1,
): Promise<PrivateGateRunMinutesV1> {
  const scope = await open(repository);
  // A run created before the month can first get a runner within it.
  // Only completed runs already settled before the month can be skipped.
  const rows = await scope.pages("/actions/runs", "workflow_runs");
  const runs = new Set<number>();
  let minutes = 0;
  let complete = true;
  for (const row of rows) {
    try {
      const raw = gateMinutesObject(row);
      const run = privateGateMinutesRun(raw, repository);
      const updated = instant(raw.updated_at);
      if (run.completed && updated !== null && updated < month.start) continue;
      if (runs.has(run.id)) {
        complete = false;
        continue;
      }
      runs.add(run.id);
      // Reruns retain their original creation-month accounting.
      const created = instant(raw.created_at);
      const includeReruns = created !== null && inMonth(created, month);
      if (run.attempt > 1 && created === null) complete = false;
      const measured = await readPrivateGateRunMinutes(scope, run, {
        month,
        includeReruns,
      });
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
  const start = Date.parse(month + "T00:00:00Z");
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const window = { start, end: next.getTime() };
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
      const observed = await readRepositoryMonth(window, repository, open);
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
