import { SENTINEL_SKIP_MARKER } from "../src/repair/trust-markers.ts";
import {
  deploymentRunsServiceV1,
  PUBLIC_CONTROLLER_PROFILE,
} from "../src/contracts/hosted-controller-deployment.ts";
import {
  availabilityDetails,
  DAILY_GATEWAY_DISPOSITIONS,
  DAILY_GATEWAY_KINDS,
  DAILY_GATEWAY_ROUTES,
  type DailyGatewayObservation,
  type DailyGatewayScanReport,
  needsIncidentIssue,
  parseDailyGatewayObservation,
} from "./daily-gateway-report.ts";
import {
  createHostedFollowUpIssues,
  findOpenMarkedIssue,
  parseIssueItem,
} from "./hosted-autonomy-github-issues.ts";
import {
  API_BASE,
  LISTING_PAGE_SIZE,
} from "./hosted-autonomy-github-listing.ts";
import { HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR } from "./hosted-autonomy-policy.ts";
import {
  InvalidReplayReport,
  parseReplayReport,
  REPLAY_CAPTURE_MARKER,
  replayRepairIssue,
  type ReplayReportV1,
  replaySectionLines,
} from "./daily-gateway-replay-report.ts";

const REPOSITORY = {
  owner: "ubiquity",
  name: "ai.ubq.fi",
  installationId: 155_687_488,
};
const TARGET = REPOSITORY.owner + "/" + REPOSITORY.name;
const REPOSITORY_API = "/repos/" + TARGET;
const CONTROLLER = PUBLIC_CONTROLLER_PROFILE.repository;
const MAX_LIST_PAGES = 8;
const SHA = /^[a-f0-9]{40}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const MARKER_PREFIX = "<!-- sentinel:daily-gateway-failure:v1 ";
const SKIP_LABEL = "sentinel:skip";
const MARKER =
  /^<!-- sentinel:daily-gateway-failure:v1 kind=([a-z0-9_]+) route=([a-z0-9.]+) release=([a-f0-9]{40}) -->$/;

type Finding = DailyGatewayScanReport["findings"][number];
type IssueRequest = (
  method: string,
  path: string,
  body?: Record<string, unknown>,
  maxBytes?: number,
) => Promise<unknown | null>;

interface ExistingIssue {
  state: "open" | "closed";
  kind: string;
  route: string;
  release: string;
}

class PublicationError extends Error {}

