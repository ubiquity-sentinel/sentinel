import { portOk } from "../src/contracts/ports.ts";
import {
  type GatewayAuthProviderV1,
  gatewayRead,
  type GatewayTransportV1,
} from "../src/adapters/gateway/http.ts";

import {
  availabilityObservation,
  type Count,
  DAILY_GATEWAY_COUNT_KEYS,
  DAILY_GATEWAY_DISPOSITIONS,
  DAILY_GATEWAY_ROUTES,
  dailyGatewayHandoff,
  type DailyGatewayScanReport,
  type Disposition,
  ERROR_LIMIT,
  type Finding,
  INCIDENT_LIMIT,
  insist,
  integer,
  InvalidGatewayData,
  type Kind,
  MAX_INCIDENT_PAGES,
  MIN_REPEAT,
  parseDailyGatewayScanReport,
  record,
  type Route,
  type ScanReason,
  type ScanStage,
  SHA,
  text,
  UNAVAILABLE,
  WINDOW_MS,
} from "./daily-gateway-report.ts";
export {
  DAILY_GATEWAY_COUNT_KEYS,
  DAILY_GATEWAY_KINDS,
  DAILY_GATEWAY_ROUTES,
  type DailyGatewayScanReport,
  dailyGatewayStepSummary,
  parseDailyGatewayScanReport,
} from "./daily-gateway-report.ts";

const ORIGIN = "https://ai.ubq.fi";
const PER_REQUEST_MS = 8_000;
const TOTAL_MS = 60_000;
const RESPONSE_BYTE_CAP = 2 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/;
const INCIDENT_ID =
  /^provider-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CURSOR = /^[A-Za-z0-9_-]+={0,2}$/;

const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "cf-access-client-id",
  "cf-access-client-secret",
  "user-agent",
]);

function adminAuth(raw: string): GatewayAuthProviderV1 {
  insist(raw.length > 0 && raw.length <= 16 * 1024);
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new InvalidGatewayData(UNAVAILABLE);
  }
  const parsed = record(input);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    const key = name.toLowerCase();
    insist(AUTH_HEADER_NAMES.has(key) && !Object.hasOwn(headers, key));
    const header = text(value, 8192);
    insist(!/\p{Cc}/u.test(header));
    headers[key] = header;
  }
  insist(/^Bearer \S+$/.test(headers.authorization ?? ""));
  insist(
    Object.hasOwn(headers, "cf-access-client-id") ===
      Object.hasOwn(headers, "cf-access-client-secret"),
  );
  return { headers: () => Promise.resolve(portOk(headers)) };
}

const PUBLIC_AUTH: GatewayAuthProviderV1 = {
  headers: () => Promise.resolve(portOk({})),
};
const PROVIDERS = new Set([
  "chatgpt_codex",
  "surplus",
  "metered",
  "claude_code",
  "cerebras",
  "deepseek",
  "gemini",
  "lithos",
  "openrouter",
]);
const STREAM_ENDS = new Set([
  "premature_eof",
  "missing_sse_terminal",
  "stream_eof_without_completion",
]);
const STREAM_TERMINALS = new Set(["error", "eof", "response.failed"]);
const AUTH_FAILURES = new Set([
  "invalid_api_key",
  "invalid_token",
  "unauthorized",
  "forbidden",
  "permission_denied",
  "content_filter",
  "safety_violation",
]);
const TRANSPORT_ENDS = new Set([
  "cancelled",
  "request_cancelled",
  "downstream_delivery_interrupted",
]);
const CLIENT_QUOTA = new Set([
  "api_key_quota_exceeded",
  "rate_limit_exceeded",
  "quota_exhausted",
  "too_many_requests",
  "http_429",
]);

interface ErrorRow {
  id: string;
  at: number;
  status: number;
  provider: string;
  route: Route | undefined;
  release: string | null;
  stream: boolean | null;
  terminal: string;
  failure: string;
  delivery: string;
}

function errorRow(value: unknown): ErrorRow {
  const row = record(value);
  insist(row.version === 1);
  insist(row.git_sha === null || SHA.test(text(row.git_sha, 40)));
  insist(row.stream === null || typeof row.stream === "boolean");
  insist(
    row.delivery_outcome === "delivered" ||
      row.delivery_outcome === "interrupted" ||
      row.delivery_outcome === "unobserved",
  );
  const route = text(row.route);
  return {
    id: text(row.request_id),
    at: integer(row.created_at_ms, 0),
    status: integer(row.status, 100, 599),
    provider: text(row.provider),
    route: DAILY_GATEWAY_ROUTES.find((value) => value === route),
    release: row.git_sha as string | null,
    stream: row.stream,
    terminal: text(row.terminal_type),
    failure: text(row.failure_kind),
    delivery: row.delivery_outcome,
  };
}

