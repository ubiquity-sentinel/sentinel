/**
 * Daily captured-payload replay for the ai.ubq.fi gateway.
 *
 * Enumerates the producer's retained encrypted captures for the same trailing
 * 48-hour window as the metadata sweep, decrypts and classifies every capture
 * in process, then ranks complete replayable captures newest-first (one per
 * incident group) and sends at most twenty to the gateway's fixed C++ consumer.
 * The consumer replays the recorded upstream through the real recorded
 * transport and the real Responses SSE parser.
 *
 * Output is bounded to counts, capture ids and closed verdict/class literals.
 * Request bodies, upstream chunks, ciphertext, keys and consumer error text
 * never reach the run summary, job outputs, issues or logs. Private fixture
 * files exist only under the runner temporary directory and are deleted after
 * each capture.
 */
import type { StoredArtifactV1 } from "../src/adapters/gateway/store.ts";
import { sha256Hex } from "../src/adapters/gateway/decrypt-crypto.ts";
import {
  decryptRetainedGatewayCapture,
  type RetainedGatewayCaptureV1,
} from "../src/adapters/gateway/decrypt.ts";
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
const STATE_FILE = "state.json";
const MAX_STATE_ENTRIES = 2_048;
export const MAX_STATE_BYTES = 1024 * 1024;
const NON_REPLAYABLE_SAMPLE_LIMIT = 12;
const CONSUMER_UNAVAILABLE = "consumer_source_unavailable";
const CURSOR = /^[A-Za-z0-9_-]+={0,2}$/;
const CAPTURE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CLASS = /^[a-z0-9_]{1,64}$/;
const SHA = /^[0-9a-f]{40}$/;
const AUTH_HEADER_NAMES = new Set([
  "authorization",
  "cf-access-client-id",
  "cf-access-client-secret",
  "user-agent",
]);
const PERMANENT_NON_REPLAYABLE = new Set([
  "capture_incomplete",
  "upstream_trace_empty",
  "upstream_trace_truncated",
  "request_body_oversized",
  "request_body_not_utf8",
  "request_body_not_json",
]);
const CACHE_CLASSES = new Set([
  ...PERMANENT_NON_REPLAYABLE,
  "not_reproduced",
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

export interface NonReplayableSampleV1 {
  capture_id: string;
  class: string;
}

export interface ReplayReportV1 {
  version: 2;
  window: { start_ms: number; end_ms: number };
  key_status: ReplayKeyStatus;
  scanned: number;
  replayable: number;
  replayed: number;
  skipped_judged: number;
  counts: Record<ReplayVerdict, number>;
  non_replayable: Record<string, number>;
  non_replayable_sample: NonReplayableSampleV1[];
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

interface StoredStateEntryV2 {
  class: string;
  expires_at_ms: number;
}

export interface StoredStateV2 {
  version: 2;
  entries: Record<string, StoredStateEntryV2>;
}

interface ReplayableCapture extends CaptureRecord {
  value: RetainedGatewayCaptureV1;
}

export function rankReplayCandidates<T extends ReplayCandidate>(
  captures: readonly T[],
): T[] {
  const sorted = [...captures].sort((left, right) =>
    right.manifest.capturedAt - left.manifest.capturedAt ||
    left.manifest.captureId.localeCompare(right.manifest.captureId)
  );
  const seenGroups = new Set<string>();
  const ranked: T[] = [];
  for (const capture of sorted) {
    const group = capture.manifest.caseGroupDigest;
    if (seenGroups.has(group)) continue;
    seenGroups.add(group);
    ranked.push(capture);
  }
  return ranked;
}

export function selectReplayCandidates<T extends ReplayCandidate>(
  captures: readonly T[],
  limit: number,
): T[] {
  return rankReplayCandidates(captures).slice(0, limit);
}

export function shouldCacheNonReplayableClass(value: string): boolean {
  return PERMANENT_NON_REPLAYABLE.has(value);
}

export function shouldCacheConsumerVerdict(verdict: ReplayVerdict): boolean {
  return verdict === "not_reproduced";
}

export function isCachedNonReplayableClass(value: string): boolean {
  return PERMANENT_NON_REPLAYABLE.has(value);
}

export function isCachedReplayableClass(value: string): boolean {
  return value === "not_reproduced";
}

export function pruneStateEntries(
  entries: Readonly<Record<string, StoredStateEntryV2>>,
  nowMs: number,
  maximum = MAX_STATE_ENTRIES,
): Record<string, StoredStateEntryV2> {
  const live = Object.entries(entries).filter(([, entry]) =>
    entry.expires_at_ms > nowMs
  ).sort((left, right) =>
    right[1].expires_at_ms - left[1].expires_at_ms ||
    left[0].localeCompare(right[0])
  ).slice(0, maximum);
  return Object.fromEntries(live);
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

export function parseStoredState(raw: string, nowMs: number): StoredStateV2 {
  const empty = (): StoredStateV2 => ({ version: 2, entries: {} });
  if (raw.length > MAX_STATE_BYTES) return empty();
  try {
    const parsed = record(JSON.parse(raw));
    const entries: Record<string, StoredStateEntryV2> = {};
    if (parsed.version === 2) {
      for (const [id, value] of Object.entries(record(parsed.entries))) {
        insist(CAPTURE_ID.test(id), "state_capture_id");
        const entry = record(value);
        const className = text(entry.class, 64);
        const expiresAt = integer(
          entry.expires_at_ms,
          Number.MAX_SAFE_INTEGER,
        );
        if (!CACHE_CLASSES.has(className)) continue;
        entries[id] = { class: className, expires_at_ms: expiresAt };
      }
    } else if (parsed.version === 1) {
      for (const [id, value] of Object.entries(record(parsed.verdicts))) {
        insist(CAPTURE_ID.test(id), "state_capture_id");
        const entry = record(value);
        if (text(entry.verdict, 32) !== "not_reproduced") continue;
        const expiresAt = integer(entry.at_ms, Number.MAX_SAFE_INTEGER) +
          7 * 24 * 60 * 60 * 1000;
        entries[id] = { class: "not_reproduced", expires_at_ms: expiresAt };
      }
    } else {
      throw new ReplayFailure("state_version");
    }
    return {
      version: 2,
      entries: pruneStateEntries(entries, nowMs),
    };
  } catch (error) {
    if (error instanceof ReplayFailure || error instanceof SyntaxError) {
      return empty();
    }
    throw error;
  }
}

async function readState(
  stateDir: string,
  nowMs: number,
): Promise<StoredStateV2> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(statePath(stateDir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { version: 2, entries: {} };
    }
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_read");
    }
    throw new ReplayFailure("state_dir_read");
  }
  return parseStoredState(raw, nowMs);
}

async function writeState(
  stateDir: string,
  state: StoredStateV2,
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
    insist(CLASS.test(classification), "consumer_class");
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

async function decryptCapture(
  capture: CaptureRecord,
  keyBytes: Uint8Array<ArrayBuffer>,
  nowMs: number,
): Promise<RetainedGatewayCaptureV1 | null> {
  try {
    const ciphertext = concatReplayChunks(capture.capture);
    const digest = await sha256Hex(ciphertext);
    const incidentId = "provider-00000000-0000-4000-8000-" +
      (await sha256Hex(new TextEncoder().encode(capture.manifest.captureId)))
        .slice(0, 12);
    const artifact: StoredArtifactV1 = {
      ref: "artifact://sentinel/" + incidentId + "/" +
        capture.manifest.captureId,
      digest: digest as StoredArtifactV1["digest"],
      sizeBytes: ciphertext.byteLength,
      expiresAt: nowMs + 24 * 60 * 60 * 1000,
      retainedAt: nowMs,
      sourceExpiresAt: capture.manifest.expiresAt,
      sourceCapturedAt: capture.manifest.capturedAt,
      incidentId,
      captureId: capture.manifest.captureId,
      fingerprint: capture.manifest.fingerprint,
      caseGroupDigest: capture.manifest.caseGroupDigest,
      contentType: "application/octet-stream",
      ciphertext,
      manifest: capture.manifest,
    };
    const decrypted = await decryptRetainedGatewayCapture(artifact, keyBytes);
    return decrypted.ok ? decrypted.value : null;
  } catch {
    return null;
  }
}

type CaptureClassification =
  | { replayable: true; value: RetainedGatewayCaptureV1 }
  | { replayable: false; class: string };

function classifyDecryptedCapture(
  capture: CaptureRecord,
  value: RetainedGatewayCaptureV1,
  nowMs: number,
): CaptureClassification {
  if (capture.manifest.expiresAt <= nowMs) {
    return { replayable: false, class: "expired" };
  }
  if (value.metadata.capture_status !== "ready") {
    return { replayable: false, class: "capture_incomplete" };
  }
  if (value.upstream.attempts.length === 0) {
    return { replayable: false, class: "upstream_trace_empty" };
  }
  if (
    value.upstream.attempts_truncated || value.upstream.bytes_truncated ||
    value.upstream.chunks_truncated
  ) {
    return { replayable: false, class: "upstream_trace_truncated" };
  }
  if (value.body.byteLength > MAX_FIXTURE_BODY_BYTES) {
    return { replayable: false, class: "request_body_oversized" };
  }
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(value.body);
  } catch {
    return { replayable: false, class: "request_body_not_utf8" };
  }
  let stream: boolean;
  try {
    stream = JSON.parse(body)?.stream === true;
  } catch {
    return { replayable: false, class: "request_body_not_json" };
  }
  if (
    !stream &&
    value.upstream.attempts.some((attempt) =>
      attempt.content_type === "other" && attempt.status !== null &&
      ![204, 205, 304].includes(attempt.status)
    )
  ) {
    return { replayable: false, class: "consumer_mime_unsupported" };
  }
  return { replayable: true, value };
}

async function replayClassifiedCapture(
  consumer: string | null,
  tempRoot: string,
  capture: ReplayableCapture,
): Promise<
  { verdict: ReplayVerdict; class: string; releaseSha: string; route: string }
> {
  const value = capture.value;
  const releaseSha = SHA.test(value.gitSha) ? value.gitSha : "";
  const route = value.endpoint === "/v1/responses" ||
      value.endpoint === "/v1/chat/completions"
    ? value.endpoint
    : "";
  if (consumer === null) {
    return {
      verdict: "unavailable",
      class: CONSUMER_UNAVAILABLE,
      releaseSha,
      route,
    };
  }
  const fixture = fixtureRoot(tempRoot, capture.manifest.captureId);
  try {
    await Deno.mkdir(fixture, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (isPermissionFailure(error)) {
      throw new ReplayFailure("permission_denied_write");
    }
    throw new ReplayFailure("runner_temp_write");
  }
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(value.body);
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
      releaseSha,
      route,
    };
  } finally {
    await removeTree(fixture);
  }
}

function addCount(counts: Record<string, number>, value: string): void {
  counts[value] = (counts[value] ?? 0) + 1;
}

async function classifyCaptures(
  captures: readonly CaptureRecord[],
  state: StoredStateV2,
  keyBytes: Uint8Array<ArrayBuffer> | null,
  nowMs: number,
): Promise<{
  replayable: ReplayableCapture[];
  nonReplayable: Record<string, number>;
  sample: NonReplayableSampleV1[];
  skippedJudged: number;
  cachedReplayable: number;
}> {
  const replayable: ReplayableCapture[] = [];
  const nonReplayable: Record<string, number> = {};
  const sample: NonReplayableSampleV1[] = [];
  let skippedJudged = 0;
  let cachedReplayable = 0;
  const addNonReplayable = (captureId: string, value: string) => {
    addCount(nonReplayable, value);
    if (sample.length < NON_REPLAYABLE_SAMPLE_LIMIT) {
      sample.push({ capture_id: captureId, class: value });
    }
  };
  for (const capture of captures) {
    const entry = state.entries[capture.manifest.captureId];
    if (entry !== undefined) {
      skippedJudged += 1;
      if (isCachedNonReplayableClass(entry.class)) {
        addNonReplayable(capture.manifest.captureId, entry.class);
      } else if (isCachedReplayableClass(entry.class)) {
        cachedReplayable += 1;
      }
      continue;
    }
    if (capture.manifest.expiresAt <= nowMs) {
      addNonReplayable(capture.manifest.captureId, "expired");
      continue;
    }
    if (keyBytes === null) {
      addNonReplayable(capture.manifest.captureId, "decrypt_failed");
      continue;
    }
    const value = await decryptCapture(capture, keyBytes, nowMs);
    if (value === null) {
      addNonReplayable(capture.manifest.captureId, "decrypt_failed");
      continue;
    }
    const classification = classifyDecryptedCapture(capture, value, nowMs);
    if (classification.replayable) {
      replayable.push({
        manifest: capture.manifest,
        capture: capture.capture,
        value: classification.value,
      });
      continue;
    }
    addNonReplayable(capture.manifest.captureId, classification.class);
    if (shouldCacheNonReplayableClass(classification.class)) {
      state.entries[capture.manifest.captureId] = {
        class: classification.class,
        expires_at_ms: capture.manifest.expiresAt,
      };
    }
  }
  return {
    replayable,
    nonReplayable,
    sample,
    skippedJudged,
    cachedReplayable,
  };
}

export async function main(): Promise<void> {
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
  const state = await readState(stateDir, nowMs);
  const { captures, pages } = await enumerateCaptures(baseUrl, auth, window);
  const unique = [
    ...new Map(
      captures.map((capture) => [capture.manifest.captureId, capture] as const),
    ).values(),
  ];
  unique.sort((left, right) =>
    right.manifest.capturedAt - left.manifest.capturedAt ||
    left.manifest.captureId.localeCompare(right.manifest.captureId)
  );
  const classified = await classifyCaptures(unique, state, key.bytes, nowMs);
  const ranked = rankReplayCandidates(classified.replayable);
  const selected = ranked.slice(0, limit);
  const replayable = classified.replayable.length +
    classified.cachedReplayable;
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
      const observed = await replayClassifiedCapture(
        consumer,
        tempRoot,
        capture,
      );
      counts[observed.verdict]++;
      results.push({
        capture_id: capture.manifest.captureId,
        verdict: observed.verdict,
        class: observed.class,
        release_sha: observed.releaseSha,
        route: observed.route,
      });
      if (shouldCacheConsumerVerdict(observed.verdict)) {
        state.entries[capture.manifest.captureId] = {
          class: "not_reproduced",
          expires_at_ms: capture.manifest.expiresAt,
        };
      }
    }
  } finally {
    await removeTree(tempRoot);
  }
  state.entries = pruneStateEntries(state.entries, nowMs);
  await writeState(stateDir, state);
  const report: ReplayReportV1 = {
    version: 2,
    window,
    key_status: key.status,
    scanned: unique.length,
    replayable,
    replayed: selected.length,
    skipped_judged: classified.skippedJudged,
    counts,
    non_replayable: classified.nonReplayable,
    non_replayable_sample: classified.sample,
    results,
    consumer_sha256: consumerDigest,
  };
  const json = JSON.stringify(report);
  insist(json.length <= 32 * 1024, "replay_report_oversized");
  const nonReplayableText = Object.entries(classified.nonReplayable)
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([name, count]) => `${name} ${count}`)
    .join("; ") || "none";
  const sampleText = classified.sample
    .map((item) => `${item.capture_id} (${item.class})`)
    .join(", ") || "none";
  const replayedText = results
    .map((result) => `${result.capture_id} (${result.verdict}/${result.class})`)
    .join(", ") || "none";
  const summary = [
    "## Captured gateway payload replay",
    "",
    `Window: ${new Date(window.start_ms).toISOString()} to ${
      new Date(window.end_ms).toISOString()
    }`,
    `Replay key: ${key.status}`,
    `Captures scanned: ${unique.length} in ${pages} pages; replayable: ${replayable}; replayed: ${selected.length}; skipped judged: ${classified.skippedJudged}`,
    `Verdicts: reproduced ${counts.reproduced}; not_reproduced ${counts.not_reproduced}; unavailable ${counts.unavailable}; expired ${counts.expired}; unsupported ${counts.unsupported}`,
    `Non-replayable: ${nonReplayableText}`,
    `Non-replayable sample: ${sampleText}`,
    `Replayed: ${replayedText}`,
    "",
  ].join("\n");
  const outputPath = env("GITHUB_OUTPUT");
  const summaryPath = env("GITHUB_STEP_SUMMARY");
  try {
    if (outputPath) {
      await Deno.writeTextFile(
        outputPath,
        `replay_json=${json}\nreproduced=${counts.reproduced}\nscanned=${unique.length}\nreplayed=${selected.length}\n`,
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