function require(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PublicationError(message);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function githubRequest(token: string): IssueRequest {
  return async (method, path, body, maxBytes = 1_048_576) => {
    try {
      const response = await fetch(API_BASE + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: "Bearer " + token,
          accept: "application/vnd.github+json",
          "user-agent": "sentinel-daily-gateway-issues",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (
        response.status !==
          (method === "POST" && path === REPOSITORY_API + "/issues"
            ? 201
            : 200) ||
        response.body === null
      ) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let total = 0;
      let text = "";
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            return null;
          }
          text += decoder.decode(part.value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
      const decoded = JSON.parse(text + decoder.decode());
      if (
        path.startsWith(REPOSITORY_API + "/issues?") &&
        response.headers.get("link")?.includes('rel="next"') &&
        Array.isArray(decoded) && decoded.length < LISTING_PAGE_SIZE
      ) return null;
      return decoded;
    } catch {
      return null;
    }
  };
}

async function verifyTokenScope(request: IssueRequest) {
  const scope = record(
    await request("GET", "/installation/repositories?per_page=2"),
  );
  const list = scope?.repositories;
  require(
    scope?.total_count === 1 && Array.isArray(list) && list.length === 1,
    "issue token target scope could not be verified",
  );
  const target = record(list[0]);
  require(
    target?.full_name === TARGET && target.private === false &&
      target.has_issues === true,
    "issue token target scope could not be verified",
  );
}

async function readExisting(
  request: IssueRequest,
): Promise<{ markers: ExistingIssue[]; replayCaptureIds: Set<string> }> {
  const seen = new Set<number>();
  const markers: ExistingIssue[] = [];
  const replayCaptureIds = new Set<string>();
  let latest = Number.POSITIVE_INFINITY;
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const query = new URLSearchParams({
      state: "all",
      creator: HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR,
      sort: "created",
      direction: "desc",
      per_page: String(LISTING_PAGE_SIZE),
      page: String(page),
    });
    const raw = await request(
      "GET",
      REPOSITORY_API + "/issues?" + query,
      undefined,
      8 * 1_048_576,
    );
    require(
      Array.isArray(raw) && raw.length <= LISTING_PAGE_SIZE,
      "existing issue listing unavailable",
    );
    for (const value of raw) {
      const item = parseIssueItem(value, API_BASE + REPOSITORY_API);
      require(
        item && !seen.has(item.number) && item.createdAt <= latest,
        "existing issue listing changed during pagination",
      );
      seen.add(item.number);
      latest = item.createdAt;
      if (
        item.pullRequest ||
        item.author !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR ||
        record(record(value)?.user)?.type !== "Bot" ||
        !item.firstLine.startsWith(MARKER_PREFIX)
      ) {
        continue;
      }
      const replayMarker = REPLAY_CAPTURE_MARKER.exec(item.firstLine);
      if (replayMarker) {
        require(item.state, "an existing replay issue marker is invalid");
        replayCaptureIds.add(replayMarker[3]);
        continue;
      }
      const m = MARKER.exec(item.firstLine);
      require(
        m && item.state && DAILY_GATEWAY_KINDS.some((kind) => kind === m[1]) &&
          DAILY_GATEWAY_ROUTES.some((route) => route === m[2]) &&
          SHA.test(m[3]),
        "an existing daily issue marker is invalid",
      );
      markers.push({
        state: item.state,
        kind: m[1],
        route: m[2],
        release: m[3],
      });
    }
    if (raw.length < LISTING_PAGE_SIZE) return { markers, replayCaptureIds };
  }
  throw new PublicationError("existing issue listing exceeded its page budget");
}

const KIND_NAMES = {
  gateway_5xx: "gateway server errors",
  unexpected_upstream_stream_end: "unexpected upstream stream endings",
};

function issueFor(
  finding: Finding,
  report: DailyGatewayScanReport,
  run: string,
) {
  const { kind, route, count, release_sha: release } = finding;
  const { start_ms: start, end_ms: end } = report.window;
  const description = KIND_NAMES[kind];
  const window = new Date(start).toISOString() + " to " +
    new Date(end).toISOString();
  return {
    title: "Investigate recurring " + description + " on " + route,
    body: [
      MARKER_PREFIX + "kind=" + kind + " route=" + route + " release=" +
      release + " -->",
      "",
      "Production gateway telemetry recorded " + count + " occurrences on " +
      route + " during " + window + " for release " + release + ".",
      ...(report.coverage === "partial"
        ? ["Count from the bounded telemetry sample."]
        : []),
      "",
      "Investigate the request and response handling for this route under cpp/gateway.",
      "",
      "## Acceptance",
      "",
      "- Identify a gateway-side cause with a deterministic test using synthetic input and mocked upstream behavior.",
      "- Fix the confirmed behavior and preserve existing request and response contracts.",
      "",
      "https://github.com/" + CONTROLLER + "/actions/runs/" + run,
    ].join("\n"),
  };
}

function operationalIssue(
  report: DailyGatewayObservation,
  run: string,
  replaySection: string[] | null,
) {
  let kind, title, details;
  if ("availability" in report) {
    kind = report.availability;
    title = {
      admin_auth: "Gateway monitor credentials need attention",
      origin_availability: "Gateway availability degraded",
      monitor_read: "Gateway monitor could not complete its scan",
    }[report.availability];
    details = availabilityDetails(report);
  } else {
    if (!needsIncidentIssue(report) && replaySection === null) return;
    kind = "incidents";
    title = "Gateway incidents observed without a reproducible repair case";
    details = [
      `Window: ${new Date(report.window.start_ms).toISOString()} to ${
        new Date(report.window.end_ms).toISOString()
      }`,
      ...DAILY_GATEWAY_DISPOSITIONS.map((key) =>
        `${key}: ${report.dispositions[key]}`
      ),
      `Active incident groups: ${report.counts.active_incident_groups}`,
      `Gateway release: ${report.release_sha}`,
      `Coverage: ${report.coverage}`,
      ...(replaySection === null ? [] : ["", ...replaySection]),
    ];
  }
  const marker = MARKER_PREFIX + "operational=" + kind + " -->";
  const body = [
    SENTINEL_SKIP_MARKER,
    marker,
    "",
    ...details,
    "https://github.com/" + CONTROLLER + "/actions/runs/" + run,
  ].join("\n");
  return { marker, body, title };
}

function hasSkipLabel(labels: unknown) {
  return Array.isArray(labels) &&
    labels.some((label) => record(label)?.name === SKIP_LABEL);
}

async function reconcileOperationalIssue(
  request: IssueRequest,
  issue: { marker: string; body: string; title: string },
) {
  const found = await findOpenMarkedIssue(request, REPOSITORY, issue.marker);
  require(found, "existing operational issue listing unavailable");
  const { title, body } = issue;
  if (found.number === null) {
    const number = await createHostedFollowUpIssues(request, REPOSITORY).create(
      {
        title,
        body,
        labels: [SKIP_LABEL],
      },
    );
    require(
      number !== null,
      "operational issue create not verified; reconcile the marker before retrying",
    );
    return { created: number };
  }

  const path = REPOSITORY_API + "/issues/" + found.number;
  const raw = record(await request("PATCH", path, { title, body }));
  const item = parseIssueItem(raw, API_BASE + REPOSITORY_API);
  require(
    raw && item && item.number === found.number && item.state === "open" &&
      !item.pullRequest &&
      item.author === HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR &&
      raw.title === title && raw.body === body,
    "operational issue update not verified",
  );
  // Preserve owner-managed labels. Restore a missing skip label additively.
  if (!hasSkipLabel(raw.labels)) {
    const labels = await request("POST", path + "/labels", {
      labels: [SKIP_LABEL],
    });
    require(hasSkipLabel(labels), "operational issue skip label not verified");
  }
  return { updated: found.number };
}

export async function publishDailyGatewayIssues(
  input: unknown,
  actions: { repository: string | undefined; runId: string | undefined },
  request: IssueRequest,
  replayInput?: unknown,
) {
  const report = parseDailyGatewayObservation(input);
  let replay: ReplayReportV1 | null = null;
  try {
    replay = replayInput === undefined ? null : parseReplayReport(replayInput);
  } catch (error) {
    if (error instanceof InvalidReplayReport) {
      throw new PublicationError("replay report refused");
    }
    throw error;
  }
  const replaySection = replay === null ? null : replaySectionLines(replay);
  const run = actions.runId;
  require(
    deploymentRunsServiceV1(actions.repository, "gatewayMonitor") &&
      run !== undefined && RUN_ID.test(run),
    "daily publisher Actions identity is not trusted",
  );

  const operational = operationalIssue(report, run, replaySection);
  const findings = "findings" in report
    ? report.findings.map((finding) => ({
      ...finding,
      issue: issueFor(finding, report, run),
    }))
    : [];
  const reproducedReplay = replay === null
    ? []
    : replay.results.filter((result) =>
      result.verdict === "reproduced" && SHA.test(result.release_sha)
    );
  if (
    !operational && findings.length === 0 && reproducedReplay.length === 0
  ) {
    return { status: "no_findings", created: [], existing: 0, deferred: 0 };
  }

  await verifyTokenScope(request);
  const operation = operational &&
    await reconcileOperationalIssue(request, operational);
  const existingListing = findings.length > 0 || reproducedReplay.length > 0
    ? await readExisting(request)
    : { markers: [], replayCaptureIds: new Set<string>() };
  const pending = findings.filter((finding) =>
    !existingListing.markers.some((marker) =>
      marker.kind === finding.kind && marker.route === finding.route &&
      (marker.state === "open" || marker.release === finding.release_sha)
    )
  );
  const existing = findings.length - pending.length;
  const replayPending = reproducedReplay.filter((result) =>
    !existingListing.replayCaptureIds.has(result.capture_id)
  );
  if (!operation && pending.length === 0 && replayPending.length === 0) {
    return { status: "unchanged", created: [], existing, deferred: 0 };
  }

  // The workflow serializes publisher jobs and the report parser bounds each
  // distinct kind/route. The release marker survives a partial or retried run.
  pending.sort((a, b) =>
    b.count - a.count || a.route.localeCompare(b.route) ||
    a.kind.localeCompare(b.kind)
  );
  const issuer = createHostedFollowUpIssues(request, REPOSITORY);
  const created: number[] = operation?.created ? [operation.created] : [];
  for (const finding of pending) {
    const number = await issuer.create(finding.issue);
    require(
      number !== null,
      "issue create not verified; reconcile the marker before retrying",
    );
    created.push(number);
  }
  for (const result of replayPending) {
    const issue = replayRepairIssue(replay!, result, run);
    const number = await issuer.create(issue);
    require(
      number !== null,
      "replay issue create not verified; reconcile the marker before retrying",
    );
    created.push(number);
  }
  return {
    status: "published",
    created,
    ...(operation?.updated ? { updated: [operation.updated] } : {}),
    existing,
    deferred: 0,
  };
}

if (import.meta.main) {
  try {
    const raw = Deno.env.get("DAILY_GATEWAY_FINDINGS_JSON");
    require(
      raw && raw.length <= 32 * 1024,
      "daily finding payload missing or oversized",
    );
    const token = Deno.env.get("GH_TOKEN");
    require(
      typeof token === "string" && token.startsWith("ghs_"),
      "scoped App token missing",
    );
    const replayRaw = Deno.env.get("DAILY_GATEWAY_REPLAY_JSON");
    require(
      replayRaw === undefined || replayRaw.length <= 32 * 1024,
      "replay payload oversized",
    );
    const result = await publishDailyGatewayIssues(
      JSON.parse(raw),
      {
        repository: Deno.env.get("GITHUB_REPOSITORY"),
        runId: Deno.env.get("GITHUB_RUN_ID"),
      },
      githubRequest(token),
      replayRaw === undefined || replayRaw === ""
        ? undefined
        : JSON.parse(replayRaw),
    );
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({
      status: "failed",
      reason: error instanceof PublicationError
        ? error.message
        : "daily report or publication refused",
    }));
    Deno.exitCode = 1;
  }
}