function eligible(row: ErrorRow): Kind | undefined {
  if (!row.route || row.delivery !== "delivered") return;
  if (
    row.provider === "gateway" && row.status === 500 &&
    (row.terminal === "http.error" || row.terminal === "error") &&
    (row.failure === "http_500" || row.failure === "internal_error")
  ) return "gateway_5xx";
  if (
    (row.status === 200 || row.status === 502) && row.stream === true &&
    (PROVIDERS.has(row.provider) || row.provider === "gateway") &&
    STREAM_ENDS.has(row.failure) && STREAM_TERMINALS.has(row.terminal)
  ) return "unexpected_upstream_stream_end";
}

function classifyRow(
  row: ErrorRow,
  release: string,
  counts: Record<Count, number>,
  clusters: Map<string, Finding>,
): Disposition {
  if (
    row.status === 499 || TRANSPORT_ENDS.has(row.terminal) ||
    TRANSPORT_ENDS.has(row.failure)
  ) {
    counts.cancellations++;
    return "cancelled";
  }
  if (
    row.status === 401 || row.status === 403 || AUTH_FAILURES.has(row.failure)
  ) {
    counts.auth_security++;
    return "client_or_auth";
  }
  if (
    row.provider === "gateway" &&
    (row.status === 429 || CLIENT_QUOTA.has(row.failure))
  ) {
    counts.client_quota++;
    return "client_or_auth";
  }
  const upstream = PROVIDERS.has(row.provider);
  const inBand = row.status === 200 &&
    (STREAM_TERMINALS.has(row.terminal) || row.terminal === "deadline");
  if (upstream && row.release === release) {
    if (row.status === 429) counts.upstream_429++;
    else if (row.status >= 500) counts.upstream_5xx++;
    else if (inBand) counts.upstream_in_band_failures++;
  }
  const kind = row.release === release ? eligible(row) : undefined;
  if (kind && row.route) {
    counts[kind]++;
    // A failure for each of two different upstreams is not one repeat.
    const key = [kind, row.route, row.provider].join("/");
    const current = clusters.get(key);
    if (current) current.count++;
    else {
      clusters.set(key, {
        kind,
        route: row.route,
        count: 1,
        release_sha: release,
      });
    }
    return "gateway_fault_unconfirmed";
  } else if (
    upstream && (row.status === 429 || row.status >= 500)
  ) {
    counts.provider_failures++;
  } else if (row.status < 400 || row.status >= 500) {
    counts.other_failures++;
  }
  if (
    (row.stream && (STREAM_ENDS.has(row.failure) || row.terminal === "eof")) ||
    (row.provider === "gateway" && row.status >= 500)
  ) return "gateway_fault_unconfirmed";
  if (upstream && (row.status === 429 || row.status >= 500 || inBand)) {
    return "upstream_provider";
  }
  if (row.status === 502) return "gateway_fault_unconfirmed";
  if (
    (row.status >= 400 && row.status < 500) || CLIENT_QUOTA.has(row.failure)
  ) return "client_or_auth";
  return "unclassified";
}

function summarizeRows(
  data: unknown[],
  window: DailyGatewayScanReport["window"],
  release: string,
  counts: Record<Count, number>,
  dispositions: Record<Disposition, number>,
): Finding[] {
  const seen = new Set<string>();
  const clusters = new Map<string, Finding>();
  let previous = Number.MAX_SAFE_INTEGER;
  for (const value of data) {
    const row = errorRow(value);
    insist(row.at <= previous);
    previous = row.at;
    if (
      row.at < window.start_ms || row.at >= window.end_ms || seen.has(row.id)
    ) continue;
    seen.add(row.id);
    counts.observed_requests++;
    if (row.status >= 400 && row.status < 500) counts.http_4xx++;
    if (row.release !== release) counts.prior_release++;

    const disposition = classifyRow(row, release, counts, clusters);
    dispositions[row.release === release ? disposition : "prior_release"]++;
  }
  const findings = new Map<string, Finding>();
  for (const finding of clusters.values()) {
    if (finding.count < MIN_REPEAT) {
      counts.singleton_clusters++;
      continue;
    }
    dispositions.gateway_fault_unconfirmed -= finding.count;
    dispositions.repair_candidate += finding.count;
    const key = finding.kind + "/" + finding.route;
    const current = findings.get(key);
    if (current) current.count += finding.count;
    else findings.set(key, finding);
  }
  return [...findings.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  ).map(([, finding]) => finding);
}

