import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  privateGateKey,
  privateGateRef,
  privateGateRequestForGeneration,
} from "../contracts/private-gate.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateListedRunV1,
  PrivateGateRemoteV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
  PrivateGateUnprovenReasonV1,
  PrivateGateVerificationV1,
} from "../contracts/private-gate.ts";
import { REPEAT_FAILURE_PARK_THRESHOLD } from "../repair/attempt-policy.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import {
  isGateNumber,
  isGateRun,
  sameGateValue,
} from "../state/private-gate-store.ts";

export function privateGateDispatchSettling(
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  pass: { id: string; startedAt: number },
): boolean {
  const last = state.sends.at(-1);
  return state.lastUnsent?.passId === pass.id ||
    state.sends.some((send) =>
      send.passId === pass.id || send.runId !== null
    ) ||
    (last !== undefined && pass.startedAt < last.at + REVIEW_BOUND_MS);
}

export function privateGateUnprovenDecision(
  reason: PrivateGateUnprovenReasonV1,
  failures: number,
): { kind: "parked" | "waiting"; reason: string } {
  return {
    kind: failures >= REPEAT_FAILURE_PARK_THRESHOLD ? "parked" : "waiting",
    reason: reason === "dispatch_unobservable"
      ? "private gate dispatch was not observable"
      : `private gate finished without a verdict: ${reason}`,
  };
}

export interface ObservedRuns {
  canonical: PrivateGateRunV1 | null;
  duplicates: readonly number[];
}

export async function readPrivateGateRuns(
  remote: PrivateGateRemoteV1,
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
): Promise<PortResultV1<ObservedRuns>> {
  const ids = new Set(
    state.sends.map((send) => send.runId).filter(isGateNumber),
  );
  const [listed, acknowledged] = await Promise.all([
    remote.listRuns(state.request),
    Promise.all([...ids].map(async (id) => {
      const run = await remote.readRun(state.request, id);
      if (run.ok && run.value.id !== id) {
        return portError(
          "conflict",
          "private gate acknowledgement identity mismatch",
        );
      }
      return run;
    })),
  ]);
  const known: PrivateGateRunV1[] = [];
  for (const run of acknowledged) {
    if (!run.ok) return run;
    known.push(run.value);
  }
  if (!listed.ok) return listed;
  const ordered = orderRuns(listed.value, known, state.canonical);
  return ordered === null
    ? portError(
      "conflict",
      "private gate run listing contradicts saved state",
    )
    : portOk(ordered);
}

/** GitHub's workflow run number advances on creation and is stable on rerun. */
function orderRuns(
  listed: readonly PrivateGateListedRunV1[],
  acknowledged: readonly PrivateGateRunV1[],
  prior: PrivateGateRunV1 | null,
): ObservedRuns | null {
  if (
    !Array.isArray(listed) || !listed.every(isGateRun) ||
    !acknowledged.every(isGateRun)
  ) {
    return null;
  }
  const known = new Map<number, PrivateGateListedRunV1>(
    listed.map((run) => [run.id, run]),
  );
  if (known.size !== listed.length) return null;
  for (const run of acknowledged) {
    const fromList = known.get(run.id);
    if (
      fromList?.differentCommit ||
      (fromList && fromList.runNumber !== run.runNumber)
    ) {
      return null;
    }
    if (fromList === undefined || fromList.attempt < run.attempt) {
      known.set(run.id, run);
    }
  }
  if (
    new Set([...known.values()].map((run) => run.runNumber)).size !== known.size
  ) {
    return null;
  }
  if (prior !== null) {
    const seen = known.get(prior.id);
    if (
      seen === undefined || seen.differentCommit ||
      seen.runNumber !== prior.runNumber || seen.attempt < prior.attempt
    ) return null;
  }
  const exact = [...known.values()]
    .filter((run) => !run.differentCommit)
    .sort((a, b) => a.runNumber - b.runNumber)[0];
  return {
    canonical: exact === undefined ? null : {
      id: exact.id,
      runNumber: exact.runNumber,
      attempt: exact.attempt,
    },
    duplicates: [...known.keys()].filter((id) => id !== exact?.id),
  };
}

interface EarlierGateVerdict {
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>;
  run: PrivateGateRunV1;
  result: Extract<
    PrivateGateVerificationV1<PrivateGateExecutionBindingV1>,
    { kind: "passed" | "failed" }
  >;
}

/** Reuse of a successor's tree is subject to the same earlier verdicts. */
export async function readEarlierGateVerdict(
  store: PrivateGateStoreV1,
  remote: PrivateGateRemoteV1,
  successor: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
): Promise<PortResultV1<EarlierGateVerdict | null>> {
  const { generation: limit, ...first } = successor;
  if (limit === undefined) return portOk(null);
  first.key = await privateGateKey(first.binding);
  first.ref = privateGateRef(first.key);
  for (
    let generation = 0;
    generation < limit;
    generation++
  ) {
    const request = await privateGateRequestForGeneration(
      first,
      generation,
    );
    const saved = await store.read(request.key);
    if (!saved.ok) return saved;
    const state = saved.value.value;
    if (!state || !sameGateValue(state.request, request)) {
      return portError(
        "unavailable",
        "private gate earlier generation is unavailable",
      );
    }
    if (state.abandoned !== undefined) continue;
    const runs = await readPrivateGateRuns(remote, state);
    if (!runs.ok) return runs;
    const run = runs.value.canonical;
    if (run !== null) {
      const result = await remote.verify(request, run);
      if (result.kind === "waiting") {
        return portError("unavailable", result.reason);
      }
      if (result.kind === "passed") {
        // Verifying this pass may have revealed a strictly earlier result.
        const earlier = await readEarlierGateVerdict(store, remote, request);
        if (!earlier.ok || earlier.value !== null) return earlier;
      }
      if (result.kind === "passed" || result.kind === "failed") {
        return portOk({ state, run, result });
      }
    }
    if (state.unproven === undefined) {
      return portError(
        "unavailable",
        "private gate earlier generation awaits settlement",
      );
    }
  }
  return portOk(null);
}
