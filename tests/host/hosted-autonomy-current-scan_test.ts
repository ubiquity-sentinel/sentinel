import assert from "node:assert/strict";
import {
  CurrentMatrixScan,
  type MatrixReleaseSnapshot,
} from "../../ops/hosted-autonomy-current-scan.ts";
import { GitMaintenanceIndex } from "../../src/state/maintenance-index.ts";
import { DenoGitRunner } from "../../src/state/mod.ts";
import type { GitSha } from "../../src/contracts/brands.ts";
import { HOSTED_RUNTIME_ID } from "../../src/contracts/hosted-supervisor.ts";
import {
  type CurrentMatrixIndexPortV1,
  type CurrentMatrixIndexV1,
  MAINTENANCE_INDEX_PATH,
  MAINTENANCE_INDEX_REF,
} from "../../src/contracts/maintenance-index.ts";
import { gitRun, T0, testGitEnv } from "../state/helpers.ts";
import { canonicalStringify } from "../../src/contracts/canonical.ts";
import { isDeferredCurrentMatrixHistoryBudget } from "../../ops/hosted-autonomy-policy.ts";
import {
  portError,
  portOk,
  type ReleaseHistoryViewV1,
  type StateReadView,
} from "../../src/contracts/ports.ts";
import {
  ARCHIVE,
  blocked,
  captured,
  execution,
  FIRST_RUN,
  GENERATION,
  proof,
  walkRig,
  working,
} from "./hosted-autonomy-history-reach-fixtures.ts";

const index = (root: string, remoteUrl: string) =>
  new GitMaintenanceIndex({
    remoteUrl,
    scratchDir: `${root}/index`,
    runner: new DenoGitRunner(`${root}/git-home`),
  });

Deno.test("current matrix scan resumes authenticated discovery on the next maintenance invocation without rereading its verified prefix", async () => {
  const reads: string[][] = [];
  const rig = await walkRig({
    producers: 120,
    historyStride: 10,
    index,
    rows: [blocked("blocked-oldest", FIRST_RUN, 7001)],
    plans: new Map([[FIRST_RUN, {
      id: 7001,
      digest: ARCHIVE,
      expired: false,
    }]]),
    gitCost: (args) => {
      if (args[0] === "merge-base") {
        reads.push(args);
        return 4000;
      }
      return 0;
    },
  });
  try {
    const first = await captured(rig.walk);
    assert.equal(first.error, null);
    assert.equal(first.value, null);
    const before = reads.length;
    await assert.rejects(rig.walk, /^Error: REACHED 1001 blocked-oldest$/);
    assert(
      reads.length - before < before,
      `second invocation read ${reads.length - before}, first ${before}`,
    );
    console.log(
      JSON.stringify({
        firstReads: before,
        resumedReads: reads.length - before,
      }),
    );
  } finally {
    await rig.cleanup();
  }
});

