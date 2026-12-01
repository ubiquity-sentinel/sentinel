import { canonicalStringify } from "../contracts/canonical.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateSendV1,
  PrivateGateStateV1,
} from "../contracts/private-gate.ts";
import { PRIVATE_GATE_SENDS_PER_GENERATION } from "../contracts/private-gate.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type SendRefusal = Pick<PrivateGateSendV1, "passId" | "at">;

/** Revoke only the exact unacknowledged tail that never reached the POST. */
export function withoutUnsentPrivateGateSend(
  state: GateState,
  { passId, at }: SendRefusal,
): GateState | null {
  const tail = state.sends.at(-1);
  if (tail?.runId !== null || tail.passId !== passId || tail.at !== at) {
    return null;
  }
  const sends = state.sends.slice(0, -1);
  return {
    ...state,
    sends,
    lastUnsent: { passId, at },
    ...(sends.length === 0 ? { abandoned: { passId } } : {}),
  };
}

export function allowsPrivateGateSendTransition(
  before: GateState,
  after: GateState,
): boolean {
  const refusal = after.lastUnsent;
  if (
    canonicalStringify(before.lastUnsent ?? null) !==
      canonicalStringify(refusal ?? null)
  ) {
    const expected = refusal === undefined
      ? null
      : withoutUnsentPrivateGateSend(before, refusal);
    return expected !== null &&
      canonicalStringify(expected) === canonicalStringify(after);
  }
  if (
    after.sends.length < before.sends.length ||
    after.sends.length > before.sends.length + 1 ||
    (after.sends.length > before.sends.length &&
      (after.sends.length > PRIVATE_GATE_SENDS_PER_GENERATION ||
        before.canonical !== null ||
        before.sends.some((send) => send.runId !== null)))
  ) return false;
  return before.sends.every((send, index) =>
    after.sends[index].passId === send.passId &&
    after.sends[index].at === send.at &&
    (send.runId === null || after.sends[index].runId === send.runId)
  );
}
