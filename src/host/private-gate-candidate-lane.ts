import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateBindingV1,
  PrivateGateExecutionBindingV1,
  PrivateGateRequestV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { sameGateValue } from "../state/private-gate-store.ts";
import type { PrivateGateControllerDeps } from "./private-gate-controller.ts";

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

export function createPrivateGateCandidateLane(
  { enrollment, store }: PrivateGateControllerDeps,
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
  };
}
