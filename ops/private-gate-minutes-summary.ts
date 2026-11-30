import type {
  PrivateGateBaseBindingV1,
  PrivateGateExecutionBindingV1,
  PrivateGateReceiptV1,
  PrivateGateStateV1,
} from "../src/contracts/private-gate.ts";
import {
  gateMinutesId,
  gateMinutesObject,
  type OpenPrivateGateMinutesV1,
  privateGateMinutesRun,
  type PrivateGateMinutesScopeV1,
  readPrivateGateRunMinutes,
} from "./private-gate-minutes.ts";

export interface DeliveredPrivateGateRepairV1 {
  /** Only include repairs whose authoritative completion was verified this cycle. */
  receipt: PrivateGateReceiptV1;
  /** All requests for this work item, including failed and superseded gates. */
  readRequests(): Promise<readonly PrivateGateStateV1[] | null>;
}

export interface PrivateGateCycleMinutesInputV1 {
  delivered: readonly DeliveredPrivateGateRepairV1[];
  observedRequests?: readonly PrivateGateStateV1[];
  attributionRequests?: readonly PrivateGateStateV1<PrivateGateBaseBindingV1>[];
  open: OpenPrivateGateMinutesV1;
}

interface RequestMinutes {
  runs: number;
  minutes: number;
  duplicateMinutes: number;
  duplicateRuns: number;
  complete: boolean;
}

export interface PrivateGateCycleMinutesV1 {
  deliveredRepairs: number;
  measuredRepairs: number;
  deliveredMinutes: number;
  duplicateMinutes: number;
  duplicateRuns: number;
  incompleteRequests: number;
  attribution?: {
    requests: number;
    runs: number;
    minutes: number;
    complete: boolean;
  };
}

const EMPTY_REQUEST: RequestMinutes = {
  runs: 0,
  minutes: 0,
  duplicateMinutes: 0,
  duplicateRuns: 0,
  complete: true,
};

async function readRequestMinutes(
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  scope: PrivateGateMinutesScopeV1,
): Promise<RequestMinutes> {
  const { request } = state;
  const { gate, workflowId, workflowPath, event } = request.binding;
  const known = new Set([
    ...state.duplicates,
    ...state.sends.flatMap(({ runId }) => runId === null ? [] : [runId]),
  ]);
  if (state.canonical !== null) known.add(state.canonical.id);
  const rows = await scope.pages(
    `/actions/workflows/${workflowId}/runs`,
    "workflow_runs",
    { branch: request.ref, event },
  );
  const runs = new Map<
    number,
    { run: ReturnType<typeof privateGateMinutesRun>; number: number }
  >();
  const runNumbers = new Set<number>();
  let complete = true;
  for (const raw of rows) {
    const row = gateMinutesObject(raw);
    const run = privateGateMinutesRun(row, gate);
    const number = gateMinutesId(row.run_number);
    if (
      row.event !== event || row.head_branch !== request.ref ||
      row.workflow_id !== workflowId || typeof row.path !== "string" ||
      row.path !== workflowPath || runs.has(run.id) || runNumbers.has(number)
    ) {
      complete = false;
      continue;
    }
    // The exact ref still incurred usage if its runner used an unexpected commit.
    if (run.head !== request.commit) complete = false;
    runs.set(run.id, { run, number });
    runNumbers.add(number);
  }
  if (
    (runs.size === 0 && state.sends.length > 0) ||
    [...known].some((id) => !runs.has(id))
  ) complete = false;
  // Run numbers increase within a workflow, including after a lost response.
  const canonical = [...runs.values()].sort((a, b) => a.number - b.number)[0]
    ?.run.id;
  const result = { ...EMPTY_REQUEST, complete, runs: runs.size };
  for (const { run } of runs.values()) {
    const duplicate = run.id !== canonical;
    if (duplicate) result.duplicateRuns++;
    try {
      const measured = await readPrivateGateRunMinutes(scope, run);
      result.complete &&= measured.complete;
      result.minutes += measured.minutes;
      if (duplicate) result.duplicateMinutes += measured.minutes;
    } catch {
      result.complete = false;
    }
  }
  return result;
}

