import assert from "node:assert/strict";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import type { IssueCandidateReviewStoreV1 } from "../../src/contracts/issue-candidate-review.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { reviewResultDigest } from "../../src/github/review-result-parser.ts";
import { candidateCorrectionAnchor } from "../../src/repair/issue-candidate-markers.ts";
import { createRunBounds } from "../../src/repair/loop-bounds.ts";
import { prepareImplementationStart } from "../../src/repair/loop-implementation.ts";
import { loadRepairContext } from "../../src/repair/loop-state.ts";
import { SHA1 } from "../state/helpers.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

const EDITED_BODY = "Display the title in the account overview.";

type Rig = Awaited<ReturnType<typeof reviewFirstRig>>;

function journalOf(rig: Rig): IssueCandidateReviewStoreV1 {
  return (rig.store as typeof rig.store & {
    issueCandidateReviews: IssueCandidateReviewStoreV1;
  }).issueCandidateReviews;
}

Deno.test("candidate task change in correction admission prevents a stale reservation", async () => {
  const rig = await reviewFirstRig("candidate-correction-task-change", {
    verdict: "p0",
  });
  try {
    const review = rig.github.issueCandidateReview;
    assert.ok(review);
    const restore = review.restore.bind(review);
    review.restore = (record) =>
      candidateCorrectionAnchor(record) === null
        ? restore(record)
        : Promise.resolve(portError("unavailable", "fixture correction pause"));
    await rig.runPass();
    review.restore = restore;

    const deps = {
      clock: rig.clock,
      state: rig.store,
      configs: rig.configs,
      controllerSha: SHA1,
      github: rig.github,
      githubCooldown: rig.githubCooldown,
      incidents: rig.incidents,
      replay: rig.replay,
      model: rig.model,
      budget: rig.budget,
      ciMinutes: INACTIVE_CI_MINUTES,
      issueReviewFirst: true,
    };
    const context = await loadRepairContext(
      deps,
      createRunBounds(deps, {
        deadline: rig.clock.now() + 60 * 60_000,
      }),
    );
    assert.ok(context);
    const record = context.snapshot.work[0]!;
    assert.ok(candidateCorrectionAnchor(record));
    const reservations = context.snapshot.reservations;
    let edited: string | null = null;
    const outcome = await prepareImplementationStart(
      deps,
      context,
      record,
      rig.configs[0]!,
      async (request) => {
        assert.ok(
          request.reviewFindings?.some((finding) => finding.severity === "P0"),
        );
        edited = await rig.setTaskBody(EDITED_BODY);
        return true;
      },
    );
    assert.ok(
      edited && edited !== rig.taskDigest,
      "correction preparation edited the task",
    );
    assert.notEqual(
      outcome.kind,
      "prepared",
      "old findings reserved a correction",
    );
    assert.deepEqual((await rig.snapshot()).reservations, reservations);
    await assertRequalified(rig, edited);
    assert.equal(rig.model.requests.length, 0);
  } finally {
    await rig.ctx.cleanup();
  }
});

function editOnReadyRead(rig: Rig, when: () => boolean | Promise<boolean>) {
  const journal = journalOf(rig);
  const original = journal.read.bind(journal);
  let edited: string | null = null;
  journal.read = async (...args) => {
    const result = await original(...args);
    if (
      edited === null && result.ok && result.value?.phase === "ready" &&
      result.value.binding.taskDigest === rig.taskDigest && await when()
    ) {
      edited = await rig.setTaskBody(EDITED_BODY);
    }
    return result;
  };
  return () => {
    assert.ok(
      edited && edited !== rig.taskDigest,
      "ready read edited the task",
    );
    return edited;
  };
}

async function assertRequalified(rig: Rig, edited: string) {
  if (rig.starts.length === 1) await rig.elapsed();
  assert.deepEqual(rig.starts.map(({ binding }) => binding.taskDigest), [
    rig.taskDigest,
    edited,
  ]);
  const state = await rig.snapshot();
  assert.equal(chargedReviews(state).length, 2);
  assert.equal(state.work[0]?.intent, null);
  assert.equal(state.reviews[0]?.taskAcceptance?.taskDigest, edited);
  const oldReady = await rig.readyRow(rig.starts[0]!.binding);
  assert.ok(oldReady.ok && oldReady.value?.phase === "ready");
}

