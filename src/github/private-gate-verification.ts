import {
  PRIVATE_GATE_RUN_PENDING,
  type PrivateGateExecutionBindingV1,
  type PrivateGateJobV1,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
  type PrivateGateUnprovenReasonV1,
  type PrivateGateVerificationV1,
} from "../contracts/private-gate.ts";
import {
  capChars,
  cleanLogLine,
  sanitizeEvidenceLine,
} from "../repair/ci-evidence-sanitize.ts";
import {
  CI_LOG_TAIL_BYTES,
  MAX_CI_CHECK_SHARE_CHARS,
  MAX_CI_EVIDENCE_COLLECTION_MS,
} from "../repair/ci-evidence-types.ts";
import { trustedActionsLogUrl } from "./client-hosted-log-wire.ts";
import {
  createDeadline,
  type HttpResponseV1,
  type HttpTransportV1,
} from "./http.ts";
import {
  gateInstant,
  parseNativeGateRun,
  sameGateRun,
} from "./private-gate-native.ts";
import {
  gateFailure,
  gateObject,
  gatePositiveId,
  type PrivateGateRepoRead,
} from "./private-gate-read.ts";

const PENDING = new Set([
  "queued",
  "in_progress",
  "requested",
  "waiting",
  "pending",
]);

export function gateRunPath(run: PrivateGateRunV1): string {
  if (![run.id, run.runNumber, run.attempt].every(gatePositiveId)) {
    gateFailure("run_mismatch");
  }
  return `/actions/runs/${run.id}`;
}

export async function requireCurrentGateRun(
  gate: PrivateGateRepoRead,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  run: PrivateGateRunV1,
  conclusion: unknown,
): Promise<void> {
  const current = parseNativeGateRun(
    await gate.json(gateRunPath(run)),
    request,
  );
  if (
    !sameGateRun(current.identity, run) || current.status !== "completed" ||
    current.conclusion !== conclusion
  ) gateFailure("run_mismatch");
}

interface JobsResult {
  jobs: PrivateGateJobV1[];
  neverStarted: boolean;
}

const EXECUTED_STEP_CONCLUSIONS = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "timed_out",
  "action_required",
]);

export function hasExecutedGateStep(job: Record<string, unknown>): boolean {
  const start = gateInstant(job.started_at);
  const end = gateInstant(job.completed_at);
  if (
    start === null || end === null || end < start || !Array.isArray(job.steps)
  ) {
    return false;
  }
  return job.steps.some((raw) => {
    const step = gateObject(raw);
    const began = gateInstant(step.started_at);
    const completed = gateInstant(step.completed_at);
    return step.status === "completed" && typeof step.conclusion === "string" &&
      EXECUTED_STEP_CONCLUSIONS.has(step.conclusion) &&
      began !== null && completed !== null && start <= began &&
      began <= completed && completed <= end;
  });
}

function verifyJobs(
  rows: unknown[],
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  run: PrivateGateRunV1,
): JobsResult {
  const expected = new Set(request.binding.expectedJobs);
  let neverStarted = false;
  let incomplete = false;
  const ids = new Set<number>();
  const jobs: PrivateGateJobV1[] = [];
  for (const raw of rows) {
    const job = gateObject(raw);
    if (
      !gatePositiveId(job.id) || ids.has(job.id) ||
      typeof job.name !== "string" || !expected.delete(job.name) ||
      job.head_sha !== request.commit || job.head_branch !== request.ref ||
      job.run_id !== run.id ||
      (job.run_attempt !== undefined && job.run_attempt !== run.attempt)
    ) gateFailure("job_mismatch");
    ids.add(job.id);
    if (
      job.status === "completed" &&
      (job.conclusion === "skipped" || job.conclusion === "cancelled")
    ) continue;
    if (
      job.status !== "completed" ||
      (job.conclusion !== "success" && job.conclusion !== "failure") ||
      !Array.isArray(job.steps)
    ) {
      incomplete = true;
      continue;
    }
    if (
      job.conclusion === "failure" && job.steps.length === 0 &&
      (job.runner_id === null || job.runner_id === 0)
    ) {
      neverStarted = true;
      continue;
    }
    if (!gatePositiveId(job.runner_id) || !hasExecutedGateStep(job)) {
      incomplete = true;
      continue;
    }
    jobs.push({
      id: job.id,
      name: job.name,
      runnerId: job.runner_id,
      conclusion: job.conclusion,
    });
  }
  // Order by the enrolled names so provider job-list order is immaterial.
  const order = new Map(
    request.binding.expectedJobs.map((name, index) => [name, index]),
  );
  jobs.sort((a, b) => order.get(a.name)! - order.get(b.name)!);
  return {
    jobs,
    neverStarted: neverStarted && !incomplete && expected.size === 0,
  };
}

