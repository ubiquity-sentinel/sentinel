import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import {
  type PrivateGateExecutionBindingV1,
  privateGateRequestPending,
  type PrivateGateStateV1,
} from "../contracts/private-gate.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;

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

export function candidateOwnsLane(state: GateState): boolean {
  return state.sends.length > 0 && privateGateRequestPending(state);
}