for (const verdict of ["already_satisfied", "missing", "p0"] as const) {
  Deno.test(`candidate task change at ready read prevents a stale ${verdict} disposition`, async () => {
    const rig = await reviewFirstRig("candidate-verdict-task-change", {
      verdict: verdict === "missing" ? "accepted" : verdict,
    });
    try {
      if (verdict === "missing") {
        // A historical journal can contain a completed result without an
        // acceptance even though the current native adapter requires one.
        const journal = journalOf(rig);
        const append = journal.append.bind(journal);
        journal.append = async (row) => {
          if (
            row.phase !== "ready" || row.binding.taskDigest !== rig.taskDigest
          ) {
            return await append(row);
          }
          const result = { ...row.result, taskAcceptance: null };
          return await append({
            ...row,
            result,
            resultDigest: await reviewResultDigest(result),
          });
        };
      }
      const edited = editOnReadyRead(rig, () => true);
      const writeRepair = rig.store.writeRepair.bind(rig.store);
      let staleDisposition = false;
      rig.store.writeRepair = async (snapshot, expectedHead) => {
        const result = await writeRepair(snapshot, expectedHead);
        if (result.ok && result.value.status === "applied") {
          const work = snapshot.work[0];
          staleDisposition ||= work !== undefined &&
            (work.nextStep === "blocked" ||
              candidateCorrectionAnchor(work) !== null) &&
            rig.starts.length === 1;
        }
        return result;
      };

      await rig.runPass();
      const digest = edited();
      assert.equal(staleDisposition, false, "old verdict changed durable work");
      assert.equal(rig.model.requests.length, 0);
      await assertRequalified(rig, digest);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const boundary of ["COMMENT", "binding", "delivery"] as const) {
  Deno.test(`candidate task change before ${boundary} prevents a stale review write`, async () => {
    const rig = await reviewFirstRig("candidate-receipt-task-change");
    try {
      const journal = journalOf(rig);
      const review = rig.github.issueCandidateReview;
      assert.ok(review);
      assert.ok(journal.readBindings);
      const readBindings = journal.readBindings.bind(journal);
      const publish = review.publish.bind(review);
      let edited: string | null = null;
      const publishCalls: string[] = [];
      if (boundary === "COMMENT") {
        journal.readBindings = async (...args) => {
          const result = await readBindings(...args);
          if (edited === null) edited = await rig.setTaskBody(EDITED_BODY);
          return result;
        };
      }
      review.publish = async (input) => {
        publishCalls.push(input.ready.binding.taskDigest);
        const result = await publish(input);
        if (boundary === "binding" && result.ok && edited === null) {
          edited = await rig.setTaskBody(EDITED_BODY);
        }
        return result;
      };
      const deliveryEdit = boundary !== "delivery" ? null : editOnReadyRead(
        rig,
        async () => {
          const bound = await rig.boundRow(rig.starts[0]!.binding);
          return bound.ok && bound.value?.phase === "bound";
        },
      );
      const write = rig.store.writeRepair.bind(rig.store);
      let staleReceiptWritten = false;
      rig.store.writeRepair = async (snapshot, expectedHead) => {
        const result = await write(snapshot, expectedHead);
        if (result.ok && result.value.status === "applied") {
          staleReceiptWritten ||= snapshot.reviews.some((receipt) =>
            receipt.taskAcceptance?.taskDigest === rig.taskDigest
          );
        }
        return result;
      };

      await rig.runPass();
      const digest = deliveryEdit?.() ?? edited;
      assert.ok(digest && digest !== rig.taskDigest);
      if (boundary === "COMMENT") {
        assert.ok(
          !publishCalls.includes(rig.taskDigest),
          "old COMMENT attempted",
        );
      }
      if (boundary === "binding") {
        const oldBound = await rig.boundRow(rig.starts[0]!.binding);
        assert.ok(
          oldBound.ok && oldBound.value === null,
          "old binding written",
        );
      }
      assert.equal(staleReceiptWritten, false, "old receipt reached delivery");
      await assertRequalified(rig, digest);
      assert.equal(rig.github.candidatePullRequests.size, 1);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

for (const intent of ["push", "pull_request"] as const) {
  Deno.test(`candidate task change at the final ${intent} ready read prevents a stale write`, async () => {
    const rig = await reviewFirstRig("candidate-publication-task-change");
    try {
      const edited = editOnReadyRead(
        rig,
        async () => (await rig.snapshot()).work[0]?.intent?.kind === intent,
      );
      const writes: Array<string | undefined> = [];
      if (intent === "push") {
        const push = rig.github.pushHead.bind(rig.github);
        rig.github.pushHead = (...args) => {
          writes.push(rig.starts.at(-1)?.binding.taskDigest);
          return push(...args);
        };
      } else {
        const create = rig.github.createPullRequest.bind(rig.github);
        rig.github.createPullRequest = (input) => {
          writes.push(rig.starts.at(-1)?.binding.taskDigest);
          return create(input);
        };
      }

      await rig.runPass();
      assert.ok(!writes.includes(rig.taskDigest), "old verdict reached GitHub");
      const digest = edited();
      await assertRequalified(rig, digest);
      assert.deepEqual(writes, [digest]);
      assert.equal(rig.github.pushes.length, 1);
      assert.equal(rig.github.candidatePullRequests.size, 1);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}

Deno.test("candidate task change during the inclusion checkpoint prevents a stale park", async () => {
  const rig = await reviewFirstRig("candidate-inclusion-task-change");
  try {
    const create = rig.github.createPullRequest.bind(rig.github);
    let creates = 0;
    rig.github.createPullRequest = async (input) => {
      creates++;
      if (creates === 1) {
        return portOk({ outcome: "ambiguous", number: null, head: null });
      }
      return await create(input);
    };
    const ref = rig.github.readRef.bind(rig.github);
    let baseReads = 0;
    let edited: string | null = null;
    rig.github.readRef = (name) => {
      if (
        name === "refs/heads/development" && creates === 1 && edited === null
      ) {
        baseReads++;
        return Promise.resolve(portOk({ ref: name, sha: rig.head }));
      }
      return ref(name);
    };
    const readRepair = rig.store.readRepair.bind(rig.store);
    rig.store.readRepair = async () => {
      const result = await readRepair();
      if (baseReads === 2 && edited === null) {
        edited = await rig.setTaskBody(EDITED_BODY);
      }
      return result;
    };

    await rig.runPass();
    assert.ok(
      edited && edited !== rig.taskDigest,
      "checkpoint read edited the task",
    );
    assert.notEqual(
      (await rig.snapshot()).work[0]?.blocker?.message,
      "reviewed candidate is already included in the base",
    );
    await assertRequalified(rig, edited);
    assert.equal(creates, 2);
  } finally {
    await rig.ctx.cleanup();
  }
});