Deno.test("current matrix cached producer reads preserve the in-flight recovery reserve", async () => {
  let slow = false;
  let ordinaryStarted = false;
  let failure: "none" | "unavailable" | "throw" = "none";
  let failingHead: string | undefined;
  let failedReads = 0;
  let sidecar: GitMaintenanceIndex;
  const rows = [
    blocked("parked-oldest", FIRST_RUN, 7001),
    working("in-flight"),
  ];
  const original = structuredClone(rows);
  const rig = await walkRig({
    producers: 20,
    rows,
    index: (root, remote) => sidecar = index(root, remote),
    settlesNothing: () => {
      ordinaryStarted = true;
      return true;
    },
    gitCost: (args) => slow && args[0] === "merge-base" ? 15_000 : 0,
    wrapState: (state) => {
      const open = state
        .openReleaseHistory as StateReadView["openReleaseHistory"];
      assert(open);
      state.openReleaseHistory = async (input: Parameters<typeof open>[0]) => {
        const opened = await open(input);
        if (!opened.ok) return opened;
        const view = opened.value;
        return portOk<ReleaseHistoryViewV1>({
          ...view,
          readAt: async (head) => {
            if (
              slow && !ordinaryStarted && head === failingHead &&
              failure !== "none"
            ) {
              failedReads++;
              if (failure === "throw") {
                throw new Error("injected producer read failure");
              }
              return portError("unavailable", "injected producer read failure");
            }
            return await view.readAt(head);
          },
        });
      };
    },
  });
  try {
    const warmed = await captured(rig.walk);
    assert.equal(warmed.error, null);
    const saved = await sidecar!.read();
    assert(saved.ok && saved.value.index !== null);
    assert(
      saved.value.index.producers.length >= 18,
      "the warm pass must retain a substantial cached producer prefix",
    );
    slow = true;
    failingHead = saved.value.index.producers.find((row) => row.sequence === 11)
      ?.head;
    assert(failingHead);
    for (const mode of ["none", "unavailable", "throw"] as const) {
      failure = mode;
      ordinaryStarted = false;
      const before = rig.calls.recovered.length;
      const resumed = await captured(rig.walk);
      assert(
        rig.calls.recovered.slice(before).includes(FIRST_RUN + 19),
        `cached parked discovery consumed the in-flight producer's reserved time: ${mode}`,
      );
      assert(
        resumed.error === null ||
          isDeferredCurrentMatrixHistoryBudget(resumed.error),
        String(resumed.error),
      );
      assert.equal(
        failedReads,
        0,
        "no late read may start after the reserve cutoff",
      );
    }
    // Failure before the cutoff remains a real source failure, not empty history
    // or an invented budget deferral. The same warmed cursor remains requestable.
    failingHead = saved.value.index.producers.find((row) => row.sequence === 20)
      ?.head;
    assert(failingHead);
    for (const mode of ["unavailable", "throw"] as const) {
      failure = mode;
      ordinaryStarted = false;
      const failed = await captured(rig.walk);
      assert(failed.error instanceof Error);
      assert.equal(isDeferredCurrentMatrixHistoryBudget(failed.error), false);
    }
    assert.equal(failedReads, 2);
    assert.deepEqual(
      rows,
      original,
      "discovery must preserve pending work and charges",
    );
    const after = await sidecar!.read();
    assert(
      after.ok && after.value.head === saved.value.head,
      "a budget deferral must retain the authenticated cursor",
    );
  } finally {
    await rig.cleanup();
  }
});

Deno.test("current matrix cached producer read-ahead is bounded and keeps the serial result order", async () => {
  const count = 8;
  const head = (sequence: number) =>
    sequence.toString(16).padStart(40, "0") as GitSha;
  const rows = new Map<string, MatrixReleaseSnapshot>();
  for (let sequence = 1; sequence <= count; sequence++) {
    const saved = sequence === 1 ? null : {
      outcome: "healthy" as const,
      execution: execution(FIRST_RUN + sequence),
      observedAt: T0,
    };
    rows.set(head(sequence), {
      status: "found" as const,
      head: head(sequence),
      ref: "refs/heads/sentinel-state/release",
      snapshot: {
        version: "v1",
        kind: "release_state_snapshot",
        stateHead: sequence === 1 ? null : head(sequence - 1),
        sequence,
        updatedAt: T0 + sequence,
        hostedRuntimes: [{
          id: HOSTED_RUNTIME_ID,
          generation: GENERATION,
          execution: null,
          lastExecutionProof: saved,
        }],
      },
    } as unknown as MatrixReleaseSnapshot);
  }
  const current = rows.get(head(count))!;
  let stored: CurrentMatrixIndexV1 | null = null;
  let storedHead: GitSha | null = null;
  const port: CurrentMatrixIndexPortV1 = {
    read: () => Promise.resolve(portOk({ head: storedHead, index: stored })),
    write: (input) => {
      stored = structuredClone(input.index);
      storedHead = head(count);
      return Promise.resolve(
        portOk({ status: "applied" as const, head: storedHead }),
      );
    },
  };
  let active = 0;
  let maxActive = 0;
  const readParent = async (commit: GitSha) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const row = rows.get(commit);
    active--;
    return row === undefined
      ? portError("invalid", "missing historical row")
      : portOk(row);
  };
  const fault = (message: string) => new Error(message);
  const collect = async (readAhead: number) => {
    const scan = await CurrentMatrixScan.open({
      port,
      current,
      readParent,
      fault,
    });
    assert(scan !== null);
    active = 0;
    maxActive = 0;
    const seen: number[] = [];
    for await (const row of scan.walk(() => true, readAhead)) {
      seen.push(row.snapshot.sequence);
    }
    return { seen, maxActive };
  };
  const build = await CurrentMatrixScan.open({
    port,
    current,
    readParent,
    fault,
  });
  assert(build !== null);
  for await (const _row of build.walk(() => true)) {
    // The first pass records the verified range and producer locations.
  }
  await build.save();
  assert(stored !== null);
  const serial = await collect(1);
  const readAhead = await collect(4);
  // The cached walk yields producers newest first, exactly as the serial
  // traversal did; only the independent read-only history reads overlap.
  const expected = Array.from(
    { length: count - 1 },
    (_, index) => count - index,
  );
  assert.deepEqual(serial.seen, expected);
  assert.deepEqual(readAhead.seen, expected);
  assert.equal(serial.maxActive, 1);
  assert(readAhead.maxActive > 1);
  assert(readAhead.maxActive <= 4);
});

