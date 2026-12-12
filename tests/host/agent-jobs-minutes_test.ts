import assert from "node:assert/strict";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import {
  parsePrivateActionsBudgetMicros,
  PRIVATE_ACTIONS_DEFAULT_BUDGET_USD,
  privateActionsUsd,
  requirePrivateAgentJobsBudget,
} from "../../ops/agent-jobs-minutes.ts";
import { planAgentJobs } from "../../ops/agent-jobs-plan.ts";

const [, privateProfile] = HOSTED_CONTROLLER_PROFILES;
const privateRepo = "owner/secret";
const request = (repository: string, job: Record<string, unknown> = {}) => ({
  id: repository.split("/")[1],
  repository,
  prompt: "Check fixture",
  minutes: 2,
  ...job,
});

Deno.test("private on-demand budget prices the worst cell and defaults to the Free credit", async () => {
  const plan = planAgentJobs([
    request(privateRepo, { minutes: 5 }),
    request(privateRepo, { id: "other", minutes: 10 }),
    request(privateRepo, { id: "mac", minutes: 3, runner: "macos-arm64" }),
  ], { profile: privateProfile, maxCells: 2 });
  // A ten-minute arm64 cell costs $0.05; a three-minute macOS cell costs $0.186.
  assert.equal(PRIVATE_ACTIONS_DEFAULT_BUDGET_USD, "12");
  assert.equal(parsePrivateActionsBudgetMicros(undefined), 12_000_000);
  assert.equal(privateActionsUsd(236_000), "0.236000");
  await requirePrivateAgentJobsBudget(
    plan,
    "0.24",
    () => Promise.resolve(4_000),
  );
  await assert.rejects(
    requirePrivateAgentJobsBudget(plan, "0.24", () => Promise.resolve(5_000)),
    /used=\$0\.005000 budget=\$0\.240000 remaining=\$0\.235000 requested=\$0\.236000/,
  );
  const unavailable = () => Promise.reject(new Error("private output"));
  await assert.rejects(
    requirePrivateAgentJobsBudget(plan, "", unavailable),
    /monthly Actions spend is unavailable/,
  );
  await assert.rejects(
    requirePrivateAgentJobsBudget(plan, "12x", unavailable),
    /private Actions budget is unavailable/,
  );
  await assert.rejects(
    requirePrivateAgentJobsBudget(plan, "0", () => Promise.resolve(0)),
    /remaining=\$0\.000000 requested=\$0\.236000/,
  );
});
