/** Independent GraphQL chunks must not serialize a 60-record repair pass. */
import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import type { HttpRequestV1, HttpResponseV1 } from "../../src/github/http.ts";
import { GitHubApiClient } from "../../src/github/client.ts";
import { DurableGitHubCooldownGate } from "../../src/repair/github-cooldown.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { PASS_SUMMARY_LINE_KIND } from "../../src/repair/pass-summary-line.ts";
import { repositoryConfig } from "../budget/helpers.ts";
import { FakeAuthProvider, FakeCooldownGate } from "../github/helpers.ts";
import { REPO, SHA1, SHA2, T0, workRecord } from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
} from "./helpers.ts";
import { seededSnapshot } from "./loop-rig.ts";

function response(request: HttpRequestV1, closedIssue: number | null = null) {
  const { query } = JSON.parse(request.body ?? "{}");
  const repository: Record<string, unknown> = {};
  for (
    const [, alias, number] of query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)
  ) {
    repository[alias] = {
      number: Number(number),
      state: Number(number) === closedIssue ? "CLOSED" : "OPEN",
    };
  }
  for (
    const [, alias, number] of query.matchAll(
      /(p\d+): pullRequest\(number: (\d+)\)/g,
    )
  ) {
    repository[alias] = {
      number: Number(number),
      state: "OPEN",
      headRefOid: SHA2,
      baseRefOid: SHA1,
      baseRefName: "development",
      commits: {
        nodes: [{
          commit: { oid: SHA2, statusCheckRollup: { state: "SUCCESS" } },
        }],
      },
      reviews: { nodes: [] },
    };
  }
  for (const [, alias] of query.matchAll(/(b\d+): ref\(/g)) {
    repository[alias] = { target: { oid: SHA1 } };
  }
  return {
    status: 200,
    headers: new Headers(),
    bodyText: JSON.stringify({ data: { repository } }),
  };
}

/** One injected second per concurrent wave, with no wall-clock sleeps. */
function network(clock: FakeClock) {
  const pending: (() => void)[] = [];
  let active = 0;
  let peak = 0;
  let calls = 0;
  const read = async (operation: () => HttpResponseV1) => {
    calls++;
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise<void>((resolve) => {
        if (pending.length === 0) {
          queueMicrotask(async () => {
            for (let i = 0; i < 100; i++) await Promise.resolve();
            clock.advance(1_000);
            for (const resume of pending.splice(0)) resume();
          });
        }
        pending.push(resolve);
      });
      return operation();
    } finally {
      active--;
    }
  };
  return { read, stats: () => ({ active, peak, calls }) };
}

function makeClient(
  clock: FakeClock,
  http: (request: HttpRequestV1) => Promise<HttpResponseV1>,
) {
  return new GitHubApiClient({
    repository: REPO,
    apiBaseUrl: "https://api.github.com",
    auth: new FakeAuthProvider(),
    cooldownGate: new FakeCooldownGate(),
    clock,
    http,
  });
}

Deno.test("repair live chunks: 60 PR records read in one wave and retain unchanged-input skips", async () => {
  const clock = new FakeClock(T0);
  const state = new MemoryState();
  const work = Array.from({ length: 60 }, (_, index) => {
    const id = `issue-parallel-${index}`;
    const branch = `sentinel/repair/${id}`;
    return workRecord(id, {
      source: { kind: "issue", id: String(100 + index), revision: SHA1 },
      related: { incidentId: null, issueNumber: 100 + index },
      target: {
        base: SHA1,
        branch,
        checkpoint: null,
        head: SHA2,
        pr: 1_000 + index,
      },
      counters: { attempts: 1, retries: 0, reviewRounds: 0 },
      intent: {
        kind: "implementation",
        key: `impl:${index.toString(16).padStart(64, "0")}`,
        startedAt: T0,
        branch,
        expectedHead: null,
        observedBase: SHA1,
        pr: null,
        requestId: index.toString(16).padStart(64, "0"),
        resultId: null,
      },
    });
  });
  state.repair = seededSnapshot(work);
  state.repairHead = SHA1;
  const net = network(clock);
  let closedIssue: number | null = null;
  const client = makeClient(
    clock,
    (request) => net.read(() => response(request, closedIssue)),
  );
  const github = Object.assign(
    new FakeGithub({ baseSha: SHA1, openIssues: [] }),
    {
      readLiveInputs: client.readLiveInputs.bind(client),
    },
  );
  const configs = [repositoryConfig()];
  const deps = {
    ciMinutes: INACTIVE_CI_MINUTES,
    clock,
    state,
    configs,
    controllerSha: SHA1,
    github,
    githubCooldown: new DurableGitHubCooldownGate({ state, clock }),
    incidents: new FakeIncidents({ summaries: [], evidence: null }),
    replay: new FakeReplay(),
    model: new FakeModel({ head: SHA2, changedPaths: ["src/app.ts"] }),
    budget: new RollingStartBudget({ clock, state, configs }),
    externalImplementations: true,
  };
  const pass = async () => {
    const lines: string[] = [];
    const stepped: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) =>
      lines.push(args.map(String).join(" "));
    try {
      await runRepairCycle(deps, {
        deadline: clock.now() + 90 * 60_000,
        stepLimit: 1_000,
        modelStartsEnabled: true,
        onStep: (id) => stepped.push(id),
      });
    } finally {
      console.log = original;
    }
    const summaries = lines.map((line) => JSON.parse(line)).filter((line) =>
      line.kind === PASS_SUMMARY_LINE_KIND
    );
    assert.equal(summaries.length, 1);
    return { stepped, summary: summaries[0] };
  };

  const first = await pass();
  assert.equal(first.summary.recordsRead, 60);
  assert.equal(first.summary.batchReads, 1);
  assert.equal(first.summary.batchUnavailable, 0);
  assert.equal(first.stepped.length, 60);
  assert.deepEqual(net.stats(), { active: 0, peak: 2, calls: 2 });
  assert.equal(
    clock.now() - T0,
    1_000,
    "121 inputs need one wave, not two serial round trips",
  );

  clock.advance(5 * 60_000);
  const head = state.repairHead;
  const unchanged = await pass();
  assert.deepEqual(unchanged.stepped, []);
  assert.equal(unchanged.summary.recordsSkipped, 60);
  assert.equal(state.repairHead, head, "unchanged inputs cost no write");

  closedIssue = 100;
  clock.advance(5 * 60_000);
  const changed = await pass();
  assert.deepEqual(changed.stepped, [work[0].id]);
  assert.equal(changed.summary.recordsSkipped, 59);
  assert.deepEqual(state.repair!.reservations, [], "no model charge");
  assert.deepEqual(
    github.calls,
    ["listOpenIssues", "listOpenIssues", "listOpenIssues"],
    "only intake reads, no per-record fallback or effects",
  );
  assert.equal(net.stats().calls, 6, "two exhaustive queries per pass");
});