function sanitizedTail(bytes: Uint8Array): string | undefined {
  const raw = new TextDecoder().decode(bytes.subarray(-CI_LOG_TAIL_BYTES));
  const lines: string[] = [];
  let remaining = MAX_CI_CHECK_SHARE_CHARS;
  for (const rawLine of raw.split(/\r?\n/).reverse()) {
    if (remaining <= 0) break;
    const line = capChars(
      sanitizeEvidenceLine(cleanLogLine(rawLine)),
      remaining,
    );
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.reverse().join("\n").trim() || undefined;
}

async function failingJobFeedback(
  gate: PrivateGateRepoRead,
  http: HttpTransportV1,
  jobId: number,
): Promise<string | undefined> {
  const deadline = createDeadline(MAX_CI_EVIDENCE_COLLECTION_MS);
  try {
    const redirect = await deadline.race(
      gate.request("GET", `/actions/jobs/${jobId}/logs`, undefined, "manual"),
    );
    const location = redirect.headers.get("location");
    const url = redirect.status === 302 && location !== null
      ? trustedActionsLogUrl(location)
      : null;
    if (url === null) return undefined;

    const range = (first: number, last: number): Promise<HttpResponseV1> =>
      deadline.race(http({
        method: "GET",
        url,
        headers: new Map([["range", `bytes=${first}-${last}`]]),
        body: null,
        redirect: "error",
        responseType: "bytes",
      }));
    // The signed host supports explicit ranges. Discover the length without
    // downloading the log, then request its tail with no API credentials.
    const first = await range(0, 0);
    if (first.status === 200 && first.bodyBytes !== undefined) {
      return sanitizedTail(first.bodyBytes);
    }
    const length = Number(
      /^bytes 0-0\/(\d+)$/.exec(
        first.headers.get("content-range") ?? "",
      )?.[1],
    );
    if (
      first.status !== 206 || first.bodyBytes?.length !== 1 ||
      !gatePositiveId(length)
    ) {
      return undefined;
    }
    if (length === 1) return sanitizedTail(first.bodyBytes);
    const start = Math.max(0, length - CI_LOG_TAIL_BYTES);
    const tail = await range(start, length - 1);
    if (tail.status === 200 && tail.bodyBytes !== undefined) {
      return sanitizedTail(tail.bodyBytes);
    }
    if (
      tail.status !== 206 ||
      tail.headers.get("content-range") !==
        `bytes ${start}-${length - 1}/${length}` ||
      tail.bodyBytes?.length !== length - start
    ) return undefined;
    return sanitizedTail(tail.bodyBytes);
  } catch {
    // Failing logs are optional untrusted feedback. Native job evidence
    // already decided whether the workflow actually ran and failed.
    return undefined;
  } finally {
    deadline.dispose();
  }
}

function unprovenRunReason(conclusion: unknown): PrivateGateUnprovenReasonV1 {
  switch (conclusion) {
    case "cancelled":
      return "run_cancelled";
    case "timed_out":
      return "run_timed_out";
    case "skipped":
      return "run_skipped";
    case "startup_failure":
      return "run_startup_failure";
    default:
      return "run_unproven";
  }
}

export async function verifyGateAttempt<
  Binding extends PrivateGateExecutionBindingV1,
>(
  gate: PrivateGateRepoRead,
  http: HttpTransportV1,
  request: PrivateGateRequestV1<Binding>,
  run: PrivateGateRunV1,
): Promise<PrivateGateVerificationV1<Binding>> {
  const attemptPath = `${gateRunPath(run)}/attempts/${run.attempt}`;
  const native = parseNativeGateRun(await gate.json(attemptPath), request);
  if (!sameGateRun(native.identity, run)) gateFailure("run_mismatch");
  if (native.status !== "completed") {
    return {
      kind: "waiting",
      reason: typeof native.status === "string" && PENDING.has(native.status) &&
          native.conclusion === null
        ? PRIVATE_GATE_RUN_PENDING
        : "run_unproven",
    };
  }

  const aggregateConclusion = native.conclusion;
  if (aggregateConclusion !== null && typeof aggregateConclusion !== "string") {
    gateFailure("run_mismatch");
  }
  const unproven = async (reason: PrivateGateUnprovenReasonV1) => {
    await requireCurrentGateRun(gate, request, run, aggregateConclusion);
    return { kind: "unproven" as const, reason };
  };

  const jobs = await gate.pages(attemptPath + "/jobs", "jobs");
  let evidence: JobsResult;
  try {
    evidence = verifyJobs(jobs, request, run);
  } catch {
    return await unproven("job_unproven");
  }
  const failed = evidence.jobs.find((job) => job.conclusion === "failure");
  if (
    failed === undefined &&
    evidence.jobs.length !== request.binding.expectedJobs.length
  ) {
    if (aggregateConclusion === "failure" && evidence.neverStarted) {
      return await unproven("never_started");
    }
    return await unproven(
      aggregateConclusion === "success" || aggregateConclusion === "failure"
        ? "job_unproven"
        : unprovenRunReason(aggregateConclusion),
    );
  }

  const feedback = failed === undefined
    ? undefined
    : await failingJobFeedback(gate, http, failed.id);
  // Provider reruns can change the active attempt while its prior attempt's
  // exact endpoints still answer. Check the active attempt last.
  await requireCurrentGateRun(gate, request, run, aggregateConclusion);
  const outcome = failed === undefined ? "passed" : "failed";
  return {
    kind: outcome,
    receipt: {
      version: 1,
      request,
      run,
      outcome,
      ...(aggregateConclusion === (failed === undefined ? "success" : "failure")
        ? {}
        : { aggregateConclusion }),
      jobs: evidence.jobs,
      url: privateGateRunUrl(request, run),
      ...(feedback === undefined ? {} : { feedback }),
    },
  };
}
