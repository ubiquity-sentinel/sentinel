/**
 * Bounded reader and reporter for the daily captured-payload replay report.
 *
 * The replay scan emits counts, capture ids and closed verdict/class literals
 * only. This module refuses every other shape. It never accepts request text,
 * upstream chunks, keys or free-form error text.
 */
import { PUBLIC_CONTROLLER_PROFILE } from "../src/contracts/hosted-controller-deployment.ts";

const CONTROLLER = PUBLIC_CONTROLLER_PROFILE.repository;
const CAPTURE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA = /^[a-f0-9]{40}$/;
const CLASS = /^[a-z0-9_]{1,64}$/;
const ROUTE = /^(\/v1\/responses|\/v1\/chat\/completions|)$/;
const MAX_RESULTS = 20;
export const REPLAY_MARKER_PREFIX = "<!-- sentinel:daily-gateway-failure:v1 ";
export const REPLAY_CAPTURE_MARKER =
  /^<!-- sentinel:daily-gateway-failure:v1 kind=replay_reproduced route=([a-z0-9.]+) release=([a-f0-9]{40}) capture=([A-Za-z0-9_-]{1,128}) -->$/;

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

export class InvalidReplayReport extends Error {}

function insist(condition: unknown): asserts condition {
  if (!condition) throw new InvalidReplayReport();
}

function record(value: unknown): Record<string, unknown> {
  insist(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function safeInteger(value: unknown, maximum: number): number {
  insist(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
      value <= maximum,
  );
  return value;
}

function text(value: unknown, maximum: number): string {
  insist(
    typeof value === "string" && value.length > 0 && value.length <= maximum,
  );
  return value;
}

function verdict(value: unknown): ReplayVerdict {
  insist(
    value === "reproduced" || value === "not_reproduced" ||
      value === "unavailable" ||
      value === "expired" || value === "unsupported",
  );
  return value;
}

function keyStatus(value: unknown): ReplayKeyStatus {
  insist(value === "ready" || value === "missing" || value === "invalid");
  return value;
}

/**
 * A judged result names the release it replayed; an expired, unavailable or
 * unsupported capture may have no release yet (the scanner emits "" before
 * decryption). Any other value must still be one bounded lowercase sha.
 */
function releaseSha(value: unknown, outcome: ReplayVerdict): string {
  insist(typeof value === "string" && value.length <= 40);
  if (value === "") {
    insist(
      outcome === "unavailable" || outcome === "expired" ||
        outcome === "unsupported",
    );
    return "";
  }
  insist(SHA.test(value));
  return value;
}

export function parseReplayReport(input: unknown): ReplayReportV1 {
  const value = record(input);
  insist(value.version === 1);
  const window = record(value.window);
  const start = safeInteger(window.start_ms, Number.MAX_SAFE_INTEGER);
  const end = safeInteger(window.end_ms, Number.MAX_SAFE_INTEGER);
  insist(end >= start);
  const replayKey = keyStatus(value.key_status);
  const countsInput = record(value.counts);
  const counts: Record<ReplayVerdict, number> = {
    reproduced: safeInteger(countsInput.reproduced, MAX_RESULTS),
    not_reproduced: safeInteger(countsInput.not_reproduced, MAX_RESULTS),
    unavailable: safeInteger(countsInput.unavailable, MAX_RESULTS),
    expired: safeInteger(countsInput.expired, MAX_RESULTS),
    unsupported: safeInteger(countsInput.unsupported, MAX_RESULTS),
  };
  insist(Array.isArray(value.results) && value.results.length <= MAX_RESULTS);
  const results: ReplayResultV1[] = [];
  const seen = new Set<string>();
  for (const item of value.results) {
    const result = record(item);
    const captureId = text(result.capture_id, 128);
    insist(CAPTURE_ID.test(captureId) && !seen.has(captureId));
    seen.add(captureId);
    const outcome = verdict(result.verdict);
    const release = releaseSha(result.release_sha, outcome);
    const route = typeof result.route === "string" && ROUTE.test(result.route)
      ? result.route
      : "";
    results.push({
      capture_id: captureId,
      verdict: outcome,
      class: text(result.class, 64),
      release_sha: release,
      route,
    });
    insist(CLASS.test(result.class as string));
  }
  const consumer = text(value.consumer_sha256, 64);
  insist(/^[0-9a-f]{64}$/.test(consumer));
  const scanned = safeInteger(value.scanned, 10_000);
  const selected = safeInteger(value.selected, MAX_RESULTS);
  const skipped = safeInteger(value.skipped_judged, 10_000);
  insist(selected === results.length);
  insist(
    counts.reproduced + counts.not_reproduced + counts.unavailable +
        counts.expired +
        counts.unsupported === results.length,
  );
  return {
    version: 1,
    window: { start_ms: start, end_ms: end },
    key_status: replayKey,
    scanned,
    selected,
    skipped_judged: skipped,
    counts,
    results,
    consumer_sha256: consumer,
  };
}

/** The issue section: counts and capture ids only, never payload text. */
export function replaySectionLines(report: ReplayReportV1): string[] {
  const ids = report.results.map((result) =>
    `${result.capture_id} (${result.verdict}/${result.class})`
  ).join(", ");
  return [
    "## Replay",
    `Window: ${new Date(report.window.start_ms).toISOString()} to ${
      new Date(report.window.end_ms).toISOString()
    }`,
    `Replay key: ${report.key_status}`,
    `Captures scanned: ${report.scanned}; selected: ${report.selected}; skipped already judged: ${report.skipped_judged}`,
    `reproduced: ${report.counts.reproduced}; not_reproduced: ${report.counts.not_reproduced}; unavailable: ${report.counts.unavailable}; expired: ${report.counts.expired}; unsupported: ${report.counts.unsupported}`,
    `Capture ids: ${ids.length === 0 ? "none" : ids}`,
  ];
}

/** One repair intake issue for a reproduced capture. No payload is included. */
export function replayRepairIssue(
  report: ReplayReportV1,
  result: ReplayResultV1,
  run: string,
) {
  const route = result.route === "/v1/responses"
    ? "responses"
    : result.route === "/v1/chat/completions"
    ? "chat.completions"
    : "responses";
  const release = SHA.test(result.release_sha)
    ? result.release_sha
    : report.results
      .find((item) => item.capture_id === result.capture_id)?.release_sha ?? "";
  insist(SHA.test(release));
  const marker = REPLAY_MARKER_PREFIX +
    `kind=replay_reproduced route=${route} release=${release} capture=${result.capture_id} -->`;
  const body = [
    marker,
    "",
    `A captured request replayed against the gateway source at ${release} reproduced a gateway failure classified ${result.class} on the ${route} route.`,
    `Capture id: ${result.capture_id}. The captured request body, upstream chunks and keys are not included.`,
    "",
    "## Acceptance",
    "",
    "- Reproduce the failure deterministically from synthetic input with mocked upstream behavior.",
    "- Fix the confirmed gateway behavior and preserve existing request and response contracts.",
    "",
    `https://github.com/${CONTROLLER}/actions/runs/${run}`,
  ].join("\n");
  return {
    marker,
    title: `Reproduce and fix captured gateway failure ${result.capture_id}`,
    body,
  };
}
