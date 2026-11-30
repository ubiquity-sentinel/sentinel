import { HOSTED_CONTROLLER_PROFILE } from "../src/contracts/hosted-controller-deployment.ts";
import type { StateReadView } from "../src/contracts/ports.ts";
import {
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
  readPrivateGateEnrollmentV1,
} from "../src/contracts/private-gate-enrollment.ts";
import { privateGateRead } from "../src/github/private-gate-read.ts";
import {
  consumePrivateGateTokenFileV1,
  PRIVATE_GATE_TOKEN_FILE_ENV,
} from "../src/host/private-gate-token.ts";
import { GitPrivateGateStore } from "../src/state/private-gate-store.ts";
import type { GitStateStoreOptions } from "../src/state/state-git.ts";
import {
  emitFinalizedPrivateGateMinutes,
  PRIVATE_GATE_START_HEAD_ENV,
  verifyPrivateGateLanding,
} from "./private-gate-minutes-finalize.ts";

/** Compose reporting only on the protected, enrolled private finalizer. */
export async function emitHostedPrivateGateMinutes(input: {
  env(name: string): string | undefined;
  stepSummaryPath: string | undefined;
  targetToken: string;
  state: Pick<StateReadView, "readRepair" | "readRepairAt">;
  gateStore: Omit<GitStateStoreOptions, "role">;
}): Promise<void> {
  if (HOSTED_CONTROLLER_PROFILE.role !== "private" || !input.stepSummaryPath) {
    return;
  }
  const { enrollments } = readPrivateGateEnrollmentV1(
    HOSTED_CONTROLLER_PROFILE,
    input.env(PRIVATE_GATE_ENROLLMENT_VARIABLE),
  );
  if (enrollments.length === 0) return;
  const store = new GitPrivateGateStore(input.gateStore);
  const tokens = consumePrivateGateTokenFileV1(
    input.env(PRIVATE_GATE_TOKEN_FILE_ENV),
  );
  const gate = privateGateRead({
    tokenFor: ({ id }) => tokens?.[String(id)] ?? "",
  });
  const target = privateGateRead({ tokenFor: () => input.targetToken });
  await emitFinalizedPrivateGateMinutes({
    startHead: input.env(PRIVATE_GATE_START_HEAD_ENV),
    stepSummaryPath: input.stepSummaryPath,
    open: gate.open,
    enrollments,
    state: input.state,
    listForRepair: (targetId, workId) => store.listForRepair(targetId, workId),
    verifyLanding: (receipt) => verifyPrivateGateLanding(target.open, receipt),
  });
}
