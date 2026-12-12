import { PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR } from "../src/contracts/private-gate-enrollment.ts";
import type { AgentJobRunner, AgentJobsPlanV1 } from "./agent-jobs-plan.ts";
import {
  type EnrolledGateMinutes,
  PRIVATE_GATE_MONTH_SPEND_PARTIAL,
} from "./private-gate-minutes-main.ts";
import rates from "./private-actions-rates.json" with { type: "json" };

export const PRIVATE_ACTIONS_BUDGET_VARIABLE =
  "SENTINEL_PRIVATE_ACTIONS_BUDGET_USD";
export const PRIVATE_ACTIONS_DEFAULT_BUDGET_USD = rates.defaultBudgetUsd;
const USD_MICROS = 1_000_000;

function usdMicros(value: string): number {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/.exec(value);
  if (!match) throw new Error("private Actions budget is unavailable");
  const whole = Number(match[1]);
  const fraction = match[2] ?? "";
  const micros = whole * USD_MICROS +
    Number((fraction + "000000").slice(0, 6));
  if (!Number.isSafeInteger(micros)) {
    throw new Error("private Actions budget is unavailable");
  }
  return micros;
}

/** Exact runner prices are the one table in `private-actions-rates.json`. */
export const PRIVATE_ACTIONS_RUNNER_MICROS_PER_MINUTE: Readonly<
  Record<AgentJobRunner, number>
> = Object.freeze({
  "linux-x64": usdMicros(rates.runnerUsdPerMinute["linux-x64"]),
  "linux-arm64": usdMicros(rates.runnerUsdPerMinute["linux-arm64"]),
  "linux-arm64-26": usdMicros(rates.runnerUsdPerMinute["linux-arm64-26"]),
  "macos-arm64": usdMicros(rates.runnerUsdPerMinute["macos-arm64"]),
});
const GATE_WEIGHTED_MINUTE_MICROS = usdMicros(rates.gateWeightedMinuteUsd);

export function parsePrivateActionsBudgetMicros(
  raw: string | undefined,
): number {
  const value = raw?.trim() || PRIVATE_ACTIONS_DEFAULT_BUDGET_USD;
  return usdMicros(value);
}

export function privateActionsUsd(micros: number): string {
  return (micros / USD_MICROS).toFixed(6);
}

function requestedMicros(plan: AgentJobsPlanV1): number {
  let total = 0;
  for (const cell of plan.cells) {
    if (cell.jobs.length === 0) {
      throw new Error("private Actions budget request is unavailable");
    }
    const worst = Math.max(
      ...cell.jobs.map((job) =>
        job.minutes * PRIVATE_ACTIONS_RUNNER_MICROS_PER_MINUTE[job.runner]
      ),
    );
    total += worst;
    if (!Number.isSafeInteger(total)) {
      throw new Error("private Actions budget request is unavailable");
    }
  }
  return total;
}

/**
 * The request's worst-case cell deadlines must fit the operator's remaining
 * dollar budget. Jobs in one cell run concurrently, so only the longest
 * deadline in that cell is spent.
 */
export async function requirePrivateAgentJobsBudget(
  plan: AgentJobsPlanV1,
  budgetRaw: string | undefined,
  readSpentMicros: () => Promise<number>,
): Promise<void> {
  const budget = parsePrivateActionsBudgetMicros(budgetRaw);
  const spent = await readSpentMicros().catch(() => NaN);
  if (!Number.isSafeInteger(spent) || spent < 0) {
    throw new Error("private monthly Actions spend is unavailable");
  }
  const requested = requestedMicros(plan);
  const remaining = Math.max(0, budget - spent);
  if (requested > remaining) {
    throw new Error(
      `private Actions budget is insufficient: used=$${
        privateActionsUsd(spent)
      } budget=$${privateActionsUsd(budget)} remaining=$${
        privateActionsUsd(remaining)
      } requested=$${privateActionsUsd(requested)}`,
    );
  }
}

/** Month-to-date compute spend in integer USD micros. */
export async function readPrivateActionsSpendMicros(
  repository: string,
  token: string,
  now: number,
  ghScratch: string,
  readGateMinutes?: (month: string) => Promise<EnrolledGateMinutes>,
): Promise<number> {
  const month = new Date(now).toISOString().slice(0, 7) + "-01";
  const output = await new Deno.Command("bash", {
    args: [
      "ops/private-actions-minutes.sh",
      month,
    ],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      GH_TOKEN: token,
      GH_REPO: repository,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_CONFIG_DIR: ghScratch + "/config",
      XDG_STATE_HOME: ghScratch + "/state",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  const stdout = new TextDecoder().decode(output.stdout).trim();
  if (!output.success || !/^(0|[1-9][0-9]*)\.[0-9]{6}$/.test(stdout)) {
    return NaN;
  }
  const base = usdMicros(stdout);
  const gate: EnrolledGateMinutes = readGateMinutes === undefined
    ? { minutes: 0, partial: false }
    : await readGateMinutes(month);
  const total = base + Math.ceil(gate.minutes * GATE_WEIGHTED_MINUTE_MICROS);
  if (gate.minutes < 0 || !Number.isSafeInteger(total)) return NaN;
  if (gate.partial) {
    if (gate.documentFault) {
      console.warn(PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR);
    }
    console.warn(
      `${PRIVATE_GATE_MONTH_SPEND_PARTIAL} (measured subtotal=${
        privateActionsUsd(total)
      })`,
    );
    return NaN;
  }
  return total;
}
