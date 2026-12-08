/**
 * Daily captured-payload replay for the ai.ubq.fi gateway.
 *
 * Enumerates the producer's retained encrypted captures for the same trailing
 * 48-hour window as the metadata sweep, decrypts at most twenty newest captures
 * (one per incident group), materializes each as a private temporary fixture,
 * and runs the gateway's fixed C++ replay consumer. The consumer replays the
 * recorded upstream through the real recorded transport and the real Responses
 * SSE parser.
 *
 * Output is bounded to counts, capture ids and closed verdict/class literals.
 * Request bodies, upstream chunks, ciphertext, keys and consumer error text
 * never reach the run summary, job outputs, issues or logs. Private fixture
 * files exist only under the runner temporary directory and are deleted after
 * each capture.
 */
import {
  type ArtifactStoreLimitsV1,
  LocalArtifactStore,
} from "../src/adapters/gateway/store.ts";
import { sha256Hex } from "../src/adapters/gateway/decrypt-crypto.ts";
import { decryptRetainedGatewayCapture } from "../src/adapters/gateway/decrypt.ts";
import {
  ObserveConfigurationError,
  parseObserveReplayKey,
} from "../src/observe-main.ts";
import {
  concatReplayChunks,
  type GatewayReplayCaptureV1,
  type GatewayReplayManifestV1,
  parseGatewayReplayPageV1,
} from "../src/adapters/gateway/wire.ts";

const DEFAULT_BASE_URL = "https://ai.ubq.fi";
const WINDOW_MS = 48 * 60 * 60 * 1000;
const PAGE_LIMIT = 1;
const MAX_PAGES = 400;
const MAX_CAPTURES = 2_000;
const MAX_TOTAL_CIPHERTEXT_BYTES = 512 * 1024 * 1024;
const MAX_FIXTURE_BODY_BYTES = 50 * 1024 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 20;
const PER_REQUEST_TIMEOUT_MS = 30_000;
const ENUMERATION_TIMEOUT_MS = 300_000;
const CONSUMER_TIMEOUT_MS = 60_000;
const CONSUMER_STDOUT_MAX_BYTES = 16 * 1024;
const CONSUMER_STDERR_MAX_BYTES = 4 * 1024;
const STATE_VERSION = 1;
const STATE_FILE = "state.json";
const CONSUMER_UNAVAILABLE = "consumer_source_unavailable";
const CURSOR = /^[A-Za-z0-9_-]+={0,2}$/;
const CAPTURE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA = /^[0-9a-f]{40}$/;
const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "cf-access-client-id",
  "cf-access-client-secret",
  "user-agent",
]);

export type ReplayVerdict =
  | "reproduced"
  | "not_reproduced"
  | "unavailable"
  | "expired"
  | "unsupported";

export type ReplayKeyStatus = "ready" | "missing" | "invalid";

export interface ReplayResultV1 {
  capture_id: string;
  verdict: ReplayVerdict;
  class: string;
  release_sha: string;
  route: string;
}

export interface ReplayReportV1 {
  version: 1;
  window: { start_ms: number; end_ms: number };
  key_status: ReplayKeyStatus;
  scanned: number;
  selected: number;
  skipped_judged: number;
  counts: Record<ReplayVerdict, number>;
  results: ReplayResultV1[];
  consumer_sha256: string;
}

interface CaptureRecord {
  manifest: GatewayReplayManifestV1;
  capture: GatewayReplayCaptureV1;
}

type ReplayCandidate = {
  manifest: Pick<
    GatewayReplayManifestV1,
    "captureId" | "caseGroupDigest" | "capturedAt"
  >;
};

interface StoredStateV1 {
  version: 1;
  verdicts: Record<
    string,
    { verdict: ReplayVerdict; class: string; at_ms: number }
  >;
}

