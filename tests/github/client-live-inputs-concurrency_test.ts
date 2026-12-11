import assert from "node:assert/strict";
import type { LiveInputsRequestV1 } from "../../src/contracts/live-inputs.ts";
import { GitHubApiClient } from "../../src/github/client.ts";
import { buildLiveInputsChunks } from "../../src/github/client-live-inputs.ts";
import type { HttpResponseV1 } from "../../src/github/http.ts";
import { portOk } from "../../src/contracts/ports.ts";

const REPO = {
  owner: "ubiquity-sentinel",
  name: "sentinel",
  installationId: 42,
};

const BASE = "aafb7ee0598699bb7fb8a72ea133693ed64462da";
const REQUEST: LiveInputsRequestV1 = {
  repository: REPO,
  issues: Array.from({ length: 731 }, (_, index) => index + 1),
  pulls: [],
  branches: ["development"],
};

/** Each drained HTTP wave costs one second of injected, not real, time. */
async function readHotTier(
  outcomes: ReadonlyMap<number, "malformed" | number> = new Map(),
) {
  const chunks = buildLiveInputsChunks(REQUEST)!;
  let now = 0;
  let gateReads = 0;
  const requested: number[] = [];
  const pending: { index: number; finish: () => void }[] = [];
  let wake = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  let returnedWithReadInFlight = false;
  const client = new GitHubApiClient({
    repository: REPO,
    apiBaseUrl: "https://api.github.com",
    auth: { authorizationHeader: () => Promise.resolve(portOk("test")) },
    cooldownGate: {
      beforeRequest: () => {
        gateReads++;
        return Promise.resolve(portOk(undefined));
      },
      recordRateLimit: () => Promise.resolve(portOk(undefined)),
    },
    clock: { now: () => now },
    http: (request) => {
      assert.equal(request.method, "POST");
      assert.equal(new URL(request.url).pathname, "/graphql");
      const query = JSON.parse(request.body!).query;
      const index = chunks.findIndex((chunk) => chunk.query === query);
      assert.ok(index >= 0, "only requested chunks are read");
      requested.push(index);
      peak = Math.max(peak, ++active);
      const repository: Record<string, unknown> = {};
      for (const item of chunks[index].items) {
        repository[item.alias] = item.kind === "issue"
          ? { number: item.number, state: "OPEN" }
          : { target: { oid: BASE } };
      }
      const outcome = outcomes.get(index);
      const response: HttpResponseV1 = {
        status: typeof outcome === "number" ? outcome : 200,
        headers: new Headers({ "retry-after": "30" }),
        bodyText: JSON.stringify({
          data: { repository: outcome === "malformed" ? {} : repository },
        }),
      };
      return new Promise((resolve) => {
        pending.push({
          index,
          finish: () => {
            active--;
            resolve(response);
          },
        });
        wake.resolve();
      });
    },
  });
  let settled = false;
  const read = client.readLiveInputs(REQUEST).finally(() => {
    settled = true;
    wake.resolve();
  });
  const waves: number[][] = [];
  // Flush the real client's finite auth, gate, deadline and parse microtasks.
  // No real delay or wall-clock speed assertion is involved.
  const flush = async () => {
    for (let index = 0; index < 100; index++) await Promise.resolve();
  };
  while (!settled) {
    await wake.promise;
    wake = Promise.withResolvers<void>();
    await flush();
    if (settled) break;
    if (pending.length === 0) continue;
    assert.ok(waves.length < chunks.length * 2, "bounded reads and retries");
    const wave = pending.splice(0);
    waves.push(wave.map((entry) => entry.index));
    now += 1_000;
    // Complete siblings in reverse order to exercise deterministic merging.
    for (const entry of wave.reverse()) {
      entry.finish();
      await flush();
      returnedWithReadInFlight ||= settled && active > 0;
    }
  }
  const result = await read;
  assert.equal(
    returnedWithReadInFlight,
    false,
    "drain siblings before returning",
  );
  assert.equal(active, 0, "no HTTP read outlives the batch, even on failure");
  assert.equal(pending.length, 0);
  return {
    result,
    requested,
    peak,
    waves,
    elapsed: now,
    gateReads,
  };
}

Deno.test("live inputs concurrency: a hot tier takes five bounded waves instead of eight serial reads", async () => {
  const { result, requested, peak, waves, elapsed, gateReads } =
    await readHotTier();
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.equal(peak, 2);
  assert.deepEqual(waves, [[0], [1, 2], [3, 4], [5, 6], [7]]);
  assert.equal(elapsed, 5_000, "serial chunk reads cost 8,000 fake ms");
  assert.deepEqual(requested, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(gateReads, 2 * requested.length, "gated before and after auth");
  assert.deepEqual(
    result.value.issues,
    REQUEST.issues.map((number) => ({
      number,
      state: "open",
    })),
  );
  assert.deepEqual(result.value.branches, [{
    branch: "development",
    tip: BASE,
  }]);
});

Deno.test("live inputs concurrency: a failed first chunk still stops before fan-out", async () => {
  for (const outcome of [500, 429, "malformed"] as const) {
    const { result, requested, peak } = await readHotTier(
      new Map([[0, outcome]]),
    );
    assert.equal(result.ok, false);
    assert.deepEqual(requested, [0]);
    assert.equal(peak, 1);
  }
});

Deno.test("live inputs concurrency: a failed wave is drained and no later chunks or partial success escape", async () => {
  for (const outcome of [500, 429, "malformed"] as const) {
    for (const failed of [1, 2]) {
      const { result, requested, peak, waves } = await readHotTier(
        new Map([[failed, outcome]]),
      );
      assert.equal(
        result.ok,
        false,
        "a successful sibling is not partial success",
      );
      if (!result.ok && outcome === 429) {
        assert.equal(result.error.kind, "rate_limited");
      }
      assert.deepEqual(requested, [0, 1, 2]);
      assert.deepEqual(waves, [[0], [1, 2]]);
      assert.equal(peak, 2);
    }
  }
});

Deno.test("live inputs concurrency: retries share the chunk's slot and do not start later waves", async () => {
  const { result, requested, peak } = await readHotTier(new Map([[1, 503]]));
  assert.equal(result.ok, false);
  assert.deepEqual(
    requested,
    [0, 1, 2, 1],
    "only the failed chunk retries once",
  );
  assert.equal(peak, 2);
});
