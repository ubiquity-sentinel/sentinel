/** The production chunk reader over fake ports, without HTTP or credentials. */
import assert from "node:assert/strict";
import { expectGitSha } from "../../src/contracts/validation.ts";
import type { LiveInputsV1 } from "../../src/contracts/live-inputs.ts";
import {
  portError,
  portOk,
  type PortResultV1,
} from "../../src/contracts/ports.ts";
import {
  buildLiveInputsChunks,
  type LiveInputsChunkV1,
  readLiveInputsChunks,
} from "../../src/github/client-live-inputs.ts";

const BASE = expectGitSha("aafb7ee0598699bb7fb8a72ea133693ed64462da", "$");
const repository = { owner: "ubiquity", name: "example", installationId: 7 };

function chunks(count: number) {
  const result = buildLiveInputsChunks({
    repository,
    issues: Array.from({ length: count }, (_, index) => index + 1),
    pulls: Array.from({ length: count }, (_, index) => index + 1_000),
    branches: ["development"],
  });
  assert.ok(result !== null);
  return result;
}

function answer(chunk: LiveInputsChunkV1): LiveInputsV1 {
  return {
    issues: chunk.items.filter((item) => item.kind === "issue").map((item) => ({
      number: item.number,
      state: "open",
    })),
    pulls: chunk.items.filter((item) => item.kind === "pull").map((item) => ({
      number: item.number,
      pull: null,
    })),
    branches: chunk.items.filter((item) => item.kind === "branch").map((
      item,
    ) => ({
      branch: item.branch,
      tip: BASE,
    })),
  };
}

Deno.test("live chunk scheduler: 60 records use one wave instead of two serial reads", async () => {
  const pending: (() => void)[] = [];
  let elapsed = 0;
  let calls = 0;
  const result = await readLiveInputsChunks(chunks(60), async (chunk) => {
    calls++;
    await new Promise<void>((resolve) => {
      if (pending.length === 0) {
        queueMicrotask(() => {
          elapsed += 1_000;
          for (const resume of pending.splice(0)) resume();
        });
      }
      pending.push(resolve);
    });
    return portOk(answer(chunk));
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(calls, 2, "still exactly two bounded GraphQL chunks");
  assert.equal(result.value.issues.length, 60);
  assert.equal(result.value.pulls.length, 60);
  assert.deepEqual(result.value.branches, [{
    branch: "development",
    tip: BASE,
  }]);
  assert.equal(elapsed, 1_000, "independent requests must overlap");
});

Deno.test("live chunk scheduler: bounded reads merge in request order, not completion order", async () => {
  const input = chunks(250);
  const pending = new Map<
    LiveInputsChunkV1,
    (result: PortResultV1<LiveInputsV1>) => void
  >();
  let active = 0;
  let peak = 0;
  let calls = 0;
  const reading = readLiveInputsChunks(input, async (chunk) => {
    calls++;
    active++;
    peak = Math.max(peak, active);
    try {
      return await new Promise<PortResultV1<LiveInputsV1>>((resolve) =>
        pending.set(chunk, resolve)
      );
    } finally {
      active--;
    }
  });
  // Settle later chunks first. A serial reader would only admit the first.
  for (let turn = 0; turn < input.length; turn++) {
    for (const [chunk, resolve] of [...pending].reverse()) {
      pending.delete(chunk);
      resolve(portOk(answer(chunk)));
    }
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  }
  const result = await reading;
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(peak, 4, "at most four independent chunk reads in flight");
  assert.equal(active, 0);
  assert.equal(calls, input.length);
  assert.deepEqual(
    result.value.issues.map((item) => item.number),
    Array.from({ length: 250 }, (_, index) => index + 1),
  );
  assert.deepEqual(
    result.value.pulls.map((item) => item.number),
    Array.from({ length: 250 }, (_, index) => index + 1_000),
  );
});

Deno.test("live chunk scheduler: failure stops admission, drains reads and returns no partial data", async () => {
  const input = chunks(250);
  const pending: ((result: PortResultV1<LiveInputsV1>) => void)[] = [];
  let settled = false;
  const reading = readLiveInputsChunks(
    input,
    () =>
      new Promise<PortResultV1<LiveInputsV1>>((resolve) =>
        pending.push(resolve)
      ),
  );
  void reading.then(() => settled = true);
  assert.equal(pending.length, 4);
  pending[0](portError("rate_limited", "cooling"));
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  assert.equal(
    settled,
    false,
    "must drain already-started reads before REST fallback",
  );
  for (let index = 1; index < pending.length; index++) {
    pending[index](portOk(answer(input[index])));
  }
  const result = await reading;
  assert.deepEqual(result, portError("rate_limited", "cooling"));
  assert.equal(pending.length, 4, "no further chunks after a known failure");
});

Deno.test("live chunk scheduler: issue-only batches keep serial fail-fast reads", async () => {
  const input = buildLiveInputsChunks({
    repository,
    issues: Array.from({ length: 105 }, (_, index) => index + 1),
    pulls: [],
    branches: ["development"],
  });
  assert.ok(input !== null);
  let calls = 0;
  const result = await readLiveInputsChunks(input, () => {
    calls++;
    return Promise.resolve(portError("auth_failed", "authentication failed"));
  });
  assert.deepEqual(result, portError("auth_failed", "authentication failed"));
  assert.equal(calls, 1);
});

Deno.test("live chunk scheduler: a thrown read drains its peers and fails closed", async () => {
  const input = chunks(250);
  const pending: (() => void)[] = [];
  let calls = 0;
  let settled = false;
  const reading = readLiveInputsChunks(input, async (chunk) => {
    calls++;
    if (chunk === input[0]) throw new Error("private transport detail");
    await new Promise<void>((resolve) => pending.push(resolve));
    return portOk(answer(chunk));
  });
  void reading.then(() => settled = true);
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(calls, 4);
  for (const resume of pending) resume();
  assert.deepEqual(
    await reading,
    portError("unavailable", "live inputs chunk read failed"),
  );
  assert.equal(calls, 4, "a throw must also stop new chunk admission");
});
