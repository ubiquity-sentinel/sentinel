import assert from "node:assert/strict";
import {
  replayKeyState,
  selectReplayCaptures,
  shouldCacheReplayVerdict,
} from "../../ops/gateway-replay-scan.ts";

function capture(
  captureId: string,
  caseGroupDigest: string,
  capturedAt: number,
) {
  return { manifest: { captureId, caseGroupDigest, capturedAt } };
}

Deno.test("replay selection considers at most one capture per incident group", () => {
  const captures = [
    capture("newest-judged", "group-a", 4),
    capture("older-sibling", "group-a", 3),
    capture("second-group", "group-b", 2),
    capture("older-second-group", "group-b", 1),
  ];
  const selected = selectReplayCaptures(
    captures,
    new Set(["newest-judged"]),
    20,
  );
  assert.deepEqual(selected.selected.map((item) => item.manifest.captureId), [
    "second-group",
  ]);
  assert.equal(selected.skippedJudged, 1);
});

Deno.test("replay selection applies its count bound after group deduplication", () => {
  const captures = [
    capture("one", "group-a", 3),
    capture("duplicate", "group-a", 2),
    capture("two", "group-b", 1),
  ];
  const selected = selectReplayCaptures(captures, new Set(), 1);
  assert.deepEqual(selected.selected.map((item) => item.manifest.captureId), [
    "one",
  ]);
  assert.equal(selected.skippedJudged, 0);
});

Deno.test("reproduced and transient verdicts remain reportable after a failed publish", () => {
  assert.equal(shouldCacheReplayVerdict("reproduced"), false);
  assert.equal(shouldCacheReplayVerdict("unavailable"), false);
  assert.equal(shouldCacheReplayVerdict("not_reproduced"), true);
  assert.equal(shouldCacheReplayVerdict("unsupported"), true);
  assert.equal(shouldCacheReplayVerdict("expired"), true);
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
