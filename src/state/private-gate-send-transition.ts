import { canonicalStringify } from "../contracts/canonical.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateSendV1,
  PrivateGateStateV1,
} from "../contracts/private-gate.ts";
import {
  PRIVATE_GATE_SENDS_PER_GENERATION,
  privateGateRequestPending,
} from "../contracts/private-gate.ts";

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

function allowsPrivateGateSendTransition(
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

export function sameGateValue(left: unknown, right: unknown): boolean {
  try {
    return canonicalStringify(left) === canonicalStringify(right);
  } catch {
    return false;
  }
}

export function allowsPrivateGateStateTransition(
  before: GateState | null,
  after: GateState,
): boolean {
  if (before?.abandoned !== undefined) return sameGateValue(before, after);
  if (before === null) {
    return after.lastUnsent === undefined && after.sends.length === 0 &&
      (after.adopted === true
        ? after.receipt !== null || after.unproven !== undefined
        : after.canonical === null);
  }
  if (
    !sameGateValue(after.request, before.request) ||
    (!privateGateRequestPending(before) && privateGateRequestPending(after)) ||
    after.adopted !== before.adopted ||
    after.attributionWorkId !== before.attributionWorkId ||
    (before.unproven !== undefined &&
      after.sends.length !== before.sends.length) ||
    (before.landing !== undefined &&
      !sameGateValue(before.landing, after.landing)) ||
    (before.unproven !== undefined && after.receipt === null &&
      (!sameGateValue(after.unproven, before.unproven) ||
        !sameGateValue(after.canonical, before.canonical))) ||
    after.requestedAt !== before.requestedAt ||
    !allowsPrivateGateSendTransition(before, after)
  ) return false;
  const { canonical: earlier } = before;
  const { canonical: current } = after;
  if (earlier !== null) {
    if (current === null || current.runNumber > earlier.runNumber) return false;
    if (current.id === earlier.id) {
      if (
        current.runNumber !== earlier.runNumber ||
        current.attempt < earlier.attempt
      ) {
        return false;
      }
    } else if (
      current.runNumber === earlier.runNumber ||
      !after.duplicates.includes(earlier.id)
    ) {
      return false;
    }
  }
  if (
    before.duplicates.some((id) =>
      id !== current?.id && !after.duplicates.includes(id)
    )
  ) {
    return false;
  }
  if (sameGateValue(before.canonical, after.canonical)) {
    if (
      before.receipt !== null && !sameGateValue(before.receipt, after.receipt)
    ) {
      return false;
    }
    if (before.commentId !== null && after.commentId === null) return false;
  }
  return true;
}
