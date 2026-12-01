import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateReceiptV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateVerificationV1,
} from "../contracts/private-gate.ts";
import {
  isGateReceipt,
  isGateTime,
  sameGateValue,
} from "../state/private-gate-store.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type GateResult = PrivateGateVerificationV1<PrivateGateExecutionBindingV1>;
type GateReceipt = PrivateGateReceiptV1<PrivateGateExecutionBindingV1>;

export function terminalPrivateGateReceipt(
  result: GateResult,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  run: PrivateGateRunV1,
): GateReceipt | "invalid" | null {
  if (result.kind === "waiting" || result.kind === "unproven") return null;
  if (
    result.receipt.outcome !== result.kind ||
    !isGateReceipt(result.receipt, request, run)
  ) return "invalid";
  // Private diagnostics are only supplied to the live correction consumer.
  const { version, outcome, aggregateConclusion, jobs, url } = result.receipt;
  return {
    version,
    request,
    run,
    outcome,
    ...(aggregateConclusion === undefined ? {} : { aggregateConclusion }),
    jobs: jobs.map(({ id, name, runnerId, conclusion }) => ({
      id,
      name,
      runnerId,
      conclusion,
    })).sort((a, b) => a.id - b.id),
    url,
  };
}

export function observedPrivateGateRow(
  value: GateState,
  canonical: PrivateGateRunV1,
  duplicates: readonly number[],
  result: GateResult,
  receipt: GateReceipt | null,
  now: () => number,
): PortResultV1<GateState> {
  const unproven = result.kind === "unproven"
    ? { at: now(), reason: result.reason }
    : undefined;
  if (
    unproven !== undefined &&
    (!isGateTime(unproven.at) || unproven.at < value.requestedAt)
  ) return portError("unavailable", "private gate clock precedes this request");
  const { unproven: _closed, ...open } = value;
  const sameRun = sameGateValue(canonical, value.canonical);
  return portOk({
    ...open,
    ...(unproven === undefined ? {} : { unproven }),
    canonical,
    duplicates: [...new Set([...value.duplicates, ...duplicates])]
      .filter((id) => id !== canonical.id).sort((a, b) => a - b),
    receipt: receipt ?? (sameRun ? value.receipt : null),
    commentId: sameRun ? value.commentId : null,
  });
}
