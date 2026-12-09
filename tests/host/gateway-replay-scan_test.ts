import assert from "node:assert/strict";
import {
  isCachedNonReplayableClass,
  isCachedReplayableClass,
  pruneStateEntries,
  rankReplayCandidates,
  replayKeyState,
  selectReplayCandidates,
  shouldCacheConsumerVerdict,
  shouldCacheNonReplayableClass,
} from "../../ops/gateway-replay-scan.ts";
import {
  parseReplayReport,
  replaySectionLines,
} from "../../ops/daily-gateway-replay-report.ts";

function capture(
  captureId: string,
  caseGroupDigest: string,
  capturedAt: number,
) {
  return { manifest: { captureId, caseGroupDigest, capturedAt } };
}

Deno.test("replay candidates rank newest first and keep one capture per incident group", () => {
  const ranked = rankReplayCandidates([
    capture("old-group-a", "group-a", 1),
    capture("new-group-b", "group-b", 4),
    capture("newest-group-a", "group-a", 5),
    capture("middle-group-c", "group-c", 3),
  ]);
  assert.deepEqual(ranked.map((item) => item.manifest.captureId), [
    "newest-group-a",
    "new-group-b",
    "middle-group-c",
  ]);
  assert.deepEqual(
    selectReplayCandidates(ranked, 2).map((item) => item.manifest.captureId),
    ["newest-group-a", "new-group-b"],
  );
});

Deno.test("only permanent non-replayable classes are cached", () => {
  for (
    const value of [
      "capture_incomplete",
      "upstream_trace_empty",
      "upstream_trace_truncated",
      "request_body_not_json",
      "unsupported",
      "expired",
    ]
  ) assert.equal(shouldCacheNonReplayableClass(value), true, value);
  for (
    const value of [
      "decrypt_failed",
      "consumer_source_unavailable",
      "consumer_failed",
      "consumer_spawn_denied",
    ]
  ) assert.equal(shouldCacheNonReplayableClass(value), false, value);
  assert.equal(
    isCachedNonReplayableClass("recorded_transport_unavailable"),
    true,
  );
  assert.equal(isCachedNonReplayableClass("not_reproduced"), false);
  assert.equal(isCachedNonReplayableClass("reproduced"), false);
  assert.equal(isCachedReplayableClass("not_reproduced"), true);
  assert.equal(
    isCachedReplayableClass("recorded_transport_unavailable"),
    false,
  );
});

Deno.test("consumer terminal verdicts cache except reproduced and transient failures", () => {
  assert.equal(shouldCacheConsumerVerdict("not_reproduced", "completed"), true);
  assert.equal(
    shouldCacheConsumerVerdict(
      "unsupported",
      "provider_projection_unsupported",
    ),
    true,
  );
  assert.equal(shouldCacheConsumerVerdict("expired", "source_expired"), true);
  assert.equal(
    shouldCacheConsumerVerdict(
      "unavailable",
      "recorded_transport_unavailable",
    ),
    true,
  );
  assert.equal(
    shouldCacheConsumerVerdict("reproduced", "premature_eof"),
    false,
  );
  assert.equal(
    shouldCacheConsumerVerdict("unavailable", "consumer_failed"),
    false,
  );
  assert.equal(
    shouldCacheConsumerVerdict("unavailable", "consumer_spawn_denied"),
    false,
  );
  assert.equal(
    shouldCacheConsumerVerdict("unavailable", "decrypt_failed"),
    false,
  );
});

Deno.test("state cache prunes expired ids and applies a bounded size", () => {
  const now = 1_000;
  const pruned = pruneStateEntries(
    {
      expired: { class: "capture_incomplete", expires_at_ms: now },
      older: { class: "upstream_trace_empty", expires_at_ms: now + 1 },
      middle: { class: "upstream_trace_truncated", expires_at_ms: now + 2 },
      newest: { class: "unsupported", expires_at_ms: now + 3 },
    },
    now,
    2,
  );
  assert.deepEqual(Object.keys(pruned).sort(), ["middle", "newest"]);
});

Deno.test("replay report exposes bounded selection and non-replayable aggregates", () => {
  const report = parseReplayReport({
    version: 2,
    window: { start_ms: 100, end_ms: 200 },
    key_status: "ready",
    scanned: 10,
    replayable: 2,
    replayed: 1,
    skipped_judged: 0,
    counts: {
      reproduced: 0,
      not_reproduced: 0,
      unavailable: 1,
      expired: 0,
      unsupported: 0,
    },
    non_replayable: {
      capture_incomplete: 7,
      upstream_trace_empty: 1,
    },
    non_replayable_sample: [{
      capture_id: "capture-2",
      class: "capture_incomplete",
    }],
    results: [{
      capture_id: "capture-1",
      verdict: "unavailable",
      class: "consumer_failed",
      release_sha: "",
      route: "/v1/responses",
    }],
    consumer_sha256: "c".repeat(64),
  });
  const lines = replaySectionLines(report).join("\n");
  assert.match(lines, /Replay key: ready/);
  assert.match(lines, /replayable: 2; replayed: 1/);
  assert.match(lines, /capture_incomplete 7/);
  assert.match(lines, /capture-2 \(capture_incomplete\)/);
  assert.match(lines, /capture-1 \(unavailable\/consumer_failed\)/);
});

Deno.test("replay report refuses inconsistent aggregate bounds", () => {
  assert.throws(() =>
    parseReplayReport({
      version: 2,
      window: { start_ms: 100, end_ms: 200 },
      key_status: "ready",
      scanned: 2,
      replayable: 2,
      replayed: 0,
      skipped_judged: 0,
      counts: {
        reproduced: 0,
        not_reproduced: 0,
        unavailable: 0,
        expired: 0,
        unsupported: 0,
      },
      non_replayable: { capture_incomplete: 1 },
      non_replayable_sample: [],
      results: [],
      consumer_sha256: "c".repeat(64),
    })
  );
});

Deno.test("replay key shape is reported without failing the scan", () => {
  assert.deepEqual(replayKeyState(""), { bytes: null, status: "missing" });
  assert.deepEqual(replayKeyState("not-a-32-byte-key"), {
    bytes: null,
    status: "invalid",
  });
  const ready = replayKeyState(btoa("k".repeat(32)));
  assert.equal(ready.status, "ready");
  assert.equal(ready.bytes?.length, 32);
});
