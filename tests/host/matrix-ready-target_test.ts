import assert from "node:assert/strict";
import { runActionsRepairHost } from "../../src/host/actions.ts";
import { runActionsMatrixAggregateCycles } from "../../src/host/matrix-actions.ts";
import { rig } from "./matrix-actions-fixtures.ts";
import { runFreshMatrixCells } from "./matrix-actions-cell-fixtures.ts";

Deno.test("matrix readiness: the fast target starts native review before publication or sibling arrival", async () => {
  const r = await rig();
  const finish = Promise.withResolvers<void>();
  let overlapWatchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const { planner, results, archive } = await runFreshMatrixCells(r, false);
    const self = r.github.get("ubiquity-sentinel/sentinel")!;
    const foreign = r.github.get("ubiquity/ai.ubq.fi")!;
    for (const port of [self, foreign]) {
      port.prepareBaseRefresh = () =>
        Promise.reject(new Error("unchanged fixture base must not refresh"));
    }
    let siblingReady = false;
    let concurrentReviews = false;
    let polls = 0;
    let activeWrites = 0;
    let peakWrites = 0;
    let casConflicts = 0;
    let writes = 0;
    const before = await r.store.readRepair();
    assert.ok(before.ok && before.value.status === "found");
    const originalCharges = before.value.snapshot.reservations.map((row) =>
      row.id
    );
    const deps = await r.job("ready-aggregate", "repair", {
      finish: finish.promise,
      onStart(slug): void {
        if (slug !== "ubiquity/ai.ubq.fi") return;
        const fast = deps.candidateReviews.get("ubiquity-sentinel/sentinel");
        const first = fast?.starts[0];
        concurrentReviews = fast !== undefined && first !== undefined &&
          fast.service.owns(first.requestId) &&
          self.candidatePullRequests.size === 0;
        finish.resolve();
      },
    });
    const result = await runActionsRepairHost({
      ...deps,
      model: {
        modelId: "gpt-reserve",
        runModel: () => Promise.reject(new Error("aggregate cannot infer")),
      },
      runTargetCycles: (input) => {
        const read = input.state.readRepair.bind(input.state);
        const write = input.state.writeRepair.bind(input.state);
        input.state.writeRepair = async (next, expected) => {
          activeWrites++;
          peakWrites = Math.max(peakWrites, activeWrites);
          try {
            const current = await read();
            assert.ok(current.ok && current.value.status === "found");
            assert.equal(
              expected,
              current.value.head,
              "each resumed operation revalidates the current shared head",
            );
            for (const id of originalCharges) {
              assert.ok(
                next.reservations.some((row) => row.id === id),
                "another target's reservation survives the resumed write",
              );
            }
            const saved = await write(next, expected);
            if (saved.ok && saved.value.status === "conflict") casConflicts++;
            writes++;
            return saved;
          } finally {
            activeWrites--;
          }
        };
        return runActionsMatrixAggregateCycles(
          // Explicit trusted start capability; every external model port is fake.
          { ...input, modelStartsEnabled: true },
          {
            recover: () =>
              Promise.resolve([{
                plan: planner.plan,
                planDigest: planner.planDigest,
                results: results.filter((row) =>
                  siblingReady || row.repository.name === "sentinel"
                ),
                bundlesDir: archive,
                provenance: {
                  run: planner.plan.run,
                  plannerJobId: 101,
                  cellJobIds: [102, 103],
                },
              }]),
          },
          { planDigest: planner.planDigest },
          {
            pollWait: async (ms) => {
              polls++;
              try {
                assert.equal(polls, 1);
                const fast = deps.candidateReviews.get(
                  "ubiquity-sentinel/sentinel",
                );
                assert.ok(
                  fast && fast.starts.length === 1,
                  "the verified fast target reaches native review before its sibling arrives",
                );
                assert.ok(fast.service.owns(fast.starts[0].requestId));
                assert.deepEqual(fast.starts[0].paths, ["repair.txt"]);
                assert.equal(
                  deps.candidateReviews.get("ubiquity/ai.ubq.fi")?.starts
                    .length ?? 0,
                  0,
                );
                const observed = await input.state.readRepair();
                assert.ok(observed.ok && observed.value.status === "found");
                const work = observed.value.snapshot.work.find((row) =>
                  row.repository.name === "sentinel"
                );
                assert.equal(
                  work?.target.candidateState?.preserved?.head,
                  fast.starts[0].head,
                );
                assert.equal(work?.target.pr, null);
                assert.equal(self.candidatePullRequests.size, 0);
              } catch (error) {
                finish.resolve();
                throw error;
              }
              siblingReady = true;
              // A scheduling regression must fail the overlap assertion instead
              // of leaving a scripted native result behind a frozen clock.
              overlapWatchdog = setTimeout(finish.resolve, 30_000);
              r.clock.advance(ms);
            },
          },
        );
      },
    });
    assert.equal(result.status, "ran");
    assert.equal(polls, 1);
    assert.ok(
      concurrentReviews,
      "the later target reaches native review while the fast review is still owned",
    );
    for (const [slug, port] of r.github) {
      const native = deps.candidateReviews.get(slug);
      assert.ok(native);
      assert.equal(native.starts.length, 1);
      const [start] = native.starts;
      assert.deepEqual(start.session.sent, [
        "initialize",
        "thread/start",
        "review/start",
      ]);
      assert.equal(start.session.closed, 1);
      assert.ok(native.completions.includes(start.requestId));
      assert.equal(port.calls.includes("requestReview"), false);
      const [pull] = port.candidatePullRequests.values();
      assert.equal(port.candidatePullRequests.size, 1);
      assert.equal(pull.head, start.head);
      assert.deepEqual(native.comments, [{
        pr: pull.number,
        head: start.head,
      }]);
    }
    assert.equal(peakWrites, 1);
    assert.equal(casConflicts, 0);
    assert.ok(
      writes >= 4,
      "both target lifecycles commit meaningful transitions",
    );
    assert.equal(self.drains.length, 1);
    assert.equal(foreign.drains.length, 1);
    assert.equal(
      self.drains[0].deadline,
      foreign.drains[0].deadline,
      "every target retains the original shared deadline",
    );
    const after = await r.store.readRepair();
    assert.ok(after.ok && after.value.status === "found");
    assert.equal(
      after.value.snapshot.reservations.filter((row) =>
        row.purpose === "review_request"
      ).length,
      2,
    );
    assert.ok(
      after.value.snapshot.reservations.every((row) =>
        row.outcome === "submitted"
      ),
    );
  } finally {
    clearTimeout(overlapWatchdog);
    finish.resolve();
    await r.cleanup();
  }
});