type ReadStage = Exclude<ScanStage, "auth">;

class ScanFailure extends Error {
  constructor(
    readonly stage: ScanStage,
    readonly reason: ScanReason,
    readonly status?: number,
  ) {
    super(
      `${UNAVAILABLE} Stage ${stage}.${
        status === undefined ? "" : ` HTTP ${status}.`
      } Reason ${reason}.`,
    );
  }
}

const READ_PATHS: Record<ReadStage, string> = {
  health: "/health",
  errors: "/admin/errors",
  incidents: "/admin/sentinel/incidents",
};

export async function scanDailyGateway(
  authJson: string,
  options: {
    now?: number;
    transport?: GatewayTransportV1;
    requestTimeoutMs?: number;
  } = {},
): Promise<DailyGatewayScanReport> {
  const end = integer(options.now ?? Date.now(), WINDOW_MS, 8.64e15);
  const window = { start_ms: end - WINDOW_MS, end_ms: end };
  const deadline = performance.now() + TOTAL_MS;
  const requestTimeoutMs = integer(
    options.requestTimeoutMs ?? PER_REQUEST_MS,
    1,
    PER_REQUEST_MS,
  );
  let stage: ScanStage = "auth";
  let status: number | undefined;
  try {
    const auth = adminAuth(authJson);
    const transport = options.transport ?? fetch;
    let healthHeader: string | null = null;
    let healthDeploymentHeader: string | null = null;
    const read = async (reading: ReadStage, query: URLSearchParams) => {
      stage = reading;
      for (let attempt = 0;; attempt++) {
        status = undefined;
        let receivedStatus: number | undefined;
        let receivedSha: string | null = null;
        let receivedDeploymentId: string | null = null;
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new ScanFailure(reading, "deadline");
        const result = await gatewayRead(
          {
            baseUrl: ORIGIN,
            path: READ_PATHS[reading],
            query,
            responseByteCap: RESPONSE_BYTE_CAP,
            requestTimeoutMs: Math.min(requestTimeoutMs, remaining),
          },
          async (input, init) => {
            const response = await transport(input, init);
            if (
              Number.isInteger(response.status) && response.status >= 100 &&
              response.status <= 599
            ) {
              receivedStatus = response.status;
            }
            if (reading === "health") {
              receivedSha = response.headers.get("x-uos-git-sha");
              receivedDeploymentId = response.headers.get(
                "x-uos-deployment-id",
              );
            }
            return response;
          },
          reading === "health" ? PUBLIC_AUTH : auth,
        );
        status = receivedStatus;
        if (reading === "health") {
          healthHeader = receivedSha;
          healthDeploymentHeader = receivedDeploymentId;
        }
        if (result.ok && result.value.status === 200) {
          return record(result.value.body);
        }
        const error = result.ok ? undefined : result.error;
        // One extra attempt for transient faults, including a stalled or lost
        // body. gatewayRead bounds the entire response and cancels failed reads.
        const transient = error?.kind === "unavailable" &&
          (status === undefined || status === 200 || status === 502 ||
            status === 503 || status === 504);
        if (attempt === 0 && transient && performance.now() < deadline) {
          continue;
        }
        let reason: ScanReason = "http_status";
        if (status === 401 || status === 403 || error?.kind === "auth_failed") {
          reason = "auth_failed";
        } else if (error?.kind === "rate_limited") reason = "rate_limited";
        else if (error?.detail === "gateway request exceeded the time bound") {
          reason = "deadline";
        } else if (error?.kind === "invalid" && status === 200) {
          reason = "invalid_data";
        } else if (status === undefined || status === 200) {
          reason = "transport_unavailable";
        }
        throw new ScanFailure(reading, reason, status);
      }
    };
    const health = await read("health", new URLSearchParams());
    const identity = record(health.release);
    const release = text(identity.git_sha, 40);
    const deployment = `vps-${release}`;
    insist(
      health.status === "available" && SHA.test(release) &&
        healthHeader === release && identity.deployment_id === deployment &&
        healthDeploymentHeader === deployment,
    );
    const errors = await read(
      "errors",
      new URLSearchParams({ limit: String(ERROR_LIMIT) }),
    );
    insist(
      errors.object === "list" && Array.isArray(errors.data) &&
        errors.data.length <= ERROR_LIMIT,
    );
    const counts = Object.fromEntries(
      DAILY_GATEWAY_COUNT_KEYS.map((key) => [key, 0]),
    ) as Record<Count, number>;
    const dispositions = Object.fromEntries(
      DAILY_GATEWAY_DISPOSITIONS.map((key) => [key, 0]),
    ) as Record<Disposition, number>;
    const findings = summarizeRows(
      errors.data,
      window,
      release,
      counts,
      dispositions,
    );
    const capped = errors.data.length === ERROR_LIMIT &&
      errorRow(errors.data[ERROR_LIMIT - 1]).at >= window.start_ms;

    const fingerprints = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_INCIDENT_PAGES; page++) {
      const query = new URLSearchParams({ limit: String(INCIDENT_LIMIT) });
      if (cursor !== null) query.set("cursor", cursor);
      const incidents = await read("incidents", query);
      if (record(incidents.coverage).status !== "complete") {
        throw new ScanFailure("incidents", "pagination_incomplete", status);
      }
      insist(
        Array.isArray(incidents.data) &&
          incidents.data.length <= INCIDENT_LIMIT,
      );
      for (const value of incidents.data) {
        const row = record(value);
        insist(INCIDENT_ID.test(text(row.incident_id, 64)));
        const fingerprint = text(row.fingerprint, 64);
        insist(DIGEST.test(fingerprint) && !fingerprints.has(fingerprint));
        fingerprints.add(fingerprint);
        integer(row.count, 1);
        const first = integer(row.first_seen_at_ms, 0);
        const last = integer(row.last_seen_at_ms, first);
        if (last >= window.start_ms && last < window.end_ms) {
          counts.active_incident_groups++;
        }
      }
      if (incidents.cursor === null) {
        return parseDailyGatewayScanReport({
          version: 1,
          window,
          release_sha: release,
          coverage: capped ? "partial" : "complete",
          counts,
          dispositions,
          findings,
        });
      }
      cursor = text(incidents.cursor, 2048);
      insist(
        CURSOR.test(cursor) && !cursors.has(cursor) &&
          incidents.data.length > 0,
      );
      cursors.add(cursor);
    }
    throw new ScanFailure("incidents", "pagination_bound", status);
  } catch (error) {
    if (!(error instanceof InvalidGatewayData)) throw error;
    throw new ScanFailure(
      stage,
      stage === "auth" ? "auth_failed" : "invalid_data",
      status,
    );
  }
}

