import { isGitSha } from "../contracts/brands.ts";
import { portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateExecutionBindingV1,
  PrivateGateRemoteV1,
  PrivateGateRequestV1,
  PrivateGateWriteGuardV1,
} from "../contracts/private-gate.ts";
import {
  type PrivateGateCommentAuthor,
  privateGateCommentDeleted,
  publishPrivateGateComment,
  recoverPrivateGateComment,
} from "./private-gate-comment.ts";
import {
  gateWorkflowPath,
  parseNativeGateRun,
  readGateStagedRef,
  readGateWorkflow,
  requireGateDefaultTip,
  requireGateGitBinding,
  requireGateOpenPull,
  requireGateStagedRef,
  requirePrivateGateRequest,
} from "./private-gate-native.ts";
import {
  gateFailure,
  gateObject,
  gatePositiveId,
  PrivateGateHttpNotSent,
  privateGateRead,
  PrivateGateReadError,
  type PrivateGateReadOptions,
} from "./private-gate-read.ts";
import { verifyGateAttempt } from "./private-gate-verification.ts";

export interface PrivateGateRestOptionsV1 extends PrivateGateReadOptions {
  appAuthor: PrivateGateCommentAuthor;
}

function safeReason(error: unknown): string {
  return error instanceof PrivateGateReadError ||
      error instanceof PrivateGateHttpNotSent
    ? error.reason
    : "github_unavailable";
}

function portFailure(
  error: unknown,
): Extract<PortResultV1<never>, { ok: false }> {
  const reason = safeReason(error);
  return {
    ok: false,
    error: {
      kind: reason === "github_unavailable" ||
          error instanceof PrivateGateHttpNotSent
        ? "unavailable"
        : "conflict",
      detail: reason,
    },
  };
}

