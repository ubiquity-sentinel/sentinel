/**
 * Bounded per-step observability line (2026-10-25 redesign, C5.2).
 *
 * `runRepairCycle` prints one `sentinel_step` line per selected runtime step:
 * the record id, the step it was selected for (`nextStep`), the step result's
 * kind, the elapsed monotonic wall time (never the injected run clock) and,
 * for a deferral the line recognizes, its reason as one closed code
 * (`STEP_LINE_REASONS`; fixed text only, never a detail, record id or payload
 * from the step itself).
 * The line is advisory only: it is printed after the step settled, a failure
 * to print is swallowed, it carries no `status` property (the launcher's
 * child-status scan never reads it) and nothing reads it back as evidence. A cycle prints at most
 * `MAX_STEP_LINES_PER_CYCLE` lines, so the child's bounded stdout capture is
 * never at risk; the launcher re-parses at most `MAX_REEMITTED_STEP_LINES`
 * lines with `parseStepLine` and re-emits them in the job log.
 */
import {
  DEPLOYMENT_REFUSAL_KIND,
  parseDeploymentRefusalLineV1,
} from "../contracts/hosted-controller-deployment.ts";
import { isWorkItemId } from "../contracts/brands.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import {
  REVIEW_FIRST_DEFERRAL_REASONS,
  type ReviewFirstDeferralReasonV1,
  type StepResultV1,
} from "./loop-types.ts";
import { CI_VALIDATION_DEFERRED_PREFIX } from "./ci-readiness.ts";
import { DELIVERY_QUEUE_DEFERRED_PREFIX } from "./loop-delivery-queue.ts";
import {
  parsePassSummaryLine,
  PASS_SUMMARY_LINE_KIND,
  type PassSummaryLineV1,
} from "./pass-summary-line.ts";
import {
  parseRepairFanoutDelegationLine,
  parseRepairHandbackLine,
  REPAIR_FANOUT_DELEGATION_KIND,
  REPAIR_HANDBACK_KIND,
  type RepairFanoutDelegationLineV1,
  type RepairHandbackLineV1,
} from "./repair-fanout-lines.ts";
import {
  HOST_PHASE_KIND,
  type HostPhaseLineV1,
  parseHostPhaseLine,
  parseTargetTimingLine,
  TARGET_TIMING_KIND,
  type TargetTimingLineV1,
} from "./timing-lines.ts";
import {
  parseTargetsDeferralLine,
  TARGETS_DEFERRAL_KIND,
  type TargetsDeferralLineV1,
} from "./targets-deferral-line.ts";
import {
  parseStartupPreflightLine,
  STARTUP_PREFLIGHT_KIND,
  type StartupPreflightLineV1,
} from "./startup-preflight-line.ts";
import {
  parsePrivateTargetsLine,
  PRIVATE_TARGETS_KIND,
  type PrivateTargetsLineV1,
} from "./private-targets-line.ts";
import {
  parsePrivateGateCommentFailureLine,
  PRIVATE_GATE_COMMENT_FAILURE_KIND,
  type PrivateGateCommentFailureLineV1,
} from "./private-gate-comment-line.ts";

export const STEP_LINE_KIND = "sentinel_step";

/** Lines one `runRepairCycle` call prints at most. */
export const MAX_STEP_LINES_PER_CYCLE = 1_000;

/** Lines the launcher re-emits at most from one child run. */
export const MAX_REEMITTED_STEP_LINES = 2_000;

/** The record's `nextStep` the step was selected for. */
export const STEP_LINE_STEPS: readonly string[] = [
  "work",
  "review",
  "delivery",
  "blocked",
  "done",
];

/** Every `StepResultV1` kind. */
export const STEP_LINE_OUTCOMES: readonly StepResultV1["kind"][] = [
  "progress",
  "idle",
  "margin",
  "state_error",
  "deferred",
];

/**
 * Closed vocabulary of the per-step deferral reasons the line reports. A
 * deferral that is not one of these carries no reason, and no free text, raw
 * detail or payload ever reaches the line.
 */
export const STEP_LINE_REASONS: readonly string[] = [
  /** Held by its repository's delivery line (`deliveryQueueDeferral`). */
  "delivery_line",
  /** Held by another record's validation (`ciRefreshAhead`). */
  "ci_line",
  "cold_repair_record",
  "record_step_failed",
  ...REVIEW_FIRST_DEFERRAL_REASONS,
];