// Only typed read failures cross the job boundary. A collector or output
// failure still exits unsuccessfully and cannot masquerade as an observation.
export async function collectDailyGatewayHandoff(
  authJson: string,
  options: Parameters<typeof scanDailyGateway>[1] = {},
) {
  try {
    return dailyGatewayHandoff(await scanDailyGateway(authJson, options));
  } catch (error) {
    if (!(error instanceof ScanFailure)) throw error;
    return dailyGatewayHandoff(
      availabilityObservation(
        error.stage,
        error.reason,
        error.status,
        options.now ?? Date.now(),
      ),
    );
  }
}

if (import.meta.main) {
  let summaryPath: string | undefined;
  try {
    insist(Deno.args.length === 0);
    summaryPath = Deno.env.get("GITHUB_STEP_SUMMARY");
    const outputPath = Deno.env.get("GITHUB_OUTPUT");
    insist(summaryPath && outputPath);
    const handoff = await collectDailyGatewayHandoff(
      Deno.env.get("SENTINEL_GATEWAY_AUTH_JSON") ?? "",
    );
    await Deno.writeTextFile(summaryPath, handoff.summary, { append: true });
    await Deno.writeTextFile(outputPath, handoff.output, { append: true });
  } catch {
    const message = UNAVAILABLE + " Stage output. Reason output_unavailable.";
    if (summaryPath) {
      try {
        await Deno.writeTextFile(summaryPath, `${message}\n`, {
          append: true,
        });
      } catch {
        // Keep the failure diagnostic fixed even when summary output is unavailable.
      }
    }
    console.error(message);
    Deno.exitCode = 1;
  }
}