/** Attribute only exact request refs to repairs. Report estimate lower bounds on incomplete reads. */
export async function readPrivateGateCycleMinutes(
  input: PrivateGateCycleMinutesInputV1,
): Promise<PrivateGateCycleMinutesV1> {
  const requests = new Map<
    string,
    PrivateGateStateV1<PrivateGateExecutionBindingV1>
  >(
    (input.observedRequests ?? []).map((state) => [state.request.key, state]),
  );
  const attribution = new Map(
    (input.attributionRequests ?? []).map((
      state,
    ) => [state.request.key, state]),
  );
  for (const [key, state] of attribution) requests.set(key, state);
  const delivered = new Map<
    PrivateGateStateV1["request"]["binding"]["workId"],
    readonly PrivateGateStateV1<PrivateGateExecutionBindingV1>[] | null
  >();
  for (const delivery of input.delivered) {
    const { receipt } = delivery;
    const { workId } = receipt.request.binding;
    if (receipt.outcome !== "passed" || delivered.has(workId)) continue;
    let history: readonly PrivateGateStateV1[] | null;
    try {
      history = await delivery.readRequests();
    } catch {
      history = null;
    }
    if (
      history?.some((row) => row.request.key === receipt.request.key) !==
        true ||
      history.some((row) =>
        row.request.binding.workId !== workId ||
        row.request.binding.target.id !== receipt.request.binding.target.id
      )
    ) history = null;
    delivered.set(
      workId,
      history === null ? null : [
        ...history,
        ...[...attribution.values()].filter((row) =>
          row.attributionWorkId === workId &&
          row.request.binding.target.id === receipt.request.binding.target.id
        ),
      ],
    );
    for (const row of history ?? []) requests.set(row.request.key, row);
  }

  const scopes = new Map<string, Promise<PrivateGateMinutesScopeV1>>();
  const measured = new Map<string, RequestMinutes>();
  let duplicateMinutes = 0;
  let duplicateRuns = 0;
  let incompleteRequests = 0;
  for (const [key, state] of requests) {
    let result = EMPTY_REQUEST;
    if (
      state.sends.length > 0 || state.canonical !== null ||
      state.duplicates.length > 0
    ) {
      try {
        const { gate } = state.request.binding;
        const address = `${gate.id}:${gate.fullName.toLowerCase()}`;
        let scope = scopes.get(address);
        if (scope === undefined) {
          scope = input.open(gate);
          scopes.set(address, scope);
        }
        result = await readRequestMinutes(state, await scope);
      } catch {
        result = { ...EMPTY_REQUEST, complete: false };
      }
    }
    measured.set(key, result);
    duplicateMinutes += result.duplicateMinutes;
    duplicateRuns += result.duplicateRuns;
    if (!result.complete) incompleteRequests++;
  }

  let deliveredMinutes = 0;
  let measuredRepairs = 0;
  for (const history of delivered.values()) {
    if (history === null) continue;
    const costs = [...new Set(history.map((row) => row.request.key))].map(
      (key) => measured.get(key)!,
    );
    deliveredMinutes += costs.reduce(
      (total, result) => total + result.minutes,
      0,
    );
    if (costs.every((result) => result.complete)) measuredRepairs++;
  }
  const baseCosts = [...attribution.keys()].map((key) => measured.get(key)!);
  return {
    deliveredRepairs: delivered.size,
    measuredRepairs,
    deliveredMinutes,
    duplicateMinutes,
    duplicateRuns,
    incompleteRequests,
    ...(input.attributionRequests === undefined ? {} : {
      attribution: {
        requests: baseCosts.length,
        runs: baseCosts.reduce((total, item) => total + item.runs, 0),
        minutes: baseCosts.reduce((total, item) => total + item.minutes, 0),
        complete: baseCosts.every((item) => item.complete),
      },
    }),
  };
}

export function renderPrivateGateMinutesSummary(
  summary: PrivateGateCycleMinutesV1,
  coverage: {
    incompleteDeliveries?: boolean;
    incompleteRequests?: boolean;
    landedWithoutReceipt?: number;
    incompleteAttribution?: boolean;
  } = {},
): string {
  const {
    deliveredRepairs,
    measuredRepairs,
    deliveredMinutes,
    duplicateMinutes,
    duplicateRuns,
    incompleteRequests,
  } = summary;
  const partialRepairs = coverage.incompleteDeliveries ||
    measuredRepairs < deliveredRepairs;
  const partialRequests = coverage.incompleteRequests || partialRepairs ||
    incompleteRequests > 0;
  const lowerBound = (n: number, partial: boolean) =>
    partial ? `at least ${n}` : String(n);
  const average = deliveredRepairs === 0 || partialRepairs
    ? "unavailable"
    : (deliveredMinutes / deliveredRepairs).toFixed(2);
  const base = summary.attribution;
  const partialAttribution = coverage.incompleteAttribution === true ||
    base?.complete === false;
  return [
    "### Private gate Actions minutes",
    "",
    "Estimates round each completed job and apply its runner weight.",
    "Duplicate totals cover the gate history of repairs updated this cycle.",
    ...(base === undefined ? [] : [
      `Base attribution used ${
        lowerBound(base.runs, partialAttribution)
      } runs across ${lowerBound(base.requests, partialAttribution)} ${
        base.requests === 1 ? "request" : "requests"
      } (${lowerBound(base.minutes, partialAttribution)} estimated minutes).`,
    ]),
    ...(coverage.landedWithoutReceipt === undefined ? [] : [
      `Landed without a verified gate receipt: ${
        lowerBound(
          coverage.landedWithoutReceipt,
          coverage.incompleteDeliveries ?? false,
        )
      }.`,
    ]),
    "",
    "| Gate-delivered repairs | Minutes for those repairs | Minutes per delivered repair | Duplicate dispatch runs observed | Minutes for those duplicates |",
    "| ---: | ---: | ---: | ---: | ---: |",
    `| ${
      lowerBound(deliveredRepairs, coverage.incompleteDeliveries ?? false)
    } | ${lowerBound(deliveredMinutes, partialRepairs)} | ${average} | ${
      lowerBound(duplicateRuns, partialRequests)
    } | ${lowerBound(duplicateMinutes, partialRequests)} |`,
    "",
  ].join("\n");
}

/** The summary is advisory and never changes gate authorization or repair state. */
export async function emitPrivateGateMinutesSummary(
  input: PrivateGateCycleMinutesInputV1 & {
    stepSummaryPath?: string | null;
    incompleteDeliveries?: boolean;
    incompleteRequests?: boolean;
    landedWithoutReceipt?: number;
    incompleteAttribution?: boolean;
    appendFile?: (path: string, text: string) => Promise<void>;
  },
): Promise<void> {
  const path = input.stepSummaryPath;
  if (!path) return;
  const append = input.appendFile ??
    ((path: string, text: string) =>
      Deno.writeTextFile(path, text, { append: true }));
  try {
    await append(
      path,
      renderPrivateGateMinutesSummary(
        await readPrivateGateCycleMinutes(input),
        input,
      ),
    );
  } catch {
    // Unavailable advisory reporting cannot affect a completed repair.
  }
}