Deno.test("current matrix ordinary traversal reads cached producers with bounded read-ahead in order", async () => {
  let active = 0;
  let maxActive = 0;
  const rig = await walkRig({
    producers: 12,
    index,
    rows: [working("in-flight")],
    settlesNothing: () => true,
    wrapState: (state) => {
      const open = state
        .openReleaseHistory as StateReadView["openReleaseHistory"];
      assert(open);
      state.openReleaseHistory = async (input: Parameters<typeof open>[0]) => {
        const opened = await open(input);
        if (!opened.ok) return opened;
        const view = opened.value;
        return portOk<ReleaseHistoryViewV1>({
          ...view,
          readAt: async (head) => {
            active++;
            maxActive = Math.max(maxActive, active);
            try {
              return await view.readAt(head);
            } finally {
              active--;
            }
          },
        });
      };
    },
  });
  try {
    const warm = await captured(rig.walk);
    assert.equal(warm.error, null, String(warm.error));
    const before = rig.calls.recovered.length;
    active = 0;
    maxActive = 0;
    const resumed = await captured(rig.walk);
    assert.equal(resumed.error, null, String(resumed.error));
    assert(maxActive > 1, `expected overlapping reads, saw ${maxActive}`);
    assert(maxActive <= 4, `read-ahead is bounded, saw ${maxActive}`);
    // Every producer pass still consumes the newest-first traversal order.
    assert.deepEqual(
      rig.calls.recovered.slice(before),
      Array.from({ length: 12 }, (_, index) => FIRST_RUN + 11 - index),
    );
  } finally {
    await rig.cleanup();
  }
});

async function git(root: string, cwd: string, args: string[]) {
  const result = await gitRun(cwd, args, testGitEnv(`${root}/home`));
  assert(result.ok, result.stderr);
  return result.stdout.trim();
}

async function appendProducer(root: string, runId: number) {
  const work = `${root}/history-work`;
  const head = await git(root, work, ["rev-parse", "HEAD"]);
  const manifest = JSON.parse(await Deno.readTextFile(`${work}/manifest.json`));
  manifest.stateHead = head;
  manifest.sequence++;
  manifest.updatedAt = T0 + manifest.sequence;
  const paths = [];
  for await (const row of Deno.readDir(`${work}/hostedRuntimes`)) {
    paths.push(row.name);
  }
  assert.equal(paths.length, 1);
  const path = `${work}/hostedRuntimes/${paths[0]}`;
  const runtime = JSON.parse(await Deno.readTextFile(path));
  runtime.lastExecutionProof = proof(runId);
  runtime.updatedAt = manifest.updatedAt;
  await Deno.writeTextFile(path, `${canonicalStringify(runtime)}\n`);
  await Deno.writeTextFile(
    `${work}/manifest.json`,
    `${canonicalStringify(manifest)}\n`,
  );
  await git(root, work, ["add", "-A"]);
  await git(root, work, ["commit", "-q", "-m", "new settled producer"]);
  await git(root, work, [
    "push",
    "-q",
    `${root}/remote.git`,
    "HEAD:refs/heads/sentinel-state/release",
  ]);
}

