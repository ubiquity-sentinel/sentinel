import type { HostedControllerProfileV1 } from "../src/contracts/hosted-controller-deployment.ts";
import type { Clock } from "../src/contracts/ports.ts";
import {
  PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR,
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
  readPrivateGateEnrollmentV1,
} from "../src/contracts/private-gate-enrollment.ts";
import { privateGateRead } from "../src/github/private-gate-read.ts";
import {
  consumePrivateGateTokenFileV1,
  PRIVATE_GATE_TOKEN_FILE_ENV,
} from "../src/host/private-gate-token.ts";
import { FINALIZE_METRICS_BUDGET_MS } from "../src/host/throughput-metrics-finalize.ts";
import { createReleaseStateStore } from "../src/state/mod.ts";
import {
  GitPrivateGateStore,
  privateGateDeadlineRunner,
} from "../src/state/private-gate-store.ts";
import type { GitStateStoreOptions } from "../src/state/state-git.ts";
import {
  emitFinalizedPrivateGateMinutes,
  PRIVATE_GATE_START_HEAD_ENV,
  verifyLandingWithoutGateReceipt,
  verifyPrivateGateLanding,
} from "./private-gate-minutes-finalize.ts";

/** Compose reporting only on the protected, enrolled private finalizer. */
export async function emitHostedPrivateGateMinutes(input: {
  profile: HostedControllerProfileV1;
  clock: Clock;
  env(name: string): string | undefined;
  stepSummaryPath: string | undefined;
  gateStore: Omit<GitStateStoreOptions, "role">;
}): Promise<void> {
  if (!input.profile.privateGate || !input.stepSummaryPath) {
    return;
  }
  const raw = input.env(PRIVATE_GATE_ENROLLMENT_VARIABLE);
  if (!raw) return;
  const { enrollments, documentFault } = readPrivateGateEnrollmentV1(
    input.profile,
    raw,
  );
  if (documentFault) {
    await Deno.writeTextFile(
      input.stepSummaryPath,
      `\n${PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR}\n`,
      { append: true },
    );
    return;
  }
  const draining =
    enrollments.filter(({ admission }) => admission === "drain").length;
  const accepted =
    `Private gate enrollment document accepted (targets=${enrollments.length}, draining=${draining}).`;
  await Deno.writeTextFile(input.stepSummaryPath, `\n${accepted}\n`, {
    append: true,
  });
  console.log(accepted);
  if (enrollments.length === 0) return;
  const deadline = input.clock.now() + FINALIZE_METRICS_BUDGET_MS;
  const runner = privateGateDeadlineRunner(
    input.gateStore,
    () => deadline - input.clock.now(),
  );
  const state = createReleaseStateStore({
    remoteUrl: input.gateStore.remoteUrl,
    scratchDir: `${input.gateStore.scratchDir}/repair-state`,
    runner,
  });
  const store = new GitPrivateGateStore({ ...input.gateStore, runner });
  const tokens = consumePrivateGateTokenFileV1(
    input.env(PRIVATE_GATE_TOKEN_FILE_ENV),
  );
  const gate = privateGateRead({
    tokenFor: ({ id }) => tokens?.[String(id)] ?? "",
  });
  const target = privateGateRead({
    tokenFor: ({ id }) => tokens?.[String(id)] ?? "",
  });
  await emitFinalizedPrivateGateMinutes({
    startHead: input.env(PRIVATE_GATE_START_HEAD_ENV),
    stepSummaryPath: input.stepSummaryPath,
    open: gate.open,
    enrollments,
    state,
    listForRepair: (targetId, workId) => store.listForRepair(targetId, workId),
    listAttributionForRepair: (targetId, workId) =>
      store.listAttributionForRepair(targetId, workId),
    verifyLanding: (receipt, mergeSha) =>
      verifyPrivateGateLanding(target.open, receipt, mergeSha),
    verifyUncreditedLanding: (repository, work) =>
      verifyLandingWithoutGateReceipt(target.open, repository, work),
  });
}
