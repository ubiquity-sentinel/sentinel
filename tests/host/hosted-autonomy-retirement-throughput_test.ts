import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { runHostedClosurePass } from "../../ops/hosted-autonomy-closure-pass.ts";
import {
  isHostedRetired,
  planHostedRetirements,
} from "../../ops/hosted-autonomy-closures.ts";
import { runHostedRetiredPullPass } from "../../ops/hosted-autonomy-retired-pulls.ts";
import { refundedReviewIntentStatus } from "../../src/repair/loop-accounting.ts";
import { reviewOperationKey } from "../../src/repair/keys.ts";
import { HOSTED_AUTONOMY_RETIRED } from "../../ops/hosted-autonomy-policy.ts";
import {
  createHostedAutonomyScopes,
  type HostedAutonomyPassContextV1,
} from "../../ops/hosted-autonomy-scopes.ts";
import { foreignRecord } from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot } from "./hosted-autonomy-rig.ts";
import { hostedIssueKey } from "../../ops/hosted-autonomy-policy.ts";
import { reservation, T0 } from "../state/helpers.ts";

async function fixture(count: number, unprovedRefund = false) {
  const records = Array.from({ length: count }, (_, index) => {
    const original = foreignRecord();
    const issue = index + 1;
    const id = `issue-ubiquity-other-target-${issue}`;
    return foreignRecord({
      id,
      source: { ...original.source, id: String(issue) },
      related: { ...original.related, issueNumber: issue },
      target: {
        ...original.target,
        branch: `sentinel/repair/${id}`,
        pr: issue,
      },
      intent: unprovedRefund
        ? {
          kind: "review_request",
          key: reviewOperationKey(
            issue,
            original.target.head!,
            original.counters.reviewRounds + 1,
          ),
          startedAt: T0 + 1000,
          branch: `sentinel/repair/${id}`,
          expectedHead: original.target.head,
          observedBase: original.target.base,
          pr: issue,
          requestId: `retirement-charge-${index}`,
          resultId: null,
        }
        : null,
    });
  });
  const charges = records.map((record, index) =>
    reservation(`retirement-charge-${index}`, {
      repository: record.repository,
      taskId: record.id,
      head: record.target.head,
      purpose: unprovedRefund ? "review_request" : "implementation",
      attempt: unprovedRefund ? record.counters.reviewRounds + 1 : 1,
      outcome: unprovedRefund ? "confirmed_not_submitted" : "submitted",
      settledAt: T0 + 2000,
      proofRef: unprovedRefund
        ? "artifact://sentinel/review-checkout/another-reservation"
        : null,
    })
  );
  const { rig, github } = await makeRig("retirement-throughput", {
    repair: repairSnapshot(records, [], [], charges),
  });
  let now = T0 + 5000;
  const deps = {
    ciMinutes: INACTIVE_CI_MINUTES,
    state: rig.state,
    githubFor: () => github,
    clock: { now: () => now },
  };
  const repair = await rig.state.readRepair();
  const release = await rig.state.readRelease();
  assert.ok(repair.ok && repair.value.status === "found");
  assert.ok(release.ok && release.value.status === "found");
  const context: HostedAutonomyPassContextV1 = {
    deps,
    snapshot: repair.value.snapshot,
    observedHead: repair.value.head,
    initialHead: repair.value.head,
    releaseSnapshot: release.value.snapshot,
    actions: [],
    revisions: [],
    closedIssues: new Set(
      records.map((record) =>
        hostedIssueKey(record.repository, record.related.issueNumber!)
      ),
    ),
    foreignMerged: new Map(),
    dedicatedReservations: new Set(),
    ...createHostedAutonomyScopes(deps),
  };
  return {
    rig,
    github,
    records: repair.value.snapshot.work,
    charges: repair.value.snapshot.reservations,
    context,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

Deno.test("retirement throughput: hot-tier status reads overlap before the single trusted write", async () => {
  const f = await fixture(25);
  try {
    const start = f.now();
    let active = 0, peak = 0, waves = 0;
    const reads: number[] = [];
    f.github.readPullStatus = async (number) => {
      if (active === 0) {
        waves++;
        f.advance(1000);
      }
      peak = Math.max(peak, ++active);
      reads.push(number);
      await Promise.resolve();
      active--;
      return { number, state: "closed", merged: false };
    };
    let deliveryReads = 0;
    f.github.readPull = () => {
      deliveryReads++;
      return Promise.resolve(null);
    };
    const write = f.context.deps.state.writeRepair.bind(f.context.deps.state);
    f.context.deps.state.writeRepair = (snapshot, expectedHead) => {
      assert.equal(active, 0, "all admitted reads settle before a write");
      assert.equal(reads.length, 25);
      return write(snapshot, expectedHead);
    };
    const result = await runHostedClosurePass(f.context);
    assert.equal(peak, 4, "status reads overlap with a four-read bound");
    assert.equal(waves, 7, "25 statuses take seven waves, not 25 round trips");
    assert.equal(f.now() - start, 7000);
    assert.deepEqual(reads, f.records.map((record) => record.target.pr));
    assert.equal(result?.reason, "retired_records");
    assert.equal(f.rig.writes, 1);
    assert.equal(deliveryReads, 0, "retirement needs no delivery ancestry");
    assert.equal(f.rig.merges, 0);
    assert.deepEqual(f.rig.closed, []);
    assert.deepEqual(
      result?.actions,
      f.records.map((record) =>
        `retire:${record.id}:issue=${record.related.issueNumber}`
      ),
      "retirements retain snapshot order",
    );
    const after = await f.rig.state.readRepair();
    assert.ok(after.ok && after.value.status === "found");
    assert.deepEqual(after.value.snapshot.reservations, f.charges);
    for (const record of after.value.snapshot.work) {
      assert.equal(record.nextStep, "blocked");
      assert.equal(record.blocker?.message, HOSTED_AUTONOMY_RETIRED);
      assert.deepEqual(
        record.counters,
        f.records.find((row) => row.id === record.id)!.counters,
      );
    }
  } finally {
    await Deno.remove(f.rig.tmp, { recursive: true });
  }
});

Deno.test("retirement throughput: slow and failed reads drain without manufacturing retirement evidence", async () => {
  const f = await fixture(8);
  let releaseFirst!: () => void;
  const first = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let scanning: ReturnType<typeof runHostedClosurePass> | undefined;
  try {
    const reads: number[] = [];
    f.context.closedIssues.delete(hostedIssueKey(f.records[0].repository, 8));
    f.github.readPullStatus = async (number) => {
      reads.push(number);
      if (number === 1) await first;
      if (number === 4) return null;
      if (number === 6) throw new Error("unavailable");
      return {
        number: number === 5 ? 500 : number,
        state: number === 2 ? "open" : "closed",
        merged: number === 3,
      };
    };
    scanning = runHostedClosurePass(f.context);
    // The slow first read must not hold the other three read slots. No wall
    // clock sleeps or real API calls are involved in this simulated outage.
    for (let turns = 0; turns < 50 && reads.length < 7; turns++) {
      await Promise.resolve();
    }
    assert.deepEqual(reads, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(
      f.rig.writes,
      0,
      "a pending read cannot leak into a state write",
    );
    releaseFirst();
    const result = await scanning;
    assert.ok(result);
    assert.equal(result.reason, "retired_records");
    assert.equal(f.rig.writes, 1);
    assert.equal(f.rig.merges, 0);
    assert.deepEqual(f.rig.closed, []);
    assert.deepEqual(
      result.actions,
      [1, 2, 7].map((issue) =>
        `retire:issue-ubiquity-other-target-${issue}:issue=${issue}`
      ),
    );
    const after = await f.rig.state.readRepair();
    assert.ok(after.ok && after.value.status === "found");
    assert.deepEqual(after.value.snapshot.reservations, f.charges);
    for (const issue of [3, 4, 5, 6, 8]) {
      const before = f.records.find((record) =>
        record.related.issueNumber === issue
      )!;
      assert.deepEqual(
        after.value.snapshot.work.find((record) => record.id === before.id),
        before,
        "merged, unreadable, mismatched and still-open issues keep their records",
      );
    }
  } finally {
    releaseFirst();
    await scanning;
    await Deno.remove(f.rig.tmp, { recursive: true });
  }
});

Deno.test("retirement throughput: an unproved refund retires once and its orphaned pull settles next pass", async () => {
  const f = await fixture(1, true);
  try {
    const [record] = f.records;
    const { pr, branch, head } = record.target;
    assert.ok(pr !== null && branch !== null && head !== null);
    assert.equal(
      refundedReviewIntentStatus(f.context.snapshot, record),
      "unproved",
    );
    let statusReads = 0, pullReads = 0, closes = 0, comments = 0;
    let open = true;
    f.github.readPullStatus = (number) => {
      statusReads++;
      return Promise.resolve({ number, state: "open", merged: false });
    };
    f.github.listPullsByHeadRef = (ref) => {
      assert.equal(ref, branch);
      pullReads++;
      return Promise.resolve([{
        number: pr,
        state: open ? "open" : "closed",
        merged: false,
        headSha: head,
        headRef: branch,
        baseRef: "main",
        author: "ubiquity-sentinel[bot]",
      }]);
    };
    f.github.readIssueClosingCommit = (issue) => {
      assert.equal(issue, record.related.issueNumber);
      return Promise.resolve({ open: false, closingCommit: null });
    };
    f.github.closePull = (number) => {
      assert.equal(number, pr);
      closes++;
      open = false;
      return Promise.resolve(true);
    };
    f.github.commentIssue = (number) => {
      assert.equal(number, pr);
      comments++;
      return Promise.resolve(true);
    };

    const deps = f.context.deps;
    const firstPass = f.now();
    const retirement = await runHostedClosurePass(f.context);
    assert.equal(retirement?.reason, "retired_records");
    assert.equal(f.rig.writes, 1);
    assert.deepEqual(f.context.snapshot.work[0].intent, record.intent);
    assert.deepEqual(
      await runHostedRetiredPullPass(deps, Infinity, deps.state, firstPass),
      [],
      "the retirement cycle must not read or close the pull",
    );
    assert.equal(pullReads, 0);

    f.advance(1);
    const secondPass = f.now();
    await runHostedClosurePass(f.context);
    assert.equal(
      f.rig.writes,
      1,
      "retirement must not rewrite the row next pass",
    );
    assert.equal(
      statusReads,
      1,
      "retired intents must not trigger status reads",
    );
    assert.ok(isHostedRetired(f.context.snapshot.work[0]));
    for (const closed of [false, true]) {
      assert.deepEqual(
        planHostedRetirements(
          f.context.snapshot,
          f.context.closedIssues,
          closed ? new Set([record.id]) : new Set(),
          undefined,
          closed ? new Set() : new Set([record.id]),
        ),
        [],
        "an open or closed pull cannot re-plan an already retired intent",
      );
    }
    await runHostedRetiredPullPass(deps, Infinity, deps.state, secondPass);
    assert.equal(pullReads, 1);
    assert.equal(closes, 1);
    assert.equal(comments, 1);
    assert.equal(f.rig.writes, 2, "settlement is the only later write");
    const read = await f.rig.state.readRepair();
    assert.ok(read.ok && read.value.status === "found");
    const settled = read.value.snapshot.work[0];
    assert.equal(settled.blocker?.since, firstPass);
    assert.equal(settled.retiredPullClosure?.outcome, "closed");
    assert.deepEqual(settled.intent, record.intent);
    assert.deepEqual(settled.counters, record.counters);
    assert.deepEqual(read.value.snapshot.reservations, f.charges);

    f.context.snapshot = read.value.snapshot;
    f.context.observedHead = read.value.head;
    f.advance(1);
    await runHostedClosurePass(f.context);
    assert.deepEqual(
      await runHostedRetiredPullPass(deps, Infinity, deps.state, f.now()),
      [],
    );
    assert.equal(statusReads, 1);
    assert.equal(pullReads, 1);
    assert.equal(closes, 1);
    assert.equal(comments, 1);
    assert.equal(f.rig.writes, 2, "a settled retired record is a no-op");
  } finally {
    await Deno.remove(f.rig.tmp, { recursive: true });
  }
});