export function selectReplayCaptures<T extends ReplayCandidate>(
  captures: readonly T[],
  judged: ReadonlySet<string>,
  limit: number,
): { selected: T[]; skippedJudged: number } {
  const selected: T[] = [];
  const seenGroups = new Set<string>();
  let skippedJudged = 0;
  for (const capture of captures) {
    if (selected.length >= limit) break;
    const group = capture.manifest.caseGroupDigest;
    if (seenGroups.has(group)) continue;
    seenGroups.add(group);
    if (judged.has(capture.manifest.captureId)) {
      skippedJudged++;
      continue;
    }
    selected.push(capture);
  }
  return { selected, skippedJudged };
}

export function shouldCacheReplayVerdict(verdict: ReplayVerdict): boolean {
  return verdict === "not_reproduced" || verdict === "unsupported" ||
    verdict === "expired";
}

export function replayKeyState(
  raw: string,
): { bytes: Uint8Array<ArrayBuffer> | null; status: ReplayKeyStatus } {
  try {
    return { bytes: parseObserveReplayKey(raw), status: "ready" };
  } catch (error) {
    if (!(error instanceof ObserveConfigurationError)) throw error;
    return {
      bytes: null,
      status: error.code === "observe_replay_key_missing"
        ? "missing"
        : "invalid",
    };
  }
}

class ReplayFailure extends Error {}

function isPermissionFailure(error: unknown): boolean {
  return error instanceof Deno.errors.NotCapable ||
    error instanceof Deno.errors.PermissionDenied;
}

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_env");
    }
    throw error;
  }
}

function insist(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReplayFailure(message);
}

function record(value: unknown): Record<string, unknown> {
  insist(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "record_expected",
  );
  return value as Record<string, unknown>;
}

function text(value: unknown, maximum: number): string {
  insist(
    typeof value === "string" && value.length > 0 && value.length <= maximum,
    "text_invalid",
  );
  return value;
}

function integer(value: unknown, maximum: number): number {
  insist(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
      value <= maximum,
    "integer_invalid",
  );
  return value;
}

function parseAuthHeaders(raw: string): Record<string, string> {
  insist(raw.length > 0 && raw.length <= 16 * 1024, "gateway_auth_missing");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ReplayFailure("gateway_auth_invalid");
  }
  const input = record(parsed);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    insist(
      AUTH_HEADER_NAMES.has(key) && !Object.hasOwn(headers, key),
      "gateway_auth_invalid",
    );
    const header = text(value, 8192);
    insist(!/\p{Cc}/u.test(header), "gateway_auth_invalid");
    headers[key] = header;
  }
  insist(
    /^Bearer \S+$/.test(headers.authorization ?? ""),
    "gateway_auth_invalid",
  );
  insist(
    Object.hasOwn(headers, "cf-access-client-id") ===
      Object.hasOwn(headers, "cf-access-client-secret"),
    "gateway_auth_invalid",
  );
  return headers;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_LIMIT;
  const value = Number(raw);
  insist(
    Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIMIT,
    "replay_limit_invalid",
  );
  return value;
}

function parseBaseUrl(raw: string | undefined): string {
  const value = raw === undefined || raw === "" ? DEFAULT_BASE_URL : raw;
  insist(
    value === DEFAULT_BASE_URL ||
      /^http:\/\/127\.0\.0\.1:[0-9]{2,5}$/.test(value),
    "replay_base_url_invalid",
  );
  return value;
}

function statePath(stateDir: string): string {
  return stateDir + "/" + STATE_FILE;
}

async function readState(stateDir: string): Promise<StoredStateV1> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(statePath(stateDir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { version: STATE_VERSION, verdicts: {} };
    }
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_read");
    }
    throw new ReplayFailure("state_dir_read");
  }
  try {
    const parsed = record(JSON.parse(raw));
    insist(parsed.version === STATE_VERSION, "state_version");
    const verdicts: StoredStateV1["verdicts"] = {};
    for (const [id, value] of Object.entries(record(parsed.verdicts))) {
      insist(CAPTURE_ID.test(id), "state_capture_id");
      const entry = record(value);
      const verdict = text(entry.verdict, 32) as ReplayVerdict;
      insist(
        verdict === "reproduced" || verdict === "not_reproduced" ||
          verdict === "unsupported" || verdict === "expired",
        "state_verdict",
      );
      verdicts[id] = {
        verdict,
        class: text(entry.class, 64),
        at_ms: integer(entry.at_ms, Number.MAX_SAFE_INTEGER),
      };
    }
    return { version: STATE_VERSION, verdicts };
  } catch (error) {
    if (error instanceof ReplayFailure || error instanceof SyntaxError) {
      return { version: STATE_VERSION, verdicts: {} };
    }
    throw error;
  }
}

