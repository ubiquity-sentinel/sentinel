import { type GitSha, isGitSha, isSha256Hex } from "../contracts/brands.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateEnrollmentV1,
  PrivateGateExecutionBindingV1,
  PrivateGateLandingV1,
  PrivateGateReceiptV1,
  PrivateGateRepositoryV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
} from "../contracts/private-gate.ts";

function identifiesPrivateGateLanding(
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  proof: unknown,
): proof is PrivateGateLandingV1 {
  if (proof === null || typeof proof !== "object" || Array.isArray(proof)) {
    return false;
  }
  const landing = proof as Partial<PrivateGateLandingV1>;
  const { binding, key } = state.request;
  const run = state.canonical;
  return binding.kind !== "base" && run !== null &&
    state.receipt?.outcome === "passed" &&
    state.receipt.request.key === key &&
    state.receipt.run.id === run.id &&
    state.receipt.run.attempt === run.attempt &&
    landing.reference?.requestKey === key &&
    landing.reference.runId === run.id &&
    landing.reference.attempt === run.attempt &&
    landing.workId === binding.workId &&
    landing.pullNumber === binding.pullNumber &&
    landing.base === binding.base && landing.head === binding.head &&
    isGitSha(landing.tree) && isGitSha(landing.mergeSha) &&
    landing.mergeSha !== binding.base && landing.mergeSha !== binding.head;
}

export function matchesPrivateGateLanding(
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  proof: unknown,
): proof is PrivateGateLandingV1 {
  return identifiesPrivateGateLanding(state, proof) &&
    proof.tree === state.request.binding.tree;
}

function sameRepository(
  a: PrivateGateRepositoryV1,
  b: PrivateGateRepositoryV1,
): boolean {
  return a.id === b.id && a.fullName.toLowerCase() === b.fullName.toLowerCase();
}

export async function recordPrivateGateLanding(
  store: PrivateGateStoreV1,
  enrollment: PrivateGateEnrollmentV1,
  landing: PrivateGateLandingV1,
  observation: { baseRef: string; parents: readonly GitSha[] },
  afterRecorded?: (receipt: PrivateGateReceiptV1) => Promise<void>,
): Promise<PortResultV1<void | "other_destination" | "off_tip">> {
  if (
    observation == null || typeof observation.baseRef !== "string" ||
    observation.baseRef.trim().length === 0 ||
    !Array.isArray(observation.parents) ||
    observation.parents.length === 0 || !observation.parents.every(isGitSha)
  ) return portError("invalid", "gate landing observation is unproven");
  const key = landing.reference?.requestKey;
  if (!isSha256Hex(key)) {
    return portError("invalid", "invalid gate landing key");
  }
  const read = await store.read(key);
  if (!read.ok) return read;
  const { revision, value } = read.value;
  if (
    value === null || !isGitSha(revision) ||
    !sameRepository(value.request.binding.target, enrollment.target) ||
    !sameRepository(value.request.binding.gate, enrollment.gate) ||
    !identifiesPrivateGateLanding(value, landing)
  ) return portError("conflict", "gate landing receipt is unproven");

  const binding = value.request.binding;
  if (observation.baseRef !== binding.baseRef) {
    return portOk("other_destination");
  }
  if (
    landing.tree !== binding.tree ||
    observation.parents.length !== 2 ||
    observation.parents[0] !== binding.base ||
    observation.parents[1] !== landing.head
  ) return portOk("off_tip");

  const sameLanding = (saved: PrivateGateLandingV1 | undefined) =>
    saved !== undefined &&
    canonicalStringify(saved) === canonicalStringify(landing);
  if (value.landing !== undefined) {
    return sameLanding(value.landing)
      ? portOk(undefined)
      : portError("conflict", "gate landing already recorded");
  }

  const written = await store.write(revision, { ...value, landing });
  if (!written.ok) return written;
  if (written.value === "applied") {
    try {
      // The identity checks above proved this receipt belongs to the candidate
      // and this caller recorded its exact landing.
      await afterRecorded?.(value.receipt as PrivateGateReceiptV1);
    } catch {
      // The verified landing stands even if its final comment attempt fails.
    }
    return portOk(undefined);
  }
  const observed = await store.read(key);
  if (!observed.ok) return observed;
  return sameLanding(observed.value.value?.landing)
    ? portOk(undefined)
    : portError("conflict", "gate landing write is unconfirmed");
}
