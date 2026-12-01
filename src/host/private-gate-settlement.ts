import { type GitSha, isGitSha } from "../contracts/brands.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  PRIVATE_GATE_RUN_PENDING,
  PRIVATE_GATE_SENDS_PER_GENERATION,
  type PrivateGateDecisionV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  type PrivateGatePlanV1,
  privateGateRef,
  privateGateRequestForGeneration,
  privateGateRequestPending,
  type PrivateGateSettlementInputV1,
  type PrivateGateStateV1,
  type PrivateGateStoreV1,
  type PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { isGateTime, sameGateValue } from "../state/private-gate-store.ts";
import type { PrivateGateControllerDeps } from "./private-gate-controller.ts";
import {
  privateGateDispatchSettling,
  readEarlierGateVerdict,
  readPrivateGateRuns,
} from "./private-gate-generations.ts";
import {
  observedPrivateGateRow,
  terminalPrivateGateReceipt,
} from "./private-gate-observation.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
interface SavedRequest {
  revision: GitSha;
  value: GateState;
}
type Recover = (
  subject: PrivateGateSubjectV1,
  saved: SavedRequest,
  plan: PrivateGatePlanV1,
  closed: readonly SavedRequest[],
) => Promise<PrivateGateDecisionV1<PrivateGateExecutionBindingV1>>;

function orderedKeys(keys: readonly string[], cursor: string | null): string[] {
  const order = [...keys].sort();
  if (cursor === null) return order;
  const split = order.findIndex((key) => key > cursor);
  return split < 0 ? order : [...order.slice(split), ...order.slice(0, split)];
}

async function write(
  store: PrivateGateStoreV1,
  saved: SavedRequest,
  next: GateState,
): Promise<boolean> {
  if (sameGateValue(saved.value, next)) return true;
  const updated = await store.write(saved.revision, next);
  return updated.ok && updated.value === "applied";
}

async function recordUnobservable(
  deps: PrivateGateControllerDeps,
  saved: SavedRequest,
): Promise<boolean> {
  const at = deps.clock.now();
  return isGateTime(at) && at >= deps.pass.startedAt &&
    await write(deps.store, saved, {
      ...saved.value,
      unproven: { at, reason: "dispatch_unobservable" },
    });
}

function recoveryEligible(
  deps: PrivateGateControllerDeps,
  value: GateState,
): boolean {
  const { enrollment, pass } = deps;
  const { binding } = value.request;
  return enrollment.admission !== "drain" &&
    enrollment.dispatchCoversPullRequest &&
    value.sends.length < PRIVATE_GATE_SENDS_PER_GENERATION &&
    value.lastUnsent?.passId !== pass.id &&
    sameGateValue(binding.target, enrollment.target) &&
    sameGateValue(binding.gate, enrollment.gate) &&
    binding.workflowPath === enrollment.workflowPath &&
    binding.workflowBlob === enrollment.workflowBlob &&
    binding.event === enrollment.event;
}

async function settleOne(
  deps: PrivateGateControllerDeps,
  saved: SavedRequest,
  deadlineReached: () => boolean,
  recoveries: SavedRequest[],
): Promise<boolean> {
  const { remote, store, pass, clock } = deps;
  const { value } = saved;
  if (value.sends.length === 0) {
    return write(store, saved, { ...value, abandoned: { passId: pass.id } });
  }
  const read = await readPrivateGateRuns(remote, value);
  if (!read.ok || deadlineReached()) return false;
  const { canonical, duplicates } = read.value;
  if (canonical === null) {
    if (duplicates.length > 0) return false;
    if (privateGateDispatchSettling(value, pass)) return true;
    if (recoveryEligible(deps, value)) {
      recoveries.push(saved);
      return true;
    }
    return recordUnobservable(deps, saved);
  }
  const result = await remote.verify(value.request, canonical);
  if (deadlineReached()) return false;
  const receipt = terminalPrivateGateReceipt(result, value.request, canonical);
  if (receipt === "invalid") return false;
  const next = observedPrivateGateRow(
    value,
    canonical,
    duplicates,
    result,
    receipt,
    () => clock.now(),
  );
  if (!next.ok || !await write(store, saved, next.value)) return false;
  return result.kind !== "waiting" ||
    result.reason === PRIVATE_GATE_RUN_PENDING;
}

async function previousUnproven(
  store: PrivateGateStoreV1,
  value: GateState,
): Promise<SavedRequest[] | null> {
  const { generation, ...first } = value.request;
  const closed: SavedRequest[] = [];
  if (generation === undefined) return closed;
  first.key = await privateGateKey(first.binding);
  first.ref = privateGateRef(first.key);
  for (let index = 0; index < generation; index++) {
    const request = await privateGateRequestForGeneration(first, index);
    const read = await store.read(request.key);
    if (
      !read.ok || read.value.value === null || !isGitSha(read.value.revision)
    ) return null;
    const previous = read.value.value;
    if (!sameGateValue(previous.request, request)) return null;
    if (previous.abandoned !== undefined) continue;
    if (previous.unproven === undefined) return null;
    closed.push({ revision: read.value.revision, value: previous });
  }
  return closed;
}

