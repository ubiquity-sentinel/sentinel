/** Native matrix planner and cell executable composition. */
import { HOSTED_RECORD_WAIT_CAUSES } from "../repair/loop-wait-cause.ts";
import { parseMatrixPlanV1 } from "../contracts/matrix.ts";
import { QUEUE_CUSTODY_IDLE_DETAIL } from "./actions-queue-custody.ts";
import { STATIC_TARGETS_DEFERRED } from "./targets.ts";
import type {
  MatrixCellGrantV1,
  MatrixCellResultV1,
} from "../contracts/matrix.ts";
import { createRunBounds } from "../repair/loop.ts";
import {
  childRunDeadlineV1,
  runActionsRepairHost,
  runActionsTargetCycles,
} from "./actions.ts";
import {
  type MatrixPlanReportV1,
  runMatrixCell,
  runMatrixPlanEntrypoint,
  writeMatrixPlanReport,
} from "./matrix.ts";
import { createGitBundleExporter } from "./matrix-git.ts";
import {
  noRepairFanoutOutputs,
  publishRepairFanoutOrNone,
} from "./repair-fanout-host.ts";
import {
  matrixPlanDiagnosticLineOf,
  type MatrixPlanDiagnosticLineV1,
} from "./matrix-plan-diagnostic.ts";
import { logHostPhase } from "../repair/timing-lines.ts";
import {
  type ActionsMatrixHostDepsV1,
  configured,
  disabledResult,
  hostOf,
  matrixPlanCarrierOf,
  parseCarrier,
  readMatrixNativeCarrier,
  readPlan,
  targetDeps,
  writeResult,
} from "./matrix-actions-shared.ts";

export async function runActionsMatrixHost(
  deps: ActionsMatrixHostDepsV1 = {},
): Promise<
  (MatrixPlanReportV1 & { planDigest: string }) | MatrixCellResultV1
