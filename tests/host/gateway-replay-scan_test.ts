import assert from "node:assert/strict";
import {
  isCachedNonReplayableClass,
  isCachedReplayableClass,
  main,
  MAX_STATE_BYTES,
  parseStoredState,
  pruneStateEntries,
  rankReplayCandidates,
  replayKeyState,
  type ReplayReportV1,
  selectReplayCandidates,
  shouldCacheConsumerVerdict,
  shouldCacheNonReplayableClass,
} from "../../ops/gateway-replay-scan.ts";
import {
  parseReplayReport,
  replaySectionLines,
} from "../../ops/daily-gateway-replay-report.ts";

import {
  CAPTURED_AT_V2,
  goldenKey,
} from "../adapters/gateway/decrypt-fixtures.ts";
import {
  baseMetadata,
  v2Attempt,
  v2Upstream,
} from "../adapters/gateway/decrypt-test-helpers.ts";
import {
  craftV2Capture,
  standardBase64,
} from "../adapters/gateway/decrypt-crypto-helpers.ts";
import { b64Url } from "../adapters/gateway/helpers.ts";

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

Deno.test("only immutable non-replayable classes are cached", () => {
  for (
    const value of [
      "capture_incomplete",
      "upstream_trace_empty",
      "upstream_trace_truncated",
      "request_body_oversized",
      "request_body_not_utf8",
      "request_body_not_json",
    ]
  ) assert.equal(shouldCacheNonReplayableClass(value), true, value);
  for (
    const value of [
      "decrypt_failed",
      "consumer_source_unavailable",
      "consumer_mime_unsupported",
      "consumer_failed",
      "consumer_spawn_denied",
      "unsupported",
      "expired",
    ]
  ) assert.equal(shouldCacheNonReplayableClass(value), false, value);
  assert.equal(
    isCachedNonReplayableClass("recorded_transport_unavailable"),
    false,
  );
  assert.equal(isCachedNonReplayableClass("not_reproduced"), false);
  assert.equal(isCachedNonReplayableClass("reproduced"), false);
  assert.equal(isCachedReplayableClass("not_reproduced"), true);
  assert.equal(
    isCachedReplayableClass("recorded_transport_unavailable"),
    false,
  );
});

Deno.test("only non-reproduced consumer verdicts are cached", () => {
  assert.equal(shouldCacheConsumerVerdict("not_reproduced"), true);
  for (
    const verdict of [
      "reproduced",
      "unavailable",
      "expired",
      "unsupported",
    ] as const
  ) assert.equal(shouldCacheConsumerVerdict(verdict), false, verdict);
});

Deno.test("stored state drops unknown classes and malformed files", () => {
  const now = 1_000;
  const parsed = parseStoredState(
    JSON.stringify({
      version: 2,
      entries: {
        keep: { class: "not_reproduced", expires_at_ms: now + 10 },
        permanent: { class: "capture_incomplete", expires_at_ms: now + 10 },
        injection: { class: "payload\nSECRET", expires_at_ms: now + 10 },
        limitation: {
          class: "recorded_transport_unavailable",
          expires_at_ms: now + 10,
        },
        expired: { class: "capture_incomplete", expires_at_ms: now },
      },
    }),
    now,
  );
  assert.deepEqual(Object.keys(parsed.entries).sort(), ["keep", "permanent"]);
  assert.deepEqual(parseStoredState("{not json", now), {
    version: 2,
    entries: {},
  });
  assert.deepEqual(
    parseStoredState(
      '{"version":2,"entries":{}}' + " ".repeat(MAX_STATE_BYTES),
      now,
    ),
    { version: 2, entries: {} },
  );
});