async function recoverOne(
  deps: PrivateGateControllerDeps,
  input: PrivateGateSettlementInputV1,
  saved: SavedRequest,
  recover: Recover,
): Promise<boolean> {
  const { enrollment, remote, git, store, clock } = deps;
  const { value } = saved;
  const { request } = value;
  const subject = await input.recoverySubject(value);
  if (clock.now() >= input.deadline) return false;
  if (subject === null) return recordUnobservable(deps, saved);
  const checked = await remote.checkEnrollment(enrollment);
  if (clock.now() >= input.deadline) return false;
  if (!checked.ok || checked.value.workflowId !== request.binding.workflowId) {
    return recordUnobservable(deps, saved);
  }
  const plan = await git.prepare(
    enrollment,
    subject,
    checked.value.workflowId,
    request.binding.kind ?? "candidate",
  );
  if (clock.now() >= input.deadline) return false;
  if (
    !plan.ok || !sameGateValue(
      await privateGateRequestForGeneration(
        plan.value.request,
        request.generation ?? 0,
      ),
      request,
    )
  ) return recordUnobservable(deps, saved);

  const earlier = await readEarlierGateVerdict(store, remote, request);
  if (!earlier.ok || clock.now() >= input.deadline) return false;
  if (earlier.value !== null) return recordUnobservable(deps, saved);
  const closed = await previousUnproven(store, value);
  if (closed === null || clock.now() >= input.deadline) return false;
  const result = await recover(
    subject,
    saved,
    { ...plan.value, request },
    closed,
  );
  if (clock.now() >= input.deadline) return false;
  const read = await store.read(request.key);
  if (!read.ok || read.value.value === null) return false;
  const current = read.value.value;
  return !privateGateRequestPending(current) ||
    current.sends.length > value.sends.length ||
    (current.canonical !== null && result.kind === "waiting" &&
      result.reason === PRIVATE_GATE_RUN_PENDING);
}

/** Observe the saved binding before considering recovery or visiting the repair queue. */
export async function settlePrivateGateTarget(
  deps: PrivateGateControllerDeps,
  input: PrivateGateSettlementInputV1,
  recover: Recover,
): Promise<PortResultV1<readonly string[]>> {
  const { store, enrollment, clock } = deps;
  const { target } = enrollment;
  if (
    store.listPending === undefined || store.markSettlementVisit === undefined
  ) {
    return portError(
      "unavailable",
      "private gate journal settlement unavailable",
    );
  }
  const pending = await store.listPending(target.id);
  if (!pending.ok) return pending;
  let cursor = pending.value.cursor;
  const keys = orderedKeys(pending.value.keys, cursor);
  // Resume at the named key while it is pending, otherwise at its successor.
  if (cursor !== null && keys.at(-1) === cursor) {
    keys.pop();
    keys.unshift(cursor);
  }
  const outstanding: string[] = [];
  const deadlineReached = () => clock.now() >= input.deadline;
  const checkpoint = async (key: string): Promise<boolean> => {
    if (cursor === key) return true;
    const marked = await store.markSettlementVisit!(target.id, key);
    if (!marked.ok || marked.value !== "applied") return false;
    cursor = key;
    return !deadlineReached();
  };

  for (const [index, key] of keys.entries()) {
    if (deadlineReached()) {
      outstanding.push(...keys.slice(index));
      break;
    }
    try {
      if (!await checkpoint(key)) {
        outstanding.push(...keys.slice(index));
        break;
      }
      const read = await store.read(key);
      const value = read.ok ? read.value.value : null;
      if (
        !read.ok || value === null || !isGitSha(read.value.revision) ||
        value.request.binding.target.id !== target.id || deadlineReached()
      ) {
        outstanding.push(key);
        continue;
      }
      // The read succeeded. Preserve the next unread key across settlement.
      const next = keys[index + 1] ?? keys[0];
      if (!await checkpoint(next)) {
        outstanding.push(...keys.slice(index));
        break;
      }
      if (!privateGateRequestPending(value)) continue;
      const saved = { value, revision: read.value.revision };
      const recoveries: SavedRequest[] = [];
      if (
        !await settleOne(deps, saved, deadlineReached, recoveries) ||
        (recoveries.length > 0 &&
          (deadlineReached() || !await recoverOne(deps, input, saved, recover)))
      ) outstanding.push(key);
    } catch {
      outstanding.push(key);
    }
  }
  return portOk(outstanding);
}
