import assert from "node:assert/strict";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import { parseStepLine } from "../../src/repair/step-line.ts";
import { gitRun } from "../state/helpers.ts";
import { ciFirstRig, taskRecord } from "../repair/ci-first-rig.ts";

function recordable(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === "function") return { callback: true };
    if (item === undefined) return { omitted: true };
    return item;
  }));
}

function observeGithub(port: object, scope: string, effects: unknown[]): void {
  const methods = new Map<string, (...args: unknown[]) => unknown>();
  for (
    let current: object | null = port;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (
      const [name, descriptor] of Object.entries(
        Object.getOwnPropertyDescriptors(current),
      )
    ) {
      if (
        name !== "constructor" && typeof descriptor.value === "function" &&
        !methods.has(name)
      ) methods.set(name, descriptor.value);
    }
  }
  for (const [name, method] of methods) {
    Object.defineProperty(port, name, {
      value: (...args: unknown[]) => {
        effects.push({ github: `${scope}${name}`, args: recordable(args) });
        return Reflect.apply(method, port, args);
      },
    });
  }
}

/** One ordinary reviewed repair using fixture GitHub and actual local Git state. */
async function traceUnenrolledDelivery() {
  const { rig } = await ciFirstRig("unenrolled-effects", {
    checks: {},
    nextStep: "delivery",
    reviewed: true,
    reviewRounds: 1,
  });
  try {
    const effects: unknown[] = [];
    const heads = new Map<string, number>();
    // State commits carry a random nonce. Compare ref identity and CAS order
    // by ordinal while leaving every repository SHA in the state unchanged.
    const stateHead = (head: string | null) => {
      if (head === null) return null;
      if (!heads.has(head)) heads.set(head, heads.size + 1);
      return heads.get(head)!;
    };
    stateHead((await rig.snapshot()).stateHead);
    observeGithub(rig.github, "", effects);
    if (rig.github.nativeQueue !== undefined) {
      observeGithub(rig.github.nativeQueue, "nativeQueue.", effects);
    }
    const write = rig.store.writeRepair.bind(rig.store);
    rig.store.writeRepair = async (snapshot, expectedHead) => {
      effects.push({
        writeRepair: {
          expectedHead: stateHead(expectedHead),
          snapshot: structuredClone({
            ...snapshot,
            stateHead: stateHead(snapshot.stateHead),
          }),
        },
      });
      const outcome = await write(snapshot, expectedHead);
      assert.ok(outcome.ok && outcome.value.status === "applied");
      effects.push({ appliedRepairHead: stateHead(outcome.value.head) });
      return outcome;
    };
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      if (
        typeof args[0] === "string" &&
        args[0].startsWith('{"kind":"sentinel_step",')
      ) {
        const step = parseStepLine(JSON.parse(args[0]));
        assert.ok(step, args[0]);
        const { elapsedMs: _elapsedMs, ...outcome } = step;
        effects.push(outcome);
      }
    };
    const result = await rig.entry().finally(() => {
      console.log = originalLog;
    });
    const snapshot = await rig.snapshot();
    const refs = await gitRun(
      rig.ctx.bare,
      ["for-each-ref", "--format=%(objectname) %(refname)"],
      rig.ctx.env,
    );
    assert.ok(refs.ok, refs.stderr);
    const branches = refs.stdout.trim().split("\n").map((line) => {
      const [sha, ref] = line.split(" ");
      return { head: stateHead(sha), ref };
    });
    assert.equal(result.status, "idle");
    assert.equal(taskRecord(snapshot).nextStep, "delivery");
    assert.equal(snapshot.releaseRequests.length, 1);
    assert.equal(rig.github.calls.filter((call) => call === "merge").length, 1);
    assert.equal(rig.model.requests.length, 0);
    assert.deepEqual(branches.map(({ ref }) => ref), [
      "refs/heads/sentinel-state/repair",
    ]);
    return {
      effects,
      result,
      branches,
      state: { ...snapshot, stateHead: stateHead(snapshot.stateHead) },
    };
  } finally {
    await rig.ctx.cleanup();
  }
}

if (import.meta.main) {
  const trace = await traceUnenrolledDelivery();
  console.log(JSON.stringify(
    { digest: await canonicalStringifySha256(trace), trace },
    null,
    2,
  ));
}

Deno.test("unenrolled reviewed delivery preserves the full ordinary runtime effect trace", async () => {
  // The same fixture ran at 979397bff9 and the merged foundation 1ccfe5ca9a.
  // Running this file directly emits the trace for inspection.
  assert.equal(
    await canonicalStringifySha256(await traceUnenrolledDelivery()),
    "a2144474d3f5ba1e65a04032b873c52cfc1f34fba86da4eab3dfc7af063aeb92",
  );
});
