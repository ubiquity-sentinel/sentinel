import { isGitSha, isSha256Hex } from "../contracts/brands.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateEnrollmentV1,
  PrivateGateExecutionBindingV1,
  PrivateGateLandingV1,
  PrivateGateRepositoryV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
} from "../contracts/private-gate.ts";

export function matchesPrivateGateLanding(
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
    landing.tree === binding.tree && isGitSha(landing.mergeSha) &&
    landing.mergeSha !== binding.base && landing.mergeSha !== binding.head;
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
): Promise<PortResultV1<void>> {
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
    !matchesPrivateGateLanding(value, landing)
  ) return portError("conflict", "gate landing receipt is unproven");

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
  if (written.value === "applied") return portOk(undefined);
  const observed = await store.read(key);
  if (!observed.ok) return observed;
  return sameLanding(observed.value.value?.landing)
    ? portOk(undefined)
    : portError("conflict", "gate landing write is unconfirmed");
}
