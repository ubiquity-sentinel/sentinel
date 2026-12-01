import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateRevisionV1,
  PrivateGateStateV1,
} from "../contracts/private-gate.ts";
import type { StateTreeEntryV1 } from "./state-repair-tier-layout.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type StoredRow = PrivateGateRevisionV1<GateState>;

export async function candidatePath(
  targetId: number,
  baseRef: string,
): Promise<string> {
  return `v1/candidates/${targetId}/${await canonicalStringifySha256(
    baseRef,
  )}.json`;
}

export function candidateAddress(
  state: GateState,
  targetId: number,
  baseRef: string,
): boolean {
  const { binding } = state.request;
  return binding.kind !== "base" && binding.target.id === targetId &&
    binding.baseRef === baseRef;
}

export function candidateInFlight(state: GateState): boolean {
  return state.candidateRetired !== true && state.landing === undefined &&
    state.abandoned === undefined && state.unproven === undefined &&
    state.receipt?.outcome !== "failed";
}

export async function findPriorPrivateGateCandidate(
  entries: readonly StateTreeEntryV1[],
  path: string,
  targetId: number,
  baseRef: string,
  read: (key: string) => Promise<PortResultV1<StoredRow>>,
): Promise<PortResultV1<StoredRow>> {
  const empty = { revision: null, value: null };
  let oldest: StoredRow = empty;
  for (const entry of entries) {
    const match = /^[a-f0-9]{64}\/([a-f0-9]{64})\.json$/.exec(
      entry.path.slice(path.length + 1),
    );
    if (!entry.path.startsWith(path + "/") || match === null) {
      return portError(
        "invalid",
        "private gate candidate index entry is malformed",
      );
    }
    const row = await read(match[1]);
    if (!row.ok) return row;
    const value = row.value.value;
    if (!value || row.value.revision !== entry.sha) {
      return portError(
        "invalid",
        "private gate candidate index does not match its request",
      );
    }
    if (
      candidateAddress(value, targetId, baseRef) &&
      candidateInFlight(value) &&
      (oldest.value === null || value.requestedAt < oldest.value.requestedAt)
    ) {
      oldest = row.value;
    }
  }
  return portOk(oldest);
}
