import { canonicalStringify } from "../src/contracts/canonical.ts";

export const WINDOW_MS = 48 * 60 * 60 * 1000;
export const ERROR_LIMIT = 500;
export const INCIDENT_LIMIT = 100;
export const MAX_INCIDENT_PAGES = 20;
export const MIN_REPEAT = 2;
export const SHA = /^[0-9a-f]{40}$/;
export const UNAVAILABLE = "Daily gateway failure scan unavailable.";

export const DAILY_GATEWAY_ROUTES = [
  "responses",
  "chat.completions",
  "decisions",
  "systemone",
  "images.generations",
  "images.edits",
  "embeddings",
  "embeddings.jobs.create",
  "embeddings.jobs.get",
] as const;
export const DAILY_GATEWAY_KINDS = [
  "gateway_5xx",
  "unexpected_upstream_stream_end",
] as const;
const UPSTREAM_SIGNAL_LABELS = [
  ["upstream_429", "Upstream HTTP 429"],
  ["upstream_5xx", "Upstream HTTP 5xx"],
  [
    "upstream_in_band_failures",
    "In-band upstream failure terminals (HTTP 200)",
  ],
] as const;

export const DAILY_GATEWAY_COUNT_KEYS = [
  "observed_requests",
  "http_4xx",
  "client_quota",
  "cancellations",
  "auth_security",
  "provider_failures",
  "other_failures",
  "prior_release",
  "singleton_clusters",
  "active_incident_groups",
  ...UPSTREAM_SIGNAL_LABELS.map(([key]) => key),
  ...DAILY_GATEWAY_KINDS,
] as const;

export const DAILY_GATEWAY_DISPOSITIONS = [
  "repair_candidate",
  "gateway_fault_unconfirmed",
  "upstream_provider",
  "client_or_auth",
  "cancelled",
  "prior_release",
  "unclassified",
] as const;
export type Disposition = typeof DAILY_GATEWAY_DISPOSITIONS[number];

export type Route = typeof DAILY_GATEWAY_ROUTES[number];
export type Kind = typeof DAILY_GATEWAY_KINDS[number];
export type Count = typeof DAILY_GATEWAY_COUNT_KEYS[number];
export interface Finding {
  kind: Kind;
  route: Route;
  count: number;
  release_sha: string;
}
export interface DailyGatewayScanReport {
  version: 1;
  window: { start_ms: number; end_ms: number };
  release_sha: string;
  coverage: "complete" | "partial";
  counts: Record<Count, number>;
  dispositions: Record<Disposition, number>;
  findings: Finding[];
}

export class InvalidGatewayData extends Error {}

export function insist(condition: unknown): asserts condition {
  if (!condition) throw new InvalidGatewayData(UNAVAILABLE);
}