/** Protected GitHub-native transport. The caller owns durable effect intent. */
export function createPrivateGateRestV1(
  options: PrivateGateRestOptionsV1,
): PrivateGateRemoteV1 {
  const { open, http } = privateGateRead(options);

  async function openRequest(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
    requireActiveWorkflow: boolean,
  ) {
    await requirePrivateGateRequest(request);
    const { binding } = request;
    const [target, gate] = await Promise.all([
      open(binding.target),
      open(binding.gate),
    ]);
    if (requireActiveWorkflow) {
      await readGateWorkflow(gate, binding.workflowPath, binding.workflowId);
    }
    return { target, gate };
  }

  async function openRunRepository(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  ) {
    await requirePrivateGateRequest(request);
    return await open(request.binding.gate);
  }

  return {
    async checkEnrollment(enrollment) {
      try {
        if (
          enrollment.event !== "workflow_dispatch" ||
          enrollment.dispatchCoversPullRequest !== true ||
          !gateWorkflowPath(enrollment.workflowPath) ||
          !isGitSha(enrollment.workflowBlob)
        ) gateFailure("workflow_not_qualified");
        if (enrollment.target.id === enrollment.gate.id) {
          gateFailure("repository_mismatch");
        }
        const [, gate] = await Promise.all([
          open(enrollment.target),
          open(enrollment.gate),
        ]);
        return portOk({
          workflowId: await readGateWorkflow(gate, enrollment.workflowPath),
        });
      } catch (error) {
        return portFailure(error);
      }
    },

    async dispatch(request, beforeWrite, defaultTip) {
      let attempted = false;
      try {
        const { target, gate } = await openRequest(request, true);
        await requireGateGitBinding(target, gate, request);
        await requireGateStagedRef(gate, request);
        if (request.binding.kind !== "base") {
          await requireGateOpenPull(target, request.binding);
        }
        const ready = await beforeWrite();
        if (!ready.ok) return { ...ready, notSent: true };
        await requireGateDefaultTip(gate, defaultTip);
        // The 2026-03-10 wire replies with a run id. A lost or unreadable
        // acknowledgement is reconciled by ref on the next controller pass.
        attempted = true;
        const response = await gate.request(
          "POST",
          `/actions/workflows/${request.binding.workflowId}/dispatches`,
          { ref: request.ref },
        );
        if (response.status !== 200) gateFailure("github_unavailable");
        const id = gateObject(gate.responseJson(response)).workflow_run_id;
        if (!gatePositiveId(id)) gateFailure("run_mismatch");
        return portOk(id);
      } catch (error) {
        const failure = portFailure(error);
        return !attempted || error instanceof PrivateGateHttpNotSent
          ? { ...failure, notSent: true }
          : failure;
      }
    },

    async listRuns(request) {
      try {
        const gate = await openRunRepository(request);
        // A workflow can disappear from the registry while its runs remain.
        // Discover by the exact staged branch and event on the gate repository.
        const listed = await gate.pages(
          "/actions/runs",
          "workflow_runs",
          { branch: request.ref, event: request.binding.event },
        );
        const runs = [];
        for (const row of listed) {
          const workflowId = gateObject(row).workflow_id;
          if (!gatePositiveId(workflowId)) gateFailure("run_mismatch");
          if (workflowId === request.binding.workflowId) {
            runs.push(parseNativeGateRun(row, request, false));
          }
        }
        // run_number is GitHub's per-workflow creation sequence and does
        // not change on reruns. Keep later duplicates for accounting.
        runs.sort((a, b) => a.identity.runNumber - b.identity.runNumber);
        const ids = new Set<number>();
        for (const [index, run] of runs.entries()) {
          const prior = runs[index - 1];
          if (
            ids.has(run.identity.id) ||
            (prior !== undefined &&
              (prior.identity.runNumber === run.identity.runNumber ||
                prior.createdAt > run.createdAt))
          ) gateFailure("run_mismatch");
          ids.add(run.identity.id);
        }
        return portOk(
          runs.map((run) =>
            run.commit === request.commit
              ? run.identity
              : { ...run.identity, differentCommit: true as const }
          ),
        );
      } catch (error) {
        return portFailure(error);
      }
    },

    async stageState(request) {
      try {
        const { gate } = await openRequest(request, true);
        return portOk(await readGateStagedRef(gate, request));
      } catch (error) {
        return portFailure(error);
      }
    },

    async readRun(request, id) {
      try {
        if (!gatePositiveId(id)) gateFailure("run_mismatch");
        const gate = await openRunRepository(request);
        const { identity } = parseNativeGateRun(
          await gate.json(`/actions/runs/${id}`),
          request,
        );
        if (identity.id !== id) gateFailure("run_mismatch");
        return portOk(identity);
      } catch (error) {
        return portFailure(error);
      }
    },

    async verify(request, run) {
      try {
        const { target, gate } = await openRequest(request, false);
        await requireGateGitBinding(target, gate, request);
        return await verifyGateAttempt(gate, http, request, run);
      } catch (error) {
        return { kind: "waiting", reason: safeReason(error) };
      }
    },

    async commentDeleted(request, id) {
      try {
        await requirePrivateGateRequest(request);
        const target = await open(request.binding.target);
        return portOk(
          await privateGateCommentDeleted(
            target,
            request,
            id,
            options.appAuthor,
          ),
        );
      } catch (error) {
        return portFailure(error);
      }
    },

    async recoverComment(request, claim, beforeCleanup) {
      try {
        await requirePrivateGateRequest(request);
        const target = await open(request.binding.target);
        return portOk(
          await recoverPrivateGateComment(
            target,
            request,
            claim,
            options.appAuthor,
            commentGuard(beforeCleanup),
          ),
        );
      } catch (error) {
        return portFailure(error);
      }
    },

    async publishComment(
      request,
      receipt,
      knownId,
      beforeWrite,
      replaces,
      beforeCleanup,
      previousBodies,
    ) {
      try {
        const { target, gate } = await openRequest(request, true);
        const id = await publishPrivateGateComment(
          target,
          gate,
          request,
          receipt,
          knownId,
          options.appAuthor,
          commentGuard(beforeWrite),
          replaces,
          commentGuard(beforeCleanup ?? beforeWrite),
          previousBodies,
        );
        return portOk(id);
      } catch (error) {
        return portFailure(error);
      }
    },
  };
}

function commentGuard(validate: PrivateGateWriteGuardV1) {
  return async () => {
    if (!(await validate()).ok) gateFailure("pull_changed");
  };
}
