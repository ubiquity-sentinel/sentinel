import { GatewayIncidentAdapter } from "../src/adapters/gateway/incident-adapter.ts";
import { LocalArtifactStore } from "../src/adapters/gateway/store.ts";
import { deploymentRunsServiceV1 } from "../src/contracts/hosted-controller-deployment.ts";
import type { IncidentSummaryV1 } from "../src/contracts/incident.ts";
import { SystemClock } from "../src/contracts/ports.ts";
import { expectRestrictedRef } from "../src/contracts/shared.ts";
import { expectRecord } from "../src/contracts/validation.ts";
import { createGatewayAuthProvider } from "../src/host/providers.ts";
import {
  loadObserveConfig,
  ObserveConfigurationError,
  parseObserveAuthHeaders,
  parseObserveReplayKey,
} from "../src/observe-main.ts";
import {
  hostedIssueThreads,
  issueFirstLine,
  parseIssueItem,
} from "./hosted-autonomy-github-issues.ts";
import { API_BASE } from "./hosted-autonomy-github-listing.ts";
import { HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR as APP } from "./hosted-autonomy-policy.ts";

const ISSUE_MARKER =
  /^<!-- sentinel:gateway-incident:v1 fingerprint=([0-9a-f]{64}) -->$/;
const REF_FIELD = "evidence_ref.ref";
const MAX_OPERATIONS = 18;
type Threads = ReturnType<typeof hostedIssueThreads>;

class IntakeError extends Error {}
function require(value: unknown, message: string): asserts value {
  if (!value) throw new IntakeError(message);
}

function metadata(row: IncidentSummaryV1, baseUrl: string, run: string) {
  // The contract accepts a free-form error label and URL. Only identifiers
  // and a plain route on the configured gateway may enter an issue or title.
  const endpoint = row.provenance.endpoint;
  const path = endpoint.slice(baseUrl.length);
  require(
    /^[A-Za-z][A-Za-z0-9_.-]*$/.test(row.errorType) &&
      (endpoint === baseUrl || endpoint.startsWith(baseUrl + "/")) &&
      !/[^/A-Za-z0-9._~-]/.test(path) &&
      !path.split("/").some((segment) => segment === "." || segment === ".."),
    "incident has non-publishable error or endpoint metadata",
  );
  return {
    incident_id: row.id,
    fingerprint: row.fingerprint,
    severity: row.severity,
    error_type: row.errorType,
    endpoint,
    first_seen_at_ms: row.firstSeenAt,
    last_seen_at_ms: row.lastSeenAt,
    count: row.count,
    failing_revision: row.failingRevision,
    [REF_FIELD]: row.evidenceRef?.ref ?? null,
    "evidence_ref.digest": row.evidenceRef?.digest ?? null,
    gateway_base_url: baseUrl,
    supervisor_run: run,
  };
}

type Incident = ReturnType<typeof metadata>;

// If a fingerprint occurs on multiple pages, publish its newest observation
// once. Ties have a stable outcome independent of gateway pagination order.
function compareObservation(a: Incident, b: Incident) {
  return a.last_seen_at_ms - b.last_seen_at_ms || a.count - b.count ||
    (a[REF_FIELD] ?? "").localeCompare(b[REF_FIELD] ?? "") ||
    a.incident_id.localeCompare(b.incident_id);
}

async function readIncidents(
  adapter: Pick<GatewayIncidentAdapter, "listUnresolvedIncidents">,
  baseUrl: string,
  run: string,
) {
  const incidents = new Map<string, Incident>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 32; page++) {
    const result = await adapter.listUnresolvedIncidents(cursor, 100);
    if (!result.ok) {
      throw new IntakeError(
        "gateway index read failed (" + result.error.kind + ")",
      );
    }
    require(
      result.value.coverage.status === "complete",
      "gateway index coverage is incomplete",
    );
    for (const row of result.value.items) {
      const incident = metadata(row, baseUrl, run);
      const previous = incidents.get(incident.fingerprint);
      if (!previous || compareObservation(incident, previous) > 0) {
        incidents.set(incident.fingerprint, incident);
      }
    }
    cursor = result.value.nextCursor;
    if (cursor === null) {
      return [...incidents.values()].sort((a, b) =>
        a.severity.localeCompare(b.severity) ||
        a.first_seen_at_ms - b.first_seen_at_ms ||
        a.fingerprint.localeCompare(b.fingerprint)
      );
    }
    require(!cursors.has(cursor), "gateway index repeated a cursor");
    cursors.add(cursor);
  }
  throw new IntakeError("gateway index exceeded its page bound");
}