export function record(value: unknown): Record<string, unknown> {
  insist(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function closed(value: Record<string, unknown>, keys: readonly string[]) {
  insist(
    Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  );
}

export function integer(
  value: unknown,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
) {
  insist(
    typeof value === "number" && Number.isSafeInteger(value) &&
      value >= min && value <= max,
  );
  return value;
}

export function text(value: unknown, max = 256) {
  insist(typeof value === "string" && value.length > 0 && value.length <= max);
  return value;
}

export function parseDailyGatewayScanReport(
  value: unknown,
): DailyGatewayScanReport {
  const report = record(value);
  closed(report, [
    "version",
    "window",
    "release_sha",
    "coverage",
    "counts",
    "dispositions",
    "findings",
  ]);
  insist(
    report.version === 1 && SHA.test(text(report.release_sha, 40)) &&
      (report.coverage === "complete" || report.coverage === "partial"),
  );
  const window = record(report.window);
  closed(window, ["start_ms", "end_ms"]);
  insist(
    integer(window.end_ms, WINDOW_MS, 8.64e15) - integer(window.start_ms, 0) ===
      WINDOW_MS,
  );
  const counts = record(report.counts);
  closed(counts, DAILY_GATEWAY_COUNT_KEYS);
  const observed = integer(counts.observed_requests, 0, ERROR_LIMIT);
  for (const key of DAILY_GATEWAY_COUNT_KEYS) {
    integer(
      counts[key],
      0,
      key === "active_incident_groups"
        ? MAX_INCIDENT_PAGES * INCIDENT_LIMIT
        : observed,
    );
  }
  insist(
    Array.isArray(report.findings) &&
      report.findings.length <=
        DAILY_GATEWAY_ROUTES.length * DAILY_GATEWAY_KINDS.length,
  );
  const seen = new Set<string>();
  const totals = { gateway_5xx: 0, unexpected_upstream_stream_end: 0 };
  for (const item of report.findings) {
    const finding = record(item);
    closed(finding, ["kind", "route", "count", "release_sha"]);
    const kind = DAILY_GATEWAY_KINDS.find((value) => value === finding.kind);
    const route = DAILY_GATEWAY_ROUTES.find((value) => value === finding.route);
    insist(kind && route && finding.release_sha === report.release_sha);
    const key = kind + "/" + route;
    insist(!seen.has(key));
    seen.add(key);
    totals[kind] += integer(finding.count, MIN_REPEAT, observed);
  }
  for (const kind of DAILY_GATEWAY_KINDS) {
    insist(totals[kind] <= integer(counts[kind], 0, observed));
  }
  const dispositions = record(report.dispositions);
  closed(dispositions, DAILY_GATEWAY_DISPOSITIONS);
  const total = DAILY_GATEWAY_DISPOSITIONS.reduce(
    (sum, key) => sum + integer(dispositions[key], 0, observed),
    0,
  );
  insist(
    total === observed && dispositions.prior_release === counts.prior_release &&
      dispositions.repair_candidate ===
        totals.gateway_5xx + totals.unexpected_upstream_stream_end,
  );
  return value as DailyGatewayScanReport;
}

export function dailyGatewayStepSummary(
  report: DailyGatewayScanReport,
): string {
  const window = `${new Date(report.window.start_ms).toISOString()} to ${
    new Date(report.window.end_ms).toISOString()
  }`;
  const coverage = report.coverage === "partial"
    ? "Partial error history. The latest 500 rows do not reach the start of the window."
    : "Complete within the two gateway inventory endpoints.";
  return [
    "## Daily gateway failure scan",
    "",
    `Gateway release \`${report.release_sha}\``,
    `Window ${window}`,
    coverage,
    "",
    "Request counts describe observed gateway error records within the window.",
    "",
    "| Measure | Observed records |",
    "| --- | ---: |",
    ...DAILY_GATEWAY_COUNT_KEYS.filter((key) =>
      !UPSTREAM_SIGNAL_LABELS.some(([signal]) => signal === key)
    ).map((key) => `| ${key} | ${report.counts[key]} |`),
    "",
    "### Failure dispositions",
    "",
    "Each distinct in-window error request contributes to exactly one disposition.",
    "",
    "| Disposition | Observed error records |",
    "| --- | ---: |",
    ...DAILY_GATEWAY_DISPOSITIONS.map((key) =>
      `| ${key} | ${report.dispositions[key]} |`
    ),
    "",
    "### Current-release upstream signals",
    "",
    "| Signal | Observed error records |",
    "| --- | ---: |",
    ...UPSTREAM_SIGNAL_LABELS.map(([key, label]) =>
      `| ${label} | ${report.counts[key]} |`
    ),
    "",
    `Qualifying groups observed ${report.findings.length}`,
    "",
    ...(report.findings.length === 0 ? [] : [
      report.coverage === "partial"
        ? "### Qualifying repeats observed within partial coverage"
        : "### Qualifying repeats",
      "",
      "| Kind | Route | Observed count |",
      "| --- | --- | ---: |",
      ...report.findings.map(({ kind, route, count }) =>
        `| ${kind} | ${route} | ${count} |`
      ),
      "",
    ]),
  ].join("\n");
}

export function needsIncidentIssue(report: DailyGatewayScanReport): boolean {
  // The two inventories provide no proven join from an incident group to a
  // qualifying request cluster. An unrelated repeat cannot cover the group.
  return report.counts.active_incident_groups > 0 ||
    report.dispositions.gateway_fault_unconfirmed > 0;
}

const STAGES = ["health", "errors", "incidents", "auth"] as const;
const SCAN_REASONS = [
  "auth_failed",
  "invalid_data",
  "http_status",
  "rate_limited",
  "deadline",
  "transport_unavailable",
  "pagination_incomplete",
  "pagination_bound",
] as const;
const STATUS_CLASSES = ["none", "1xx", "2xx", "3xx", "4xx", "5xx"] as const;
export type ScanStage = typeof STAGES[number];
export type ScanReason = typeof SCAN_REASONS[number];
type StatusClass = typeof STATUS_CLASSES[number];

function availabilityKind(
  stage: ScanStage,
  reason: ScanReason,
  statusClass: StatusClass,
) {
  if (stage !== "health" && reason === "auth_failed") return "admin_auth";
  if (
    statusClass === "5xx" || reason === "deadline" ||
    reason === "transport_unavailable"
  ) {
    return "origin_availability";
  }
  return "monitor_read";
}

export interface AvailabilityObservation {
  version: 1;
  observed_at_ms: number;
  availability: ReturnType<typeof availabilityKind>;
  stage: ScanStage;
  reason: ScanReason;
  status_class: StatusClass;
}

export type DailyGatewayObservation =
  | DailyGatewayScanReport
  | AvailabilityObservation;

export function availabilityObservation(
  stage: ScanStage,
  reason: ScanReason,
  status: number | undefined,
  time: number,
): AvailabilityObservation {
  const statusClass = status === undefined
    ? "none"
    : STATUS_CLASSES[Math.floor(integer(status, 100, 599) / 100)];
  return {
    version: 1,
    observed_at_ms: integer(time, 0, 8.64e15),
    stage,
    reason,
    status_class: statusClass,
    availability: availabilityKind(stage, reason, statusClass),
  };
}

export function parseDailyGatewayObservation(
  input: unknown,
): DailyGatewayObservation {
  const data = record(input);
  if (!Object.hasOwn(data, "availability")) {
    return parseDailyGatewayScanReport(input);
  }
  closed(data, [
    "version",
    "observed_at_ms",
    "availability",
    "stage",
    "reason",
    "status_class",
  ]);
  const stage = STAGES.find((v) => v === data.stage);
  const reason = SCAN_REASONS.find((v) => v === data.reason);
  const statusClass = STATUS_CLASSES.find((v) => v === data.status_class);
  insist(
    data.version === 1 && stage && reason && statusClass &&
      data.availability === availabilityKind(stage, reason, statusClass),
  );
  insist(
    reason !== "auth_failed" || statusClass === "4xx" || statusClass === "none",
  );
  insist(
    stage !== "auth" || (reason === "auth_failed" && statusClass === "none"),
  );
  return {
    version: 1,
    observed_at_ms: integer(data.observed_at_ms, 0, 8.64e15),
    stage,
    reason,
    status_class: statusClass,
    availability: availabilityKind(stage, reason, statusClass),
  };
}

export function availabilityDetails(report: AvailabilityObservation) {
  return [
    `Stage: ${report.stage}`,
    `Reason: ${report.reason}`,
    `HTTP status class: ${report.status_class}`,
    `UTC time: ${new Date(report.observed_at_ms).toISOString()}`,
  ];
}

export function dailyGatewayHandoff(report: DailyGatewayObservation) {
  const qualifies = "availability" in report || needsIncidentIssue(report) ||
    report.findings.length > 0;
  return {
    summary: "availability" in report
      ? [
        "## Daily gateway monitoring",
        "",
        `Observation: ${report.availability}`,
        ...availabilityDetails(report),
        "",
      ].join("\n")
      : dailyGatewayStepSummary(report),
    output: `findings_json=${
      canonicalStringify(report)
    }\nqualifies=${qualifies}\n`,
  };
}