> {
  const job = deps.env === undefined
    ? Deno.env.get("GITHUB_JOB")
    : deps.env.GITHUB_JOB;
  if (job !== "matrix_plan" && job !== "matrix_cell") {
    throw new Error("matrix executable requires its native job identity");
  }
  const carrier = job === "matrix_cell"
    ? parseCarrier(deps.carrier ?? await readMatrixNativeCarrier(true), true)
    : null;
  let result:
    | (MatrixPlanReportV1 & { planDigest: string })
    | MatrixCellResultV1
    | null = null;
  const hosted = await runActionsRepairHost({
    ...deps,
    job,
    // The plan and its cells repair issues only, like the ordinary repair
    // job: no hosted gateway capability is ever composed here, so a gateway
    // adapter would only run an unavailable incident scan per plan and skip
    // the GitHub-only dependency gates before a cell's model start.
    issueOnly: deps.issueOnly ?? true,
    runTargetCycles: async (input) => {
      const host = hostOf(input);
      if (job === "matrix_plan") {
        // Advisory monotonic phase times (`sentinel_host_phase`): the child's
        // own setup is the process uptime when its first target work starts.
        logHostPhase("setup", performance.now());
        let phaseStarted = performance.now();
        const deadline = Math.min(
          input.deadline,
          childRunDeadlineV1(host.execution.createdAt),
        );
        // Only source intake and fresh branch assignment precede the manifest.
        // The serialized aggregate retains unrelated lifecycle reconciliation.
        const recordStepFailures = new Set<string>();
        const cycles = await runActionsTargetCycles({
          ...input,
          deadline,
          modelStartsEnabled: false,
          externalImplementations: true,
          // #335: the planner's intake writes waits too (`HOSTED_RECORD_WAIT_CAUSES`).
          recordWaitCauses: HOSTED_RECORD_WAIT_CAUSES,
          matrixIntake: {
            startedAt: host.execution.createdAt,
            recordStepFailures,
          },
        });
        const configs = input.configs.filter((config) =>
          cycles.addressed.includes(
            config.repository.owner + "/" + config.repository.name,
          )
        );
        const first = configs[0];
        if (first === undefined) {
          // Every intake can fail without a usable source read. Settle the
          // existing unavailable empty plan instead of crashing the native job.
          // Deadline-skipped targets and authoritative state faults stay fatal.
          if (
            cycles.failed.length > 0 &&
            cycles.failed.length === input.configs.length
          ) {
            return {
              ...cycles,
              outcome: { status: "idle", detail: STATIC_TARGETS_DEFERRED },
            };
          }
          throw new Error("matrix planner addressed no configured target");
        }
        const pooled = { ...input, configs };
        logHostPhase("intake", performance.now() - phaseStarted);
        phaseStarted = performance.now();
        result = await runMatrixPlanEntrypoint({
          deps: targetDeps(pooled, first),
          options: {
            waveId: host.execution.id,
            run: host.run,
            runtimeSha: input.controllerSha,
            generation: host.execution.generation,
            deadline,
            runStartedAt: host.execution.createdAt,
            plannedAt: input.clock.now(),
            recordStepFailures,
            modelStartsEnabled: input.modelStartsEnabled,
            githubForRepository: (repository) =>
              pooled.composeGithub(configured(pooled, repository)),
          },
          planPath: host.artifactRoot + "/plan.json",
        });
        const planned = result;
        logHostPhase("plan", performance.now() - phaseStarted);
        const include = planned.plan.cells.map((cell) => ({
          cellId: cell.cellId,
          planDigest: planned.planDigest,
        }));
        const output = deps.env === undefined
          ? Deno.env.get("GITHUB_OUTPUT")
          : deps.env.GITHUB_OUTPUT;
        if (output === undefined || output.length === 0) {
          throw new Error("native matrix planner output is unavailable");
        }
        await Deno.writeTextFile(
          output,
          "matrix=" + JSON.stringify({ include }) + "\nplanDigest=" +
            result.planDigest + "\nhasCells=" + String(include.length > 0) +
            "\n",
          { append: true },
        );
        // #328: the repository fan-out plan on the state the planner left.
        // It is an optimization: any failure plans no repository cell.
        phaseStarted = performance.now();
        await publishRepairFanoutOrNone({
          excludeRecords: recordStepFailures,
          issueReviewFirst: input.issueReviewFirst,
          keepWithTrustedRepair: input.keepWithTrustedRepair,
          state: input.state,
          configs: pooled.configs,
          run: host.run,
          artifactRoot: host.artifactRoot,
          output,
        });
        logHostPhase("fanout", performance.now() - phaseStarted);
        console.log(JSON.stringify(matrixPlanCarrierOf({
          waveId: result.plan.waveId,
          run: host.run,
          controllerSha: input.controllerSha,
          generation: host.execution.generation,
          planDigest: result.planDigest,
          prepared: result.prepared,
        })));
        // A zero-cell plan says why, per repository (C5.1), after the carrier;
        // every pass also carries its refusal reason and count (#335).
        if (planned.diagnostic !== undefined || planned.refusal !== undefined) {
          printPlanDiagnostic(() =>
            matrixPlanDiagnosticLineOf({
              waveId: planned.plan.waveId,
              prepared: planned.prepared,
              attempted: planned.attempted,
              deferred: planned.deferred,
              // Every pass names its deferrals, not only a zero-cell one.
              deferredByReason: planned.diagnostic?.deferredByReason ??
                planned.deferredByReason,
              deferredRecords: planned.deferredRecords,
              cause: "planner",
              diagnostic: planned.diagnostic,
              refusal: planned.refusal,
            })
          );
        }
        return cycles;
      }
      if (carrier === null) {
        throw new Error("matrix cell lacks native selection");
      }
      const plan = await readPlan(host.artifactRoot, carrier.planDigest);
      if (
        plan.run.runId !== host.run.runId ||
        plan.run.runAttempt !== host.run.runAttempt ||
        plan.run.launcherSha !== host.run.launcherSha
      ) throw new Error("matrix plan belongs to another native execution");
      const cell = plan.cells.find((entry) => entry.cellId === carrier.cellId);
      if (cell === undefined) {
        throw new Error("native matrix cell is absent from its plan");
      }
      const grant: MatrixCellGrantV1 = {
        waveId: plan.waveId,
        run: plan.run,
        cell,
      };
      if (
        cell.runtimeSha !== input.controllerSha ||
        cell.generation !== host.execution.generation
      ) throw new Error("matrix cell runtime identity is stale");
      const config = configured(input, cell.repository);
      if (!input.modelStartsEnabled) {
        result = disabledResult(grant, input.clock.now());
      } else {
        await input.prepareTarget?.(config);
        const github = input.composeGithub(config);
        // A queued cell anchors its OWN bounded start window at this trusted
        // child invocation, never at the earlier prepare-time execution
        // creation: a long planner run or runner queue must not spend the
        // cell's window before its runner starts. The child's own absolute
        // deadline and every generation/lease/binding check below are
        // unchanged, so a cell with insufficient remaining time in its own
        // actual execution still refuses.
        const cellOrigin = input.runOrigin ?? host.execution.createdAt;
        result = await runMatrixCell(
          {
            clock: input.clock,
            bounds: createRunBounds(targetDeps(input, config), {
              deadline: Math.min(
                input.deadline,
                childRunDeadlineV1(cellOrigin),
              ),
              runStartedAt: cellOrigin,
              modelStartsEnabled: input.modelStartsEnabled,
            }),
            sessionBound: config.sessionBound,
            state: {
              readRepair: () => input.state.readRepair(),
              readRelease: () => input.state.readRelease(),
            },
            github: { readIssue: (number) => github.readIssue(number) },
            model: input.model,
            bundle: createGitBundleExporter({
              repositoryDir: host.sourcePathFor(config),
              outputDir: host.artifactRoot,
            }),
            ...(input.composeCiEvidence === undefined
              ? {}
              : { ciEvidence: input.composeCiEvidence(config) }),
          },
          grant,
          {
            run: host.run,
            runtimeSha: input.controllerSha,
            generation: host.execution.generation,
          },
          input.clock.now(),
        );
      }
      await writeResult(host.artifactRoot, result);
      return {
        outcome: { status: "idle", detail: "matrix cell settled" },
        addressed: [config.repository.owner + "/" + config.repository.name],
        skipped: [],
        failed: [],
      };
    },
  });
  // A custody hold or unavailable target reads/intakes leave no planned wave.
  const emptyPlanCause = result !== null || job !== "matrix_plan" ||
      hosted.outcome.status !== "idle"
    ? null
    : hosted.outcome.detail === QUEUE_CUSTODY_IDLE_DETAIL
    ? "queue_custody_idle" as const
    : hosted.outcome.detail === STATIC_TARGETS_DEFERRED
    ? "targets_unavailable" as const
    : null;
  if (emptyPlanCause !== null) {
    // The host verified this execution; no work received a grant.
    // An empty manifest records zero grants; it claims no successful queue
    // or target read.
    const execution = hosted.execution;
    const plan = parseMatrixPlanV1({
      version: "v1",
      kind: "matrix_plan",
      waveId: execution.id,
      run: {
        runId: execution.runId,
        runAttempt: execution.runAttempt,
        launcherSha: execution.launcherSha,
      },
      plannedAt: deps.clock?.now() ?? Date.now(),
      cells: [],
    });
    const root = (deps.workDir ?? Deno.cwd()) + "/../.sentinel-matrix";
    result = await writeMatrixPlanReport({
      plan,
      attempted: 0,
      prepared: 0,
      notReady: 0,
      deferred: 0,
      memoryRefused: 0,
    }, root + "/plan.json");
    const output = deps.env === undefined
      ? Deno.env.get("GITHUB_OUTPUT")
      : deps.env.GITHUB_OUTPUT;
    if (output === undefined || output.length === 0) {
      throw new Error("native matrix planner output is unavailable");
    }
    await Deno.writeTextFile(
      output,
      'matrix={"include":[]}\nplanDigest=' + result.planDigest +
        "\nhasCells=false\n" + noRepairFanoutOutputs(),
      { append: true },
    );
    console.log(
      JSON.stringify(
        matrixPlanCarrierOf({
          waveId: plan.waveId,
          run: plan.run,
          controllerSha: hosted.controllerSha,
          generation: execution.generation,
          planDigest: result.planDigest,
          prepared: 0,
        }),
      ),
    );
    printPlanDiagnostic(() =>
      matrixPlanDiagnosticLineOf({
        waveId: plan.waveId,
        prepared: 0,
        cause: emptyPlanCause,
      })
    );
  }
  if (result === null) throw new Error("matrix executable produced no result");
  return result;
}

/** Advisory only: building or printing the line never changes the plan. */
function printPlanDiagnostic(line: () => MatrixPlanDiagnosticLineV1): void {
  try {
    console.log(JSON.stringify(line()));
  } catch {
    // The carrier already printed; the diagnostic is a convenience.
  }
}