Deno.test("current matrix scan rechecks late artifacts and observes a new authenticated release-head producer", async () => {
  const old = blocked("old", FIRST_RUN, 7001);
  const initial = structuredClone(old);
  const plans = new Map<
    number,
    { id: number; digest: string; expired: boolean }
  >();
  let sidecar: GitMaintenanceIndex;
  const rig = await walkRig({
    producers: 8,
    index: (root, remote) => sidecar = index(root, remote),
    rows: [old],
    plans,
  });
  try {
    assert.equal((await captured(rig.walk)).error, null);
    const stored = await sidecar!.read();
    assert(stored.ok && stored.value.index !== null);
    assert.equal(
      stored.value.index.ranges.at(-1)?.next?.sequence,
      2,
      "the selected producer remains unexamined until its parent is proved",
    );
    plans.set(FIRST_RUN, { id: 7001, digest: ARCHIVE, expired: false });
    await assert.rejects(rig.walk, /^Error: REACHED 1001 old$/);
    // No cached negative may hide an artifact that appeared later.
    assert.deepEqual(old, initial);
    plans.delete(FIRST_RUN);
    const nextRun = FIRST_RUN + 100;
    await appendProducer(rig.root, nextRun);
    // Change the already-owned pending row to a genuinely new exact binding.
    const next = blocked("old", nextRun, 7002);
    Object.assign(old.record, next.record);
    Object.assign(old.charge, next.charge);
    plans.set(nextRun, { id: 7002, digest: ARCHIVE, expired: false });
    await assert.rejects(rig.walk, /^Error: REACHED 1101 old$/);
    assert.equal(rig.calls.recovered.at(-1), nextRun);
    assert.deepEqual(old, next);
  } finally {
    await rig.cleanup();
  }
});

Deno.test("current matrix scan reconstructs corrupt metadata without losing pending requests or replacing its ref", async () => {
  const plans = new Map<
    number,
    { id: number; digest: string; expired: boolean }
  >();
  const row = blocked("pending", FIRST_RUN, 7001);
  const original = structuredClone(row);
  let sidecar: GitMaintenanceIndex;
  const rig = await walkRig({
    producers: 6,
    rows: [row],
    plans,
    index: (root, remote) => sidecar = index(root, remote),
  });
  try {
    assert.equal((await captured(rig.walk)).error, null);
    const saved = await sidecar!.read();
    assert(saved.ok && saved.value.index !== null);
    const work = `${rig.root}/corrupt-index`;
    await Deno.mkdir(work);
    await git(rig.root, work, ["init", "-q"]);
    await git(rig.root, work, [
      "fetch",
      "-q",
      "--no-auto-gc",
      `${rig.root}/remote.git`,
      MAINTENANCE_INDEX_REF,
    ]);
    await git(rig.root, work, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    const divergent = {
      ...saved.value.index,
      anchor: { ...saved.value.index.anchor, head: "f".repeat(40) },
    };
    for (
      const [mode, body] of [["corrupt", "{}"], [
        "divergent",
        `${canonicalStringify(divergent)}\n`,
      ]]
    ) {
      await Deno.writeTextFile(`${work}/${MAINTENANCE_INDEX_PATH}`, body);
      await git(rig.root, work, ["add", "-A"]);
      await git(rig.root, work, [
        "commit",
        "-q",
        "-m",
        `${mode} derived metadata`,
      ]);
      const changed = await git(rig.root, work, ["rev-parse", "HEAD"]);
      await git(rig.root, work, [
        "push",
        "-q",
        `${rig.root}/remote.git`,
        `HEAD:${MAINTENANCE_INDEX_REF}`,
      ]);
      if (mode === "corrupt") assert.equal((await sidecar!.read()).ok, false);
      plans.set(FIRST_RUN, { id: 7001, digest: ARCHIVE, expired: false });
      await assert.rejects(rig.walk, /^Error: REACHED 1001 pending$/);
      assert.deepEqual(row, original);
      const remote = await git(rig.root, work, [
        "ls-remote",
        `${rig.root}/remote.git`,
        MAINTENANCE_INDEX_REF,
      ]);
      assert(remote.startsWith(`${changed}\t`));
    }
  } finally {
    await rig.cleanup();
  }
});