async function writeState(
  stateDir: string,
  state: StoredStateV1,
): Promise<void> {
  try {
    await Deno.mkdir(stateDir, { recursive: true });
    const target = statePath(stateDir);
    const temporary = target + ".tmp";
    await Deno.writeTextFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await Deno.rename(temporary, target);
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("state_dir_write");
  }
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  insist(reader !== undefined, "gateway_response_missing");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let body = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      insist(total <= 128 * 1024 * 1024, "gateway_response_oversized");
      body += decoder.decode(part.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  body += decoder.decode();
  try {
    return JSON.parse(body);
  } catch {
    throw new ReplayFailure("gateway_response_invalid");
  }
}

async function enumerateCaptures(
  baseUrl: string,
  headers: Record<string, string>,
  window: { start_ms: number; end_ms: number },
): Promise<{ captures: CaptureRecord[]; pages: number }> {
  const captures: CaptureRecord[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let totalBytes = 0;
  const deadline = Date.now() + ENUMERATION_TIMEOUT_MS;
  for (;;) {
    pages++;
    insist(pages <= MAX_PAGES, "gateway_enumeration_pages");
    insist(Date.now() < deadline, "gateway_enumeration_timeout");
    const query = new URLSearchParams({
      after_ms: String(window.start_ms),
      before_ms: String(window.end_ms),
      limit: String(PAGE_LIMIT),
    });
    if (cursor !== null) query.set("cursor", cursor);
    let response: Response;
    try {
      response = await fetch(
        baseUrl + "/admin/sentinel/replay-captures?" + query,
        {
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
        },
      );
    } catch (error) {
      if (isPermissionFailure(error)) {
        throw new ReplayFailure("permission_denied_net");
      }
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new ReplayFailure("export_timeout");
      }
      throw new ReplayFailure("export_network");
    }
    if (response.status !== 200) {
      throw new ReplayFailure(`export_http_${response.status}`);
    }
    let body: unknown;
    try {
      body = await readJson(response);
    } catch (error) {
      if (error instanceof ReplayFailure) throw error;
      throw new ReplayFailure("export_body");
    }
    let page: ReturnType<typeof parseGatewayReplayPageV1>;
    try {
      page = parseGatewayReplayPageV1(body);
    } catch {
      throw new ReplayFailure("export_payload_invalid");
    }
    for (const capture of page.captures) {
      totalBytes += capture.manifest.ciphertextBytes;
      insist(
        totalBytes <= MAX_TOTAL_CIPHERTEXT_BYTES,
        "gateway_enumeration_bytes",
      );
      captures.push({ manifest: capture.manifest, capture });
      insist(captures.length <= MAX_CAPTURES, "gateway_enumeration_captures");
    }
    if (page.cursor === null) break;
    insist(CURSOR.test(page.cursor), "gateway_enumeration_cursor");
    cursor = page.cursor;
  }
  return { captures, pages };
}

function fixtureRoot(tempRoot: string, captureId: string): string {
  return tempRoot + "/" + captureId;
}

async function removeTree(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch {
    // A missing private fixture is already removed.
  }
}

async function writePrivate(path: string, text: string): Promise<void> {
  try {
    await Deno.writeTextFile(path, text, { mode: 0o600 });
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("fixture_write");
  }
}

async function runConsumer(
  consumer: string,
  fixture: string,
): Promise<{ verdict: ReplayVerdict; class: string }> {
  const command = new Deno.Command(consumer, {
    args: [
      "--request",
      fixture + "/request.json",
      "--upstream",
      fixture + "/upstream.json",
      "--expected",
      fixture + "/expected.json",
    ],
    stdout: "piped",
    stderr: "piped",
    clearEnv: true,
    env: { PATH: "/usr/bin:/bin", TMPDIR: fixture, HOME: fixture },
  });
  let child: Deno.ChildProcess;
  try {
    child = command.spawn();
  } catch (error) {
    return {
      verdict: "unavailable",
      class: isPermissionFailure(error)
        ? "consumer_spawn_denied"
        : "consumer_spawn",
    };
  }
  const timeout = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  }, CONSUMER_TIMEOUT_MS);
  try {
    const output = await child.output();
    const stdout = new TextDecoder().decode(
      output.stdout.slice(0, CONSUMER_STDOUT_MAX_BYTES),
    );
    const stderrBytes =
      output.stderr.slice(0, CONSUMER_STDERR_MAX_BYTES).byteLength;
    if (output.code !== 0) {
      return { verdict: "unavailable", class: "consumer_failed" };
    }
    if (stderrBytes > 0) {
      return { verdict: "unavailable", class: "consumer_stderr" };
    }
    const line = stdout.split("\n")[0] ?? "";
    const parsed = record(JSON.parse(line));
    insist(parsed.version === 1, "consumer_version");
    const verdict = text(parsed.verdict, 32) as ReplayVerdict;
    const classification = text(parsed.class, 64);
    insist(
      verdict === "reproduced" || verdict === "not_reproduced" ||
        verdict === "unavailable" ||
        verdict === "unsupported",
      "consumer_verdict",
    );
    return { verdict, class: classification };
  } catch (error) {
    if (isPermissionFailure(error)) {
      return { verdict: "unavailable", class: "consumer_spawn_denied" };
    }
    return { verdict: "unavailable", class: "consumer_unavailable" };
  } finally {
    clearTimeout(timeout);
  }
}

