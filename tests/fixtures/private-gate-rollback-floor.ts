import {
  matrixCellIdV1,
  matrixDigestV1,
  type MatrixPlanV1,
} from "../../src/contracts/matrix.ts";
import {
  type PrivateGateBaseBindingV1,
  type PrivateGateBindingV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  privateGateRef,
  privateGateRequestForGeneration,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateStateV1,
} from "../../src/contracts/private-gate.ts";
import { privateGateCorrectionFinding } from "../../src/repair/private-gate-delivery.ts";
import { implementationIntentKey } from "../../src/repair/keys.ts";
import { asGitSha, asWorkItemId } from "../../src/contracts/brands.ts";

export const base = asGitSha("a".repeat(40));
export const head = asGitSha("b".repeat(40));
const tree = asGitSha("c".repeat(40));
const commit = asGitSha("d".repeat(40));
export const mergeSha = asGitSha("e".repeat(40));
export const now = 1_760_000_000_000;
export const repository = {
  owner: "example",
  name: "fixture",
  installationId: 12,
};
export const run = { id: 81, runNumber: 11, attempt: 1 };
const workflow = {
  target: { fullName: "example/fixture", id: 13 },
  gate: { fullName: "example/fixture-ci", id: 14 },
  workflowId: 15,
  workflowPath: ".github/workflows/ci.yml",
  workflowBlob: base,
  event: "workflow_dispatch",
  expectedJobs: ["validation", "dependent"],
  tree,
} as const;
const binding = {
  workId: "issue-7",
  issueNumber: 7,
  pullNumber: 19,
  taskDigest: "f".repeat(64),
  base,
  head,
  baseRef: "main",
  headRef: "sentinel/repair/fixture",
  ...workflow,
} satisfies PrivateGateBindingV1;

async function requestFor<Binding extends PrivateGateExecutionBindingV1>(
  binding: Binding,
): Promise<PrivateGateRequestV1<Binding>> {
  const key = await privateGateKey(binding);
  return { version: 1, binding, key, ref: privateGateRef(key), commit };
}

export function initial<Binding extends PrivateGateExecutionBindingV1>(
  request: PrivateGateRequestV1<Binding>,
): PrivateGateStateV1<Binding> {
  return {
    version: 1,
    request,
    requestedAt: now,
    sends: [],
    canonical: null,
    duplicates: [],
    receipt: null,
    commentId: null,
  };
}

export function sent<Binding extends PrivateGateExecutionBindingV1>(
  state: PrivateGateStateV1<Binding>,
): PrivateGateStateV1<Binding> {
  return {
    ...state,
    sends: [{ passId: "pass-1", at: now + 1, runId: run.id }],
  };
}

export async function journalFixture() {
  const first = await requestFor(binding);
  const retry = await privateGateRequestForGeneration(first, 1);
  const attribution = await requestFor<PrivateGateBaseBindingV1>({
    kind: "base",
    base,
    baseRef: binding.baseRef,
    ...workflow,
    tree: base,
  });
  const partial = await requestFor({ ...binding, pullNumber: 20 });
  const adopted = await requestFor({ ...binding, pullNumber: 21 });
  const landed = await requestFor({ ...binding, pullNumber: 22 });
  const adoptedPassed = await requestFor({ ...binding, pullNumber: 23 });
  const passed = {
    version: 1,
    request: landed,
    run,
    outcome: "passed",
    jobs: [
      { id: 31, name: "validation", runnerId: 32, conclusion: "success" },
      { id: 33, name: "dependent", runnerId: 32, conclusion: "success" },
    ],
    url: privateGateRunUrl(landed, run),
  } as const;
  return {
    first,
    retry,
    attribution,
    partial,
    adopted,
    adoptedPassed,
    landed,
    passed,
    failed: {
      ...passed,
      request: partial,
      outcome: "failed",
      jobs: [{ ...passed.jobs[0], conclusion: "failure" }],
      url: privateGateRunUrl(partial, run),
    } as const,
    enrollment: {
      ...workflow,
      dispatchCoversPullRequest: true,
      ciPaths: [],
    },
  };
}

/** The second cell carries the writer's gate finding. The first is ordinary work. */
export async function matrixFixture(
  withOrigin: boolean,
): Promise<MatrixPlanV1> {
  const { failed } = await journalFixture();
  const { severity, path, message, origin } = privateGateCorrectionFinding(
    failed,
  );
  const waveId = "135:1:repair";
  const cells = await Promise.all([6, 7].map(async (issueNumber) => {
    const taskId = asWorkItemId(`issue-${issueNumber}`);
    const reservationId = `reservation-${issueNumber}`;
    const request = {
      taskId,
      repository,
      base,
      issue: {
        number: issueNumber,
        title: "Repair fixture",
        body: "Exercise the validation failure.",
      },
      evidence: [],
      model: "fixture-model",
      reasoning: "max" as const,
      maxDurationMs: 60_000,
      maxOutputChars: 4096,
      ...(issueNumber === 6 ? {} : {
        checkoutBase: head,
        reviewFindings: [{
          severity,
          path,
          message,
          ...(withOrigin ? { origin } : {}),
        }],
      }),
    };
    return {
      cellId: await matrixCellIdV1(waveId, taskId, reservationId),
      taskId,
      repository,
      reservationId,
      intentKey: implementationIntentKey(reservationId),
      expectedBase: base,
      runtimeSha: base,
      generation: 1,
      requestDigest: await matrixDigestV1(request),
      request,
    };
  }));
  return {
    version: "v1",
    kind: "matrix_plan",
    waveId,
    run: { runId: 135, runAttempt: 1, launcherSha: base },
    plannedAt: now,
    cells,
  };
}