/** The closed reason code of one deferral detail, or null for anything else. */
export function stepLineReason(detail: string | undefined): string | null {
  if (typeof detail !== "string") return null;
  if (detail.startsWith(DELIVERY_QUEUE_DEFERRED_PREFIX)) return "delivery_line";
  if (detail.startsWith(CI_VALIDATION_DEFERRED_PREFIX)) return "ci_line";
  return null;
}

export interface StepLineV1 {
  kind: typeof STEP_LINE_KIND;
  recordId: string;
  step: string;
  outcome: StepResultV1["kind"];
  elapsedMs: number;
  /** A recognized deferral reason (`STEP_LINE_REASONS`); absent otherwise. */
  reason?: string;
}

const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:#/+-]{0,199}$/;
const MAX_ELAPSED_MS = 24 * 60 * 60_000;
const KEYS = ["elapsedMs", "kind", "outcome", "recordId", "step"].join();
const REASON_KEYS = [
  "elapsedMs",
  "kind",
  "outcome",
  "reason",
  "recordId",
  "step",
]
  .sort()
  .join();

/** The strictly re-parsed line, or null for anything else. */
export function parseStepLine(value: unknown): StepLineV1 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const line = value as Record<string, unknown>;
  const keys = Object.keys(line).sort().join();
  const reasoned = keys === REASON_KEYS;
  if (
    (!reasoned && keys !== KEYS) ||
    line.kind !== STEP_LINE_KIND ||
    typeof line.recordId !== "string" ||
    (!RECORD_ID.test(line.recordId) &&
      !(line.outcome === "deferred" &&
        (line.reason === "record_step_failed" ||
          line.reason === "cold_repair_record") &&
        isWorkItemId(line.recordId))) ||
    typeof line.step !== "string" || !STEP_LINE_STEPS.includes(line.step) ||
    !STEP_LINE_OUTCOMES.includes(line.outcome as StepResultV1["kind"]) ||
    (reasoned &&
      (typeof line.reason !== "string" ||
        !STEP_LINE_REASONS.includes(line.reason))) ||
    !Number.isSafeInteger(line.elapsedMs) ||
    (line.elapsedMs as number) < 0 ||
    (line.elapsedMs as number) > MAX_ELAPSED_MS
  ) return null;
  return {
    kind: STEP_LINE_KIND,
    recordId: line.recordId,
    step: line.step,
    outcome: line.outcome as StepResultV1["kind"],
    elapsedMs: line.elapsedMs as number,
    ...(reasoned ? { reason: line.reason as string } : {}),
  };
}

/**
 * One cycle's step logger. Each call prints one line for a settled step until
 * the cycle's bound is reached; it never throws.
 */
export function createStepLog(
  log: (line: string) => void = (line) => console.log(line),
  limit = MAX_STEP_LINES_PER_CYCLE,
): (
  record: Pick<WorkRecordV1, "id" | "nextStep">,
  outcome: StepResultV1["kind"],
  elapsedMs: number,
  /** The step's own detail; only a recognized reason code is printed. */
  detail?: string,
  reasonCode?:
    | ReviewFirstDeferralReasonV1
    | "cold_repair_record"
    | "record_step_failed",
) => void {
  let printed = 0;
  return (record, outcome, elapsedMs, detail, reasonCode) => {
    if (printed >= limit) return;
    try {
      const reason = reasonCode ?? stepLineReason(detail);
      const line = parseStepLine({
        kind: STEP_LINE_KIND,
        recordId: record.id,
        step: record.nextStep,
        outcome,
        elapsedMs: Math.max(0, Math.min(elapsedMs, MAX_ELAPSED_MS)),
        ...(reason === null ? {} : { reason }),
      });
      if (line === null) return;
      printed += 1;
      log(JSON.stringify(line));
    } catch {
      // Advisory only: a failed print never changes the cycle.
    }
  };
}

/**
 * One advisory summary line for records the serial pass declined to step
 * because their only remaining action is the matrix admission the planner
 * owns (owner throughput, 2026-11-01, issue #297). It replaces the one
 * `sentinel_step` deferral line per record with a single count, carries no
 * `status` property (the launcher's child-status scan never reads it) and is
 * never read back as evidence.
 */
export const MATRIX_SKIP_LINE_KIND = "sentinel_matrix_skip";

/** The exact detail the deferred matrix step carries (same words, one line). */
export const MATRIX_SKIP_DETAIL =
  "implementation admission belongs to the matrix planner";