async function replayCapture(
  consumer: string | null,
  tempRoot: string,
  keyBytes: Uint8Array<ArrayBuffer> | null,
  capture: CaptureRecord,
  nowMs: number,
): Promise<
  { verdict: ReplayVerdict; class: string; releaseSha: string; route: string }
> {
  const manifest = capture.manifest;
  const releaseSha = "";
  const route = "";
  if (manifest.expiresAt <= nowMs) {
    return { verdict: "expired", class: "source_expired", releaseSha, route };
  }
  if (keyBytes === null) {
    return {
      verdict: "unavailable",
      class: "decrypt_failed",
      releaseSha,
      route,
    };
  }
  if (consumer === null) {
    return {
      verdict: "unavailable",
      class: CONSUMER_UNAVAILABLE,
      releaseSha,
      route,
    };
  }
  const fixture = fixtureRoot(tempRoot, manifest.captureId);
  try {
    await Deno.mkdir(fixture, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("runner_temp_write");
  }
  const storeRoot = fixture + "/artifact";
  const limits: ArtifactStoreLimitsV1 = {
    totalMaxBytes: 128 * 1024 * 1024,
    artifactMaxBytes: 64 * 1024 * 1024,
    retentionMaxAgeMs: 24 * 60 * 60 * 1000,
  };
  try {
    const store = new LocalArtifactStore({ root: storeRoot, limits });
    insist((await store.open()).ok, "artifact_store_unavailable");
    const ciphertext = concatReplayChunks(capture.capture);
    const digest = await sha256Hex(ciphertext);
    const incidentId = "provider-00000000-0000-4000-8000-" +
      (await sha256Hex(new TextEncoder().encode(manifest.captureId))).slice(
        0,
        12,
      );
    const ref = "artifact://sentinel/" + incidentId + "/" + manifest.captureId;
    const put = await store.put({
      ref,
      digest,
      ciphertext,
      incidentId,
      captureId: manifest.captureId,
      fingerprint: manifest.fingerprint,
      caseGroupDigest: manifest.caseGroupDigest,
      sourceCapturedAt: manifest.capturedAt,
      sourceExpiresAt: manifest.expiresAt,
      contentType: "application/octet-stream",
      manifest,
    }, nowMs);
    insist(put.ok, "artifact_store_rejected");
    const got = await store.get(ref, nowMs);
    insist(got.ok && got.value !== null, "artifact_store_missing");
    const decrypted = await decryptRetainedGatewayCapture(got.value, keyBytes);
    if (!decrypted.ok) {
      return {
        verdict: "unavailable",
        class: "decrypt_failed",
        releaseSha,
        route,
      };
    }
    const value = decrypted.value;
    const release = SHA.test(value.gitSha) ? value.gitSha : "";
    const endpoint = value.endpoint === "/v1/responses" ||
        value.endpoint === "/v1/chat/completions"
      ? value.endpoint
      : "";
    if (value.metadata.capture_status !== "ready") {
      return {
        verdict: "unavailable",
        class: "capture_incomplete",
        releaseSha: release,
        route: endpoint,
      };
    }
    if (value.upstream.attempts.length === 0) {
      return {
        verdict: "unavailable",
        class: "upstream_trace_empty",
        releaseSha: release,
        route: endpoint,
      };
    }
    if (
      value.upstream.attempts_truncated || value.upstream.bytes_truncated ||
      value.upstream.chunks_truncated
    ) {
      return {
        verdict: "unavailable",
        class: "upstream_trace_truncated",
        releaseSha: release,
        route: endpoint,
      };
    }
    if (value.body.byteLength > MAX_FIXTURE_BODY_BYTES) {
      return {
        verdict: "unsupported",
        class: "request_body_oversized",
        releaseSha: release,
        route: endpoint,
      };
    }
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(value.body);
    } catch {
      return {
        verdict: "unsupported",
        class: "request_body_not_utf8",
        releaseSha: release,
        route: endpoint,
      };
    }
    try {
      JSON.parse(body);
    } catch {
      return {
        verdict: "unsupported",
        class: "request_body_not_json",
        releaseSha: release,
        route: endpoint,
      };
    }
    const request = {
      endpoint: value.endpoint,
      method: value.method,
      contentType: value.contentType ?? "application/json",
      compatibilityHeaders: value.compatibilityHeaders,
      body,
    };
    const expected = {
      capture_id: value.captureId,
      status: value.observation.status,
      failure_kind: value.observation.failureKind,
      client_failure_kind: value.clientObservation.failureKind,
      terminal_type: value.observation.terminalType,
      provider_route: value.observation.providerRoute,
      stream: value.clientObservation.stream,
    };
    await writePrivate(fixture + "/request.json", JSON.stringify(request));
    await writePrivate(
      fixture + "/upstream.json",
      JSON.stringify(value.upstream),
    );
    await writePrivate(fixture + "/expected.json", JSON.stringify(expected));
    const observed = await runConsumer(consumer, fixture);
    return {
      verdict: observed.verdict,
      class: observed.class,
      releaseSha: release,
      route: endpoint,
    };
  } finally {
    await removeTree(fixture);
  }
}

