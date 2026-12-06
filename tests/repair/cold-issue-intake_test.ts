import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import { portOk } from "../../src/contracts/ports.ts";
import { runRepairTierMaintenance } from "../../src/host/repair-tier-maintenance.ts";
import { planMatrixWave } from "../../src/host/matrix-planner.ts";
import { workItemIdForIssue } from "../../src/repair/keys.ts";
import { prepareMatrixIntakeV1 } from "../../src/repair/loop-intake.ts";
import { REPO, SHA1, T0, workRecord } from "../state/helpers.ts";
import { repairConfigs } from "./helpers.ts";
import {
  issueRecord,
  makeRig,
  RelationsFakeGithub,
  seededSnapshot,
} from "./loop-rig.ts";

async function archivedIssue() {
  const github = new RelationsFakeGithub({ baseSha: SHA1 });
  const rig = await makeRig("cold-issue", {
    githubPort: github,
    summaries: false,
  });
  try {
    const record = workRecord(workItemIdForIssue(REPO, 4), {
      nextStep: "blocked",
      source: { kind: "issue", id: "4", revision: SHA1 },
      related: { incidentId: null, issueNumber: 4 },
      blocker: {
        kind: "missing_evidence",
        message: "issue was closed",
        since: T0,
      },
    });
    const seed = await rig.store.writeRepair(seededSnapshot([record]), null);
    assert.ok(seed.ok && seed.value.status === "applied");
    const demotion = await rig.store.tierRepair({
      expectedHead: seed.value.head,
      now: T0,
      listedRepositories: [REPO],
      openIssueWorkIds: new Set(),
      demotionBudget: 8,
    });
    assert.ok(
      demotion.ok && demotion.value.status === "applied" &&
        demotion.value.demoted === 1,
    );
    return { github, rig, record, head: demotion.value.head };
  } catch (error) {
    await rig.ctx.cleanup();
    throw error;
  }
}

Deno.test("matrix intake defers the archived blocked issue and plans a cell for its new neighbour", async () => {
  const { github, rig, record } = await archivedIssue();
  const configs = repairConfigs({
    adapter: { kind: "github" },
    sessionBound: { maxDurationMs: 240_000, maxOutputChars: 200_000 },
  });
  const lines: string[] = [];
  const log = console.log;
  try {
    github.listed = [
      issueRecord(4),
      issueRecord(7, { relations: { openBlockers: [], subIssueCount: 0 } }),
    ];
    for (const issue of github.listed) github.latest.set(issue.number, issue);
    console.log = (line) => lines.push(String(line));
    const deps = {
      configs,
      state: rig.store,
      github,
      githubCooldown: rig.githubCooldown,
      clock: rig.clock,
      controllerSha: SHA1,
      incidents: rig.incidents,
      replay: rig.replay,
      model: rig.model,
      budget: new RollingStartBudget({
        clock: rig.clock,
        state: rig.store,
        configs,
      }),
      ciMinutes: INACTIVE_CI_MINUTES,
    };
    const deadline = T0 + 60 * 60_000;
    const outcome = await prepareMatrixIntakeV1(deps, {
      deadline,
      modelStartsEnabled: false,
    });
    assert.equal(outcome.status, "idle", JSON.stringify(outcome));
    const report = await planMatrixWave(deps, {
      waveId: "cold-issue-intake",
      run: { runId: 1, runAttempt: 1, launcherSha: SHA1 },
      runtimeSha: SHA1,
      generation: 1,
      deadline,
      plannedAt: rig.clock.now(),
    });
    const sibling = workItemIdForIssue(REPO, 7);
    assert.deepEqual(report.plan.cells.map((cell) => cell.taskId), [sibling]);
    const view = await rig.store.readRepairTiered();
    assert.ok(view.ok && view.value.status === "found");
    assert.deepEqual(view.value.view.cold.work, [record]);
    assert.deepEqual(view.value.view.hot.work.map((row) => row.id), [
      workItemIdForIssue(REPO, 7),
    ]);
    assert.ok(view.value.view.hot.work[0].target.branch);
    assert.deepEqual(
      view.value.view.hot.reservations.map(
        (row) => [row.taskId, row.id, row.outcome],
      ),
      [[sibling, report.plan.cells[0].reservationId, "reserved"]],
    );
    assert.deepEqual(view.value.view.cold.reservations, []);
    assert.equal(rig.model.requests.length, 0);
    assert.ok(
      lines.map((line) => JSON.parse(line)).some((row) =>
        row.kind === "sentinel_step" && row.recordId === record.id &&
        row.reason === "cold_repair_record" && row.outcome === "deferred"
      ),
    );
  } finally {
    console.log = log;
    await rig.ctx.cleanup();
  }
});

Deno.test("tier maintenance restores a reopened issue from a wholly cold repository while release is disabled", async () => {
  const { rig, record } = await archivedIssue();
  try {
    let targetTipReads = 0;
    const pass = await runRepairTierMaintenance({
      configuredRepositories: [{ ...REPO, name: "unreadable" }, REPO],
      store: rig.store,
      clock: rig.clock,
      deadlineAt: T0 + 60_000,
      demotionBudget: 8,
      listOpenIssueNumbers: (repository) => {
        if (repository.name === "unreadable") throw new Error("read failed");
        assert.deepEqual(repository, REPO);
        return Promise.resolve(portOk([4]));
      },
      releasePath: () => Promise.resolve(portOk("disabled" as const)),
      readTargetTip: () => {
        targetTipReads++;
        return Promise.resolve(portOk(null));
      },
    });
    assert.equal(pass.promoted, 1);
    assert.equal(targetTipReads, 0);
    assert.deepEqual((await rig.snapshot()).work, [record]);
  } finally {
    await rig.ctx.cleanup();
  }
});