/**
 * Upper bound on the matrix-only record count one summary may report. The
 * producer and the parser share it, so every count `matrixSkipLine` emits is
 * accepted by `parseMatrixSkipLine`: a state larger than the launcher's
 * per-step line bound still reports its one summary instead of being silently
 * dropped.
 */
export const MAX_MATRIX_SKIP_RECORDS = 100_000;

export interface MatrixSkipLineV1 {
  kind: typeof MATRIX_SKIP_LINE_KIND;
  records: number;
  detail: typeof MATRIX_SKIP_DETAIL;
}

/** The summary line for `records` skipped matrix-only records, or null. */
export function matrixSkipLine(records: number): string | null {
  if (
    !Number.isSafeInteger(records) || records <= 0 ||
    records > MAX_MATRIX_SKIP_RECORDS
  ) return null;
  const line: MatrixSkipLineV1 = {
    kind: MATRIX_SKIP_LINE_KIND,
    records,
    detail: MATRIX_SKIP_DETAIL,
  };
  return JSON.stringify(line);
}

/** Every advisory log line one child run may re-emit, in child order. */
export type AdvisoryLogLineV1 =
  | StepLineV1
  | MatrixSkipLineV1
  | PassSummaryLineV1
  | RepairHandbackLineV1
  | RepairFanoutDelegationLineV1
  | HostPhaseLineV1
  | TargetTimingLineV1
  | TargetsDeferralLineV1
  | StartupPreflightLineV1
  | PrivateGateCommentFailureLineV1
  | NonNullable<ReturnType<typeof parseDeploymentRefusalLineV1>>
  | PrivateTargetsLineV1;

const MATRIX_SKIP_KEYS = ["detail", "kind", "records"].join();

/** The strictly re-parsed matrix skip summary, or null for anything else. */
export function parseMatrixSkipLine(value: unknown): MatrixSkipLineV1 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const line = value as Record<string, unknown>;
  if (
    Object.keys(line).sort().join() !== MATRIX_SKIP_KEYS ||
    line.kind !== MATRIX_SKIP_LINE_KIND ||
    line.detail !== MATRIX_SKIP_DETAIL ||
    !Number.isSafeInteger(line.records) ||
    (line.records as number) <= 0 ||
    (line.records as number) > MAX_MATRIX_SKIP_RECORDS
  ) return null;
  return {
    kind: MATRIX_SKIP_LINE_KIND,
    records: line.records as number,
    detail: MATRIX_SKIP_DETAIL,
  };
}

/** The kinds `scanStepLines` reads; any other line is never parsed. */
const ADVISORY_KINDS = [
  STEP_LINE_KIND,
  MATRIX_SKIP_LINE_KIND,
  PASS_SUMMARY_LINE_KIND,
  REPAIR_HANDBACK_KIND,
  REPAIR_FANOUT_DELEGATION_KIND,
  HOST_PHASE_KIND,
  TARGET_TIMING_KIND,
  TARGETS_DEFERRAL_KIND,
  STARTUP_PREFLIGHT_KIND,
  PRIVATE_TARGETS_KIND,
  PRIVATE_GATE_COMMENT_FAILURE_KIND,
  DEPLOYMENT_REFUSAL_KIND,
];

/**
 * Every valid advisory line of one child's stdout, in order, bounded: the
 * per-step lines, the one matrix-skip summary, the one pass summary, the
 * serial job's fan-out hand-back and delegation lines, the host phase and
 * target timing lines, the unreadable-targets deferral line, the startup
 * preflight's text-free failure line and the private-targets skip line the
 * launcher re-emits, so they survive the hosted child's stdout filter.
 */
export function scanStepLines(stdout: string): AdvisoryLogLineV1[] {
  const lines: AdvisoryLogLineV1[] = [];
  for (const raw of stdout.split("\n")) {
    if (lines.length >= MAX_REEMITTED_STEP_LINES) break;
    if (
      raw.length > 512 || !ADVISORY_KINDS.some((kind) => raw.includes(kind))
    ) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      continue;
    }
    const line = parseStepLine(value) ?? parseMatrixSkipLine(value) ??
      parsePassSummaryLine(value) ?? parseRepairHandbackLine(value) ??
      parseRepairFanoutDelegationLine(value) ?? parseHostPhaseLine(value) ??
      parseTargetTimingLine(value) ?? parseTargetsDeferralLine(value) ??
      parseStartupPreflightLine(value) ?? parsePrivateTargetsLine(value) ??
      parsePrivateGateCommentFailureLine(value) ??
      parseDeploymentRefusalLineV1(value);
    if (line !== null) lines.push(line);
  }
  return lines;
}