function marker(incident: Incident) {
  return "<!-- sentinel:gateway-incident:v1 fingerprint=" +
    incident.fingerprint + " -->";
}

function field(key: string, value: string | number | null) {
  const text = value === null
    ? "null"
    : key === "supervisor_run"
    ? value
    : "`" + value + "`";
  return "- " + key + ": " + text;
}

function fieldsIn(body: string) {
  const fields = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const match = /^- ([a-z_.]+): /.exec(line);
    if (match) fields.set(match[1], line);
  }
  return fields;
}

function latestRef(body: string) {
  const line = fieldsIn(body).get(REF_FIELD);
  if (line === field(REF_FIELD, null)) return null;
  const ref = line && /^- evidence_ref\.ref: `([^`]+)`$/.exec(line);
  require(ref, "marked issue has no readable capture reference");
  return expectRestrictedRef(ref[1], REF_FIELD);
}

function appendMetadata(body: string, incident: Incident) {
  const previous = fieldsIn(body);
  const lines = Object.entries(incident).flatMap(([key, value]) => {
    const line = field(key, value);
    return previous.get(key) === line ? [] : [line];
  });
  return [body, "", ...lines].join("\n");
}

function readIssue(raw: unknown, repositoryUrl: string) {
  const item = parseIssueItem(raw, repositoryUrl);
  require(item && item.state, "GitHub issue identity is unavailable");
  const row = expectRecord(raw, "issue");
  const user = expectRecord(row.user, "issue.user");
  require(
    typeof user.type === "string",
    "GitHub issue author type is unavailable",
  );
  return {
    ...item,
    owned: item.state === "open" && !item.pullRequest && item.author === APP &&
      user.type === "Bot",
    body: typeof row.body === "string" ? row.body : "",
  };
}

async function readOpenIssues(threads: Threads, repositoryUrl: string) {
  const issues = new Map<string, ReturnType<typeof readIssue>>();
  const seen = new Set<number>();
  let createdAt = 0;
  for await (
    const raw of threads.list("", {
      creator: APP,
      state: "open",
      sort: "created",
      direction: "asc",
    })
  ) {
    const issue = readIssue(raw, repositoryUrl);
    require(
      !seen.has(issue.number) && issue.createdAt >= createdAt,
      "GitHub issue listing shifted",
    );
    seen.add(issue.number);
    createdAt = issue.createdAt;
    const match = ISSUE_MARKER.exec(issue.firstLine);
    if (!issue.owned || !match) continue;
    const existing = issues.get(match[1]);
    if (!existing || issue.number < existing.number) {
      issues.set(match[1], issue);
    }
  }
  return issues;
}

function readComment(raw: unknown, issueUrl: string) {
  const row = expectRecord(raw, "comment");
  const user = expectRecord(row.user, "comment.user");
  require(
    row.issue_url === issueUrl && typeof row.id === "number" &&
      Number.isSafeInteger(row.id) &&
      row.id > 0 && typeof row.body === "string" &&
      typeof user.login === "string" &&
      typeof user.type === "string",
    "GitHub comment identity is unavailable",
  );
  return {
    id: row.id,
    body: row.body,
    owned: user.login === APP && user.type === "Bot",
  };
}

async function ensureComment(
  threads: Threads,
  issueUrl: string,
  number: number,
  incident: Incident,
) {
  const path = "/" + number + "/comments";
  const ref = field(REF_FIELD, incident[REF_FIELD]);
  // A POST can land even if its response or the following PATCH was lost.
  // Only the latest capture comment from the App acknowledges that write.
  let lastCaptureLine: string | undefined;
  let lastId = 0;
  for await (const raw of threads.list(path)) {
    const comment = readComment(raw, issueUrl);
    require(comment.id > lastId, "GitHub comment listing shifted");
    lastId = comment.id;
    const line = issueFirstLine(comment.body);
    if (comment.owned && line?.startsWith("- " + REF_FIELD + ": ")) {
      lastCaptureLine = line;
    }
  }
  if (lastCaptureLine === ref) return false;
  const body = [
    ref,
    field("count", incident.count),
    field("last_seen_at_ms", incident.last_seen_at_ms),
    field("supervisor_run", incident.supervisor_run),
  ].join("\n");
  const saved = readComment(
    await threads.json("POST", path, { body }),
    issueUrl,
  );
  require(
    saved.owned && saved.body === body,
    "GitHub incident comment was not confirmed",
  );
  return true;
}

async function publish(
  incidents: Incident[],
  threads: Threads,
  repositoryUrl: string,
) {
  const counts = { created: 0, commented: 0, deferred: 0 };
  if (!incidents.length) return counts;
  const issues = await readOpenIssues(threads, repositoryUrl);
  for (const incident of incidents) {
    const issue = issues.get(incident.fingerprint);
    const ref = incident[REF_FIELD];
    if (issue && (ref === null || latestRef(issue.body) === ref)) continue;
    if (counts.created + counts.commented >= MAX_OPERATIONS) {
      counts.deferred++;
      continue;
    }
    if (!issue) {
      const title = "Investigate " + incident.error_type + " on " +
        incident.endpoint;
      const body = appendMetadata(marker(incident), incident);
      const saved = readIssue(
        await threads.json("POST", "", { title, body }),
        repositoryUrl,
      );
      require(
        saved.owned && saved.title === title && saved.body === body,
        "GitHub incident issue was not confirmed",
      );
      counts.created++;
      continue;
    }
    const path = "/" + issue.number;
    const readCurrentBody = async () => {
      const current = readIssue(await threads.json("GET", path), repositoryUrl);
      require(
        current.owned && current.number === issue.number &&
          current.firstLine === issue.firstLine,
        "marked GitHub issue changed during intake",
      );
      return current.body;
    };
    const beforeRef = latestRef(await readCurrentBody());
    if (beforeRef === ref) continue;
    if (
      await ensureComment(
        threads,
        repositoryUrl + "/issues" + path,
        issue.number,
        incident,
      )
    ) {
      counts.commented++;
    }
    // Preserve edits made since the listing and keep the first-line marker
    // and all earlier observations. PATCH only the body.
    const currentBody = await readCurrentBody();
    const currentRef = latestRef(currentBody);
    if (currentRef === ref) continue;
    require(
      currentRef === beforeRef,
      "marked GitHub issue capture changed during intake",
    );
    const body = appendMetadata(currentBody, incident);
    const saved = readIssue(
      await threads.json("PATCH", path, { body }),
      repositoryUrl,
    );
    require(
      saved.owned && saved.number === issue.number && saved.body === body,
      "GitHub incident update was not confirmed",
    );
  }
  return counts;
}

export async function runGatewayIncidentIntake(
  env: (key: string) => string | undefined = (key) => Deno.env.get(key),
  transport: typeof fetch = fetch,
) {
  const repository = env("GITHUB_REPOSITORY");
  const runId = env("GITHUB_RUN_ID");
  const temp = env("RUNNER_TEMP");
  const token = env("GH_TOKEN");
  require(
    deploymentRunsServiceV1(repository, "gatewayMonitor") && runId &&
      /^[1-9][0-9]{0,19}$/.test(runId),
    "supervisor run identity is invalid",
  );
  require(temp?.startsWith("/"), "runner temporary directory is unavailable");
  require(token && token.startsWith("ghs_"), "scoped App token is unavailable");
  const config = await loadObserveConfig();
  require(config.adapter.kind === "gateway", "gateway config is unavailable");
  const headers = parseObserveAuthHeaders(
    env("SENTINEL_GATEWAY_AUTH_JSON") ?? "",
  );
  // Every 32-byte value is an AES-256 key. Discard the decoded bytes here.
  parseObserveReplayKey(env("SENTINEL_REPLAY_KEY_B64") ?? "").fill(0);
  const adapter = new GatewayIncidentAdapter({
    config,
    transport,
    auth: createGatewayAuthProvider(() => headers),
    clock: new SystemClock(),
    // Index reads need no store I/O. The launcher never opens this store.
    store: new LocalArtifactStore({
      root: temp + "/sentinel-gateway-incident-intake",
      limits: { totalMaxBytes: 1, artifactMaxBytes: 1, retentionMaxAgeMs: 1 },
    }),
  });
  const run = "https://github.com/" + repository + "/actions/runs/" + runId;
  const incidents = await readIncidents(adapter, config.adapter.baseUrl, run);
  return await publish(
    incidents,
    hostedIssueThreads(config.repository, token, transport),
    API_BASE + "/repos/" + config.repository.owner + "/" +
      config.repository.name,
  );
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runGatewayIncidentIntake()));
  } catch (error) {
    const reason =
      error instanceof IntakeError || error instanceof ObserveConfigurationError
        ? error.message
        : "incident intake read or publication failed";
    console.error(JSON.stringify({ status: "failed", reason }));
    Deno.exitCode = 1;
  }
}
