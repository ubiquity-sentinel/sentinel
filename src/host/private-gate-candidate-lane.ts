import { type GitSha, isGitSha } from "../contracts/brands.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateBindingV1,
  PrivateGateDecisionV1,
  PrivateGateExecutionBindingV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateSubjectV1,
  PrivateGateVerificationV1,
} from "../contracts/private-gate.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import { sameGateValue } from "../state/private-gate-store.ts";
import type { PrivateGateControllerDeps } from "./private-gate-controller.ts";
import { readPrivateGateRuns } from "./private-gate-generations.ts";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;

type ObserveCandidate = (
  subject: PrivateGateSubjectV1,
  mode: "settle",
  saved: { revision: GitSha; value: GateState },
  canonical: PrivateGateRunV1,
  duplicates: readonly number[],
  closed: readonly [],
  result: PrivateGateVerificationV1<PrivateGateExecutionBindingV1>,
) => Promise<PrivateGateDecisionV1<PrivateGateExecutionBindingV1>>;

function candidateSubject(binding: PrivateGateBindingV1): PrivateGateSubjectV1 {
  const {
    workId,
    pullNumber,
    issueNumber,
    taskDigest,
    base,
    head,
    baseRef,
    headRef,
  } = binding;
  return {
    workId,
    pullNumber,
    issueNumber,
    taskDigest,
    base,
    head,
    baseRef,
    headRef,
  };
}

/** Candidate ownership is shared by controllers on the protected journal ref. */
export function createPrivateGateCandidateLane(
  { enrollment, store, remote, pass }: PrivateGateControllerDeps,
) {
  const read = (baseRef: string) =>
    store.readCandidate(enrollment.target.id, baseRef);
  async function retireRow(
    revision: GitSha,
    value: GateState,
  ): Promise<PortResultV1<void>> {
    if (value.candidateRetired === true) return portOk(undefined);
    const written = await store.write(revision, {
      ...value,
      ...(value.sends.length === 0 && value.adopted !== true
        ? { abandoned: { passId: pass.id } }
        : { candidateRetired: true }),
    });
    if (!written.ok) return written;
    return written.value === "applied" ? portOk(undefined) : portError(
      "conflict",
      "private gate candidate changed while retiring",
    );
  }
  return {
    async owner(
      baseRef: string,
    ): Promise<PortResultV1<PrivateGateSubjectV1 | null>> {
      const owned = await read(baseRef);
      if (!owned.ok) return owned;
      const binding = owned.value.value?.request.binding;
      if (binding === undefined) return portOk(null);
      return binding.kind !== "base" &&
          sameGateValue(binding.target, enrollment.target)
        ? portOk(candidateSubject(binding))
        : portError("conflict", "private gate candidate identity changed");
    },

    async beforeStage(
      request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
    ): Promise<PortResultV1<void>> {
      if (request.binding.kind === "base") return portOk(undefined);
      const owned = await read(request.binding.baseRef);
      if (!owned.ok) return owned;
      return owned.value.value === null ||
          owned.value.value.request.key === request.key
        ? portOk(undefined)
        : portError("conflict", "private gate candidate lane is occupied");
    },

    async retireSuperseded(
      request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
      observe: ObserveCandidate,
    ): Promise<PortResultV1<void>> {
      const next = request.binding;
      if (next.kind === "base") return portOk(undefined);
      const owned = await read(next.baseRef);
      if (!owned.ok) return owned;
      const { value, revision } = owned.value;
      if (value === null || value.request.key === request.key) {
        return portOk(undefined);
      }
      const previous = value.request.binding;
      if (previous.kind === "base" || sameGateValue(previous, next)) {
        return portOk(undefined);
      }
      const subject = candidateSubject(previous);
      if (!sameGateValue(subject, candidateSubject(next))) {
        return portOk(undefined);
      }
      if (!isGitSha(revision)) {
        return portError(
          "invalid",
          "private gate candidate revision is unavailable",
        );
      }
      if (value.sends.length === 0 && value.adopted !== true) {
        return retireRow(revision, value);
      }
      const runs = await readPrivateGateRuns(remote, value);
      if (!runs.ok) return runs;
      const { canonical, duplicates } = runs.value;
      if (canonical === null) {
        return portError(
          "unavailable",
          "previous private gate binding is still settling",
        );
      }
      const result = await remote.verify(value.request, canonical);
      if (result.kind === "waiting") {
        return portError("unavailable", result.reason);
      }
      // Persist the old run on its original binding before releasing the lane.
      const observed = await observe(
        subject,
        "settle",
        { value, revision },
        canonical,
        duplicates,
        [],
        result,
      );
      if (result.kind !== "unproven" && observed.kind !== result.kind) {
        return portError(
          "unavailable",
          observed.kind === "waiting"
            ? observed.reason
            : "previous private gate binding is not settled",
        );
      }

      const current = await store.read(value.request.key);
      if (!current.ok) return current;
      const settled = current.value.value;
      const currentRevision = current.value.revision;
      if (
        settled === null || !isGitSha(currentRevision) ||
        !sameGateValue(settled.request, value.request) ||
        !sameGateValue(settled.canonical, canonical) ||
        (result.kind === "unproven"
          ? settled.unproven?.reason !== result.reason
          : settled.receipt?.outcome !== result.kind ||
            settled.commentId === null)
      ) {
        return portError(
          "conflict",
          "previous private gate binding is not settled",
        );
      }
      return retireRow(currentRevision, settled);
    },

    async retire(
      subject: PrivateGateSubjectV1,
      rejectedRequestKey?: string,
    ): Promise<PortResultV1<void>> {
      const owned = await read(subject.baseRef);
      if (!owned.ok) return owned;
      const { value, revision } = owned.value;
      const binding = value?.request.binding;
      if (
        binding === undefined || binding.kind === "base" ||
        (rejectedRequestKey !== undefined &&
          value?.request.key !== rejectedRequestKey) ||
        !sameGateValue(candidateSubject(binding), subject)
      ) return portOk(undefined);
      if (value === null || !isGitSha(revision)) {
        return portError(
          "invalid",
          "private gate candidate revision is unavailable",
        );
      }
      if (value.sends.length === 0 && value.adopted !== true) {
        return retireRow(revision, value);
      }
      const runs = await readPrivateGateRuns(remote, value);
      if (!runs.ok) return runs;
      if (runs.value.canonical !== null) {
        const result = await remote.verify(value.request, runs.value.canonical);
        if (result.kind === "waiting") {
          return portError("unavailable", result.reason);
        }
      } else {
        const prior = value.sends.at(-1);
        if (
          runs.value.duplicates.length > 0 ||
          (prior !== undefined && pass.startedAt < prior.at + REVIEW_BOUND_MS)
        ) {
          return portError(
            "unavailable",
            "private gate candidate dispatch is settling",
          );
        }
      }
      return retireRow(revision, value);
    },
  };
}
