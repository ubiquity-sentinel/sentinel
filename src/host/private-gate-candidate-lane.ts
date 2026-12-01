import { isGitSha } from "../contracts/brands.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateBindingV1,
  PrivateGateExecutionBindingV1,
  PrivateGateRequestV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import { sameGateValue } from "../state/private-gate-store.ts";
import type { PrivateGateControllerDeps } from "./private-gate-controller.ts";
import { readPrivateGateRuns } from "./private-gate-generations.ts";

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

    async retire(subject: PrivateGateSubjectV1): Promise<PortResultV1<void>> {
      const owned = await read(subject.baseRef);
      if (!owned.ok) return owned;
      const { value, revision } = owned.value;
      const binding = value?.request.binding;
      if (
        binding === undefined || binding.kind === "base" ||
        !sameGateValue(candidateSubject(binding), subject)
      ) return portOk(undefined);
      if (value === null || !isGitSha(revision)) {
        return portError(
          "invalid",
          "private gate candidate revision is unavailable",
        );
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
      const written = await store.write(revision, {
        ...value,
        candidateRetired: true,
      });
      if (!written.ok) return written;
      return written.value === "applied" ? portOk(undefined) : portError(
        "conflict",
        "private gate candidate changed while retiring",
      );
    },
  };
}