async function main(): Promise<void> {
  const auth = parseAuthHeaders(
    env("SENTINEL_GATEWAY_AUTH_JSON") ?? "",
  );
  const key = replayKeyState(env("SENTINEL_REPLAY_KEY_B64") ?? "");
  const consumerUnavailable = env(
    "GATEWAY_REPLAY_CONSUMER_UNAVAILABLE",
  ) === CONSUMER_UNAVAILABLE;
  const consumer = consumerUnavailable
    ? null
    : env("GATEWAY_REPLAY_CONSUMER") ?? "";
  if (consumer !== null) {
    insist(consumer.length > 0 && consumer.length <= 4096, "consumer_missing");
    try {
      const info = await Deno.stat(consumer);
      insist(info.isFile, "consumer_missing");
    } catch (error) {
      if (isPermissionFailure(error)) {
        throw new ReplayFailure("permission_denied_read");
      }
      throw new ReplayFailure("consumer_missing");
    }
  }
  let consumerDigest: string;
  if (consumer === null) {
    consumerDigest = await sha256Hex(
      new TextEncoder().encode(CONSUMER_UNAVAILABLE),
    );
  } else {
    try {
      consumerDigest = await sha256Hex(await Deno.readFile(consumer));
    } catch (error) {
      if (isPermissionFailure(error)) {
        throw new ReplayFailure("permission_denied_read");
      }
      throw new ReplayFailure("consumer_read");
    }
  }
  const baseUrl = parseBaseUrl(env("GATEWAY_REPLAY_BASE_URL"));
  const limit = parseLimit(env("GATEWAY_REPLAY_LIMIT"));
  const stateDir = env("GATEWAY_REPLAY_STATE_DIR") ??
    ".sentinel-gateway-replay";
  const nowRaw = env("GATEWAY_REPLAY_NOW_MS");
  const nowMs = nowRaw === undefined ? Date.now() : integer(
    Number(nowRaw),
    Number.MAX_SAFE_INTEGER,
  );
  const window = { start_ms: nowMs - WINDOW_MS, end_ms: nowMs };
  const state = await readState(stateDir);
  const { captures, pages } = await enumerateCaptures(baseUrl, auth, window);
  captures.sort((left, right) =>
    right.manifest.capturedAt - left.manifest.capturedAt
  );
  const { selected, skippedJudged } = selectReplayCaptures(
    captures,
    new Set(Object.keys(state.verdicts)),
    limit,
  );
  const tempRoot = (env("RUNNER_TEMP") ?? "/tmp") +
    "/sentinel-gateway-replay-" +
    String(nowMs) + "-" + String(Deno.pid);
  try {
    await Deno.mkdir(tempRoot, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("runner_temp_write");
  }
  const counts: Record<ReplayVerdict, number> = {
    reproduced: 0,
    not_reproduced: 0,
    unavailable: 0,
    expired: 0,
    unsupported: 0,
  };
  const results: ReplayResultV1[] = [];
  try {
    for (const capture of selected) {
      const observed = await replayCapture(
        consumer,
        tempRoot,
        key.bytes,
        capture,
        nowMs,
      );
      counts[observed.verdict]++;
      results.push({
        capture_id: capture.manifest.captureId,
        verdict: observed.verdict,
        class: observed.class,
        release_sha: observed.releaseSha,
        route: observed.route,
      });
      if (shouldCacheReplayVerdict(observed.verdict)) {
        state.verdicts[capture.manifest.captureId] = {
          verdict: observed.verdict,
          class: observed.class,
          at_ms: nowMs,
        };
      }
    }
  } finally {
    await removeTree(tempRoot);
  }
  await writeState(stateDir, state);
  const report: ReplayReportV1 = {
    version: 1,
    window,
    key_status: key.status,
    scanned: captures.length,
    selected: selected.length,
    skipped_judged: skippedJudged,
    counts,
    results,
    consumer_sha256: consumerDigest,
  };
  const json = JSON.stringify(report);
  insist(json.length <= 32 * 1024, "replay_report_oversized");
  const summary = [
    "## Captured gateway payload replay",
    "",
    `Window: ${new Date(window.start_ms).toISOString()} to ${
      new Date(window.end_ms).toISOString()
    }`,
    `Replay key: ${key.status}`,
    `Captures scanned: ${captures.length} in ${pages} pages; selected ${selected.length}; skipped judged ${skippedJudged}`,
    `reproduced: ${counts.reproduced}; not_reproduced: ${counts.not_reproduced}; unavailable: ${counts.unavailable}; expired: ${counts.expired}; unsupported: ${counts.unsupported}`,
    "",
    "Capture ids: " +
    (results.length === 0
      ? "none"
      : results.map((result) =>
        `${result.capture_id} (${result.verdict}/${result.class})`
      ).join(", ")),
    "",
  ].join("\n");
  const outputPath = env("GITHUB_OUTPUT");
  const summaryPath = env("GITHUB_STEP_SUMMARY");
  try {
    if (outputPath) {
      await Deno.writeTextFile(
        outputPath,
        `replay_json=${json}\nreproduced=${counts.reproduced}\nselected=${selected.length}\n`,
        { append: true },
      );
    }
    if (summaryPath) {
      await Deno.writeTextFile(summaryPath, summary, { append: true });
    }
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("report_write");
  }
  console.log(json);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const reason = error instanceof ReplayFailure
      ? error.message
      : "internal_error";
    console.error(JSON.stringify({ status: "blocked", reason }));
    Deno.exitCode = 1;
  }
}