Deno.test("v1 state migrates only judged not-reproduced captures", () => {
  const now = 1_000;
  const parsed = parseStoredState(
    JSON.stringify({
      version: 1,
      verdicts: {
        judged: { verdict: "not_reproduced", class: "completed", at_ms: now },
        unsupported: {
          verdict: "unsupported",
          class: "provider_projection_unsupported",
          at_ms: now,
        },
        reproduced: {
          verdict: "reproduced",
          class: "premature_eof",
          at_ms: now,
        },
      },
    }),
    now,
  );
  assert.deepEqual(parsed.entries, {
    judged: { class: "not_reproduced", expires_at_ms: now + 604_800_000 },
  });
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
  assert.throws(() =>
    parseReplayReport({
      version: 2,
      window: { start_ms: 100, end_ms: 200 },
      key_status: "ready",
      scanned: 3,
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
      non_replayable: {},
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

Deno.test("replay scanner preflights unsupported MIME without caching or invoking the consumer", async (t) => {
  const key = goldenKey();
  const root = await Deno.makeTempDir({
    prefix: "gateway-replay-mime-",
    dir: Deno.cwd(),
  });
  const consumer = root + "/consumer.sh";
  const calls = root + "/consumer-calls";
  const originalFetch = globalThis.fetch;
  const originalEnv = Deno.env.get;
  const originalLog = console.log;
  await Deno.writeTextFile(
    consumer,
    `#!/bin/sh
printf 'called\n' >> '${calls}'
printf '%s\n' '{"version":1,"verdict":"unavailable","class":"synthetic_consumer"}'
`,
  );
  await Deno.chmod(consumer, 0o700);
  try {
    const cases = [
      {
        name: "non-stream other",
        stream: false,
        mime: "other",
        status: 200,
        unsupported: true,
      },
      {
        name: "default non-stream other",
        stream: undefined,
        mime: "other",
        status: 200,
        unsupported: true,
      },
      {
        name: "streamed other",
        stream: true,
        mime: "other",
        status: 200,
        unsupported: false,
      },
      {
        name: "non-stream JSON",
        stream: false,
        mime: "application/json",
        status: 200,
        unsupported: false,
      },
      {
        name: "non-stream SSE",
        stream: false,
        mime: "text/event-stream",
        status: 200,
        unsupported: false,
      },
      ...[204, 205, 304].map((status) => ({
        name: `bodyless ${status}`,
        stream: false,
        mime: "other",
        status,
        unsupported: false,
      })),
    ];
    for (const [index, testCase] of cases.entries()) {
      await t.step(testCase.name, async () => {
        const stateDir = root + "/state-" + index;
        const body = new TextEncoder().encode(
          JSON.stringify({ model: "synthetic-model", stream: testCase.stream }),
        );
        const crafted = await craftV2Capture(key, {
          body,
          metadata: baseMetadata({
            upstream: v2Upstream({
              attempts: [v2Attempt({
                status: testCase.status,
                content_type: testCase.mime,
                headers: {
                  "content-type": testCase.mime === "other"
                    ? "text/plain"
                    : testCase.mime,
                },
                chunks_base64: testCase.status === 200 ? ["e30="] : [],
              })],
            }),
          }),
        });
        const manifest = crafted.manifest;
        let fetches = 0;
        globalThis.fetch = () => {
          fetches++;
          return Promise.resolve(Response.json({
            data: [{
              manifest: {
                version: 1,
                capture_id: manifest.captureId,
                fingerprint: manifest.fingerprint,
                case_group_digest: manifest.caseGroupDigest,
                captured_at_ms: manifest.capturedAt,
                expires_at_ms: manifest.expiresAt,
                algorithm: manifest.algorithm,
                compression: manifest.compression,
                iv: manifest.iv,
                chunk_count: manifest.chunkCount,
                ciphertext_bytes: manifest.ciphertextBytes,
              },
              chunks: [b64Url(crafted.ciphertext)],
            }],
            cursor: null,
          }));
        };
        const environment: Record<string, string> = {
          SENTINEL_GATEWAY_AUTH_JSON: JSON.stringify({
            authorization: "Bearer synthetic",
          }),
          SENTINEL_REPLAY_KEY_B64: standardBase64(key),
          GATEWAY_REPLAY_CONSUMER: consumer,
          GATEWAY_REPLAY_NOW_MS: String(CAPTURED_AT_V2 + 1),
          GATEWAY_REPLAY_STATE_DIR: stateDir,
          RUNNER_TEMP: root,
        };
        Deno.env.get = (name) => environment[name];
        let report: ReplayReportV1 | undefined;
        console.log = (line) => {
          report = JSON.parse(String(line));
        };
        for (let run = 0; run < 2; run++) {
          await Deno.writeTextFile(calls, "");
          await main();
          assert.ok(report);
          assert.equal(report.scanned, 1);
          assert.equal(report.skipped_judged, 0);
          const expectedCount = testCase.unsupported ? 0 : 1;
          assert.equal(report.replayable, expectedCount);
          assert.equal(report.replayed, expectedCount);
          assert.deepEqual(
            report.non_replayable,
            testCase.unsupported ? { consumer_mime_unsupported: 1 } : {},
          );
          assert.deepEqual(
            report.non_replayable_sample,
            testCase.unsupported
              ? [{
                capture_id: manifest.captureId,
                class: "consumer_mime_unsupported",
              }]
              : [],
          );
          assert.equal(
            await Deno.readTextFile(calls),
            testCase.unsupported ? "" : "called\n",
          );
          assert.deepEqual(
            JSON.parse(await Deno.readTextFile(stateDir + "/state.json"))
              .entries,
            {},
          );
          assert.deepEqual(
            report.results.map((result) => result.class),
            testCase.unsupported ? [] : ["synthetic_consumer"],
          );
        }
        assert.equal(fetches, 2);
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalEnv;
    console.log = originalLog;
    await Deno.remove(root, { recursive: true });
  }
});
