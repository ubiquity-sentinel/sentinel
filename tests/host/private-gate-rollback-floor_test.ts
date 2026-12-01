import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { privateGateMergeIntent } from "../../ops/hosted-autonomy-private-gate.ts";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import {
  matrixDigestV1,
  parseMatrixPlanV1,
  tryParseMatrixCellGrantV1,
} from "../../src/contracts/matrix.ts";
import {
  type PrivateGateCommentStateV1,
  type PrivateGateExecutionBindingV1,
  privateGateRunUrl,
  type PrivateGateStateV1,
} from "../../src/contracts/private-gate.ts";
import { parseWorkRecordV1 } from "../../src/contracts/work-record.ts";
import { readPlan } from "../../src/host/matrix-actions-shared.ts";
import {
  privateGateMergeIntentReference,
  privateGateReceiptReference,
} from "../../src/repair/keys.ts";
import { recordPrivateGateLanding } from "../../src/state/private-gate-landing.ts";
import {
  GitPrivateGateStore,
  PRIVATE_GATE_STATE_REF,
} from "../../src/state/private-gate-store.ts";
import {
  base,
  head,
  initial,
  journalFixture,
  matrixFixture,
  mergeSha,
  now,
  repository,
  run,
  sent,
} from "../fixtures/private-gate-rollback-floor.ts";
import { completedReceipt } from "../repair/loop-review-fixtures.ts";
import {
  appliedHead,
  makeCtx,
  repairSnapshot,
  ROOT,
  storeAt,
} from "../state/git-state-fixtures.ts";
import { gitRun, testGitEnv, workRecord } from "../state/helpers.ts";

const DEVELOPMENT = "2c6c255968f36ffad324d7ea80813eb1724dacec";
const PRE_ORIGIN = "28c2d0f4b08618c1e6a028457a7daf1d71559423";
const APPLIED = { ok: true, value: "applied" };
const gitEnv: Record<string, string> = {
  ...testGitEnv(ROOT),
  GIT_ALLOW_PROTOCOL: "file",
  GIT_NO_LAZY_FETCH: "1",
};
const available = async (revision: string) =>
  (await gitRun(ROOT, ["cat-file", "-e", `${revision}^{commit}`], gitEnv)).ok;

async function withPinnedSource(
  revision: string,
  read: (url: (path: string) => string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({
    dir: ROOT,
    prefix: "private-gate-rollback-floor-",
  });
  try {
    const archive = `${dir}/source.tar`;
    const saved = await gitRun(
      ROOT,
      ["archive", "-o", archive, revision, "src"],
      gitEnv,
    );
    assert.equal(saved.ok, true, saved.stderr);
    const extracted = await new Deno.Command("tar", {
      args: ["-xf", archive, "-C", dir],
      clearEnv: true,
      env: { PATH: gitEnv.PATH },
      stdout: "null",
      stderr: "piped",
    }).output();
    assert.equal(
      extracted.success,
      true,
      new TextDecoder().decode(extracted.stderr),
    );
    await read((path) => pathToFileURL(`${dir}/${path}`).href);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function mergeFixture() {
  const { passed } = await journalFixture();
  const { pullNumber, headRef, workId } = passed.request.binding;
  const review = completedReceipt(pullNumber, head, base, { repository });
  const record = workRecord(workId, {
    repository,
    target: { base, branch: headRef, checkpoint: null, head, pr: pullNumber },
    nextStep: "delivery",
    createdAt: now,
    updatedAt: now,
  });
  const reference = privateGateReceiptReference(passed);
  return {
    review,
    reference,
    record: privateGateMergeIntent(record, review, reference, now + 1),
  };
}

type JournalRow = PrivateGateStateV1<PrivateGateExecutionBindingV1>;

async function writeRow(store: GitPrivateGateStore, row: JournalRow) {
  const saved = await store.read(row.request.key);
  assert.ok(saved.ok, JSON.stringify(saved));
  assert.deepEqual(await store.write(saved.value.revision, row), APPLIED);
}

async function writeJournal(
  store: GitPrivateGateStore,
  beforeReplacement?: (
    settled: PrivateGateCommentStateV1,
    replacement: PrivateGateCommentStateV1,
    address: PrivateGateStateV1["request"]["binding"],
  ) => Promise<void>,
) {
  const fixture = await journalFixture();
  const { first, retry, attribution, partial, adopted, adoptedPassed, landed } =
    fixture;
  const passed = <Binding extends PrivateGateExecutionBindingV1>(
    request: PrivateGateStateV1<Binding>["request"],
  ) => ({
    ...fixture.passed,
    request,
    url: privateGateRunUrl(request, run),
  });
  const unproven = {
    ...sent(initial(first)),
    canonical: run,
    unproven: { at: now + 2, reason: "run_cancelled" },
  } as const;
  const nextGeneration = {
    ...sent(initial(retry)),
    canonical: run,
    receipt: passed(retry),
  };
  const baseRequest = {
    ...initial(attribution),
    attributionWorkId: first.binding.workId,
  };
  const attributionRow = {
    ...sent(baseRequest),
    canonical: run,
    receipt: passed(attribution),
  };
  const adoptedRow = {
    ...initial(adopted),
    canonical: run,
    adopted: true,
    unproven: { at: now + 2, reason: "never_started" },
  } as const;
  const adoptedReceipt = {
    ...initial(adoptedPassed),
    canonical: run,
    adopted: true,
    receipt: passed(adoptedPassed),
  } as const;
  const partialFailure = {
    ...sent(initial(partial)),
    canonical: run,
    receipt: fixture.failed,
  };
  const ready = {
    ...sent(initial(landed)),
    canonical: run,
    receipt: fixture.passed,
  };
  for (const terminal of [unproven, partialFailure, ready, nextGeneration]) {
    await writeRow(store, initial(terminal.request));
    await writeRow(store, sent(initial(terminal.request)));
    await writeRow(store, terminal);
  }
  for (
    const row of [
      baseRequest,
      sent(baseRequest),
      attributionRow,
      adoptedRow,
      adoptedReceipt,
    ]
  ) {
    await writeRow(store, row);
  }

  const address = landed.binding;
  const claim = {
    version: 1,
    key: landed.key,
    run,
    passId: "comment-1",
    at: now + 3,
    settled: false,
    commentId: null,
  } as const;
  assert.deepEqual(await store.writeComment(address, null, claim), APPLIED);
  const firstClaim = await store.readComment(address);
  assert.ok(firstClaim.ok);
  const settled = { ...claim, settled: true, commentId: 41 };
  assert.deepEqual(
    await store.writeComment(address, firstClaim.value.revision, settled),
    APPLIED,
  );
  await writeRow(store, { ...ready, commentId: settled.commentId });
  const replacement = {
    ...claim,
    passId: "comment-2",
    at: now + 4,
    replaces: settled.commentId,
  };
  await beforeReplacement?.(settled, replacement, address);
  const saved = await store.readComment(address);
  assert.ok(saved.ok);
  assert.deepEqual(
    await store.writeComment(address, saved.value.revision, replacement),
    APPLIED,
  );
  const pendingComment = await store.readComment(address);
  assert.ok(pendingComment.ok);
  assert.deepEqual(pendingComment.value.value, replacement);
  const comment = { ...replacement, settled: true, commentId: 42 };
  assert.deepEqual(
    await store.writeComment(address, pendingComment.value.revision, comment),
    APPLIED,
  );
  const commented = { ...ready, commentId: comment.commentId };
  await writeRow(store, commented);
  const landing = {
    reference: privateGateReceiptReference(fixture.passed),
    workId: address.workId,
    pullNumber: address.pullNumber,
    base: address.base,
    head: address.head,
    mergeSha,
    tree: address.tree,
  };
  assert.deepEqual(
    await recordPrivateGateLanding(store, fixture.enrollment, landing, {
      baseRef: address.baseRef,
      parents: [address.base, address.head],
    }),
    { ok: true, value: undefined },
  );
  return {
    rejectedAtDevelopment: [
      nextGeneration,
      attributionRow,
      adoptedRow,
      adoptedReceipt,
      partialFailure,
    ],
    acceptedAtDevelopment: [unproven, { ...commented, landing }],
    attributionRow,
    address,
    comment,
  };
}

Deno.test("private gate rollback floor: current readers preserve the mixed matrix plan and E4 intent", async () => {
  const ctx = await makeCtx("private-gate-rollback-floor-plan");
  try {
    const plan = await matrixFixture(true);
    const wire = JSON.parse(JSON.stringify(plan));
    await Deno.writeTextFile(`${ctx.tmp}/plan.json`, JSON.stringify(wire));
    assert.equal(
      plan.cells[1].request.reviewFindings?.[0].origin,
      "private_gate",
    );
    assert.deepEqual(parseMatrixPlanV1(wire), plan);
    assert.deepEqual(await readPlan(ctx.tmp, await matrixDigestV1(plan)), plan);
    const grant = { waveId: wire.waveId, run: wire.run, cell: wire.cells[1] };
    assert.deepEqual(tryParseMatrixCellGrantV1(grant), {
      ok: true,
      value: grant,
    });

    const { record, reference, review } = await mergeFixture();
    const repair = storeAt(ctx, "writer", "repair");
    const snapshot = repairSnapshot({ work: [record], reviews: [review] });
    const stateHead = appliedHead(await repair.writeRepair(snapshot, null));
    const read = await storeAt(ctx, "reader", "repair").readRepair();
    assert.ok(read.ok && read.value.status === "found");
    assert.equal(read.value.head, stateHead);
    assert.deepEqual(read.value.snapshot.work, [record]);
    const intent = parseWorkRecordV1(read.value.snapshot.work[0]).intent;
    assert.ok(intent?.kind === "merge" && intent.pr !== null);
    assert.deepEqual(
      privateGateMergeIntentReference(intent.key, intent.pr, head),
      reference,
    );
  } finally {
    await ctx.cleanup();
  }
});

Deno.test("private gate rollback floor: current Git journal reads every enrolled row and index", async () => {
  const ctx = await makeCtx("private-gate-rollback-floor-journal");
  try {
    const options = { scratchDir: ctx.tmp, remoteUrl: ctx.remoteUrl };
    const shapes = await writeJournal(new GitPrivateGateStore(options));
    const reader = new GitPrivateGateStore(options);
    for (
      const row of [
        ...shapes.rejectedAtDevelopment,
        ...shapes.acceptedAtDevelopment,
      ]
    ) {
      const read = await reader.read(row.request.key);
      assert.ok(read.ok && read.value.revision !== null, JSON.stringify(read));
      assert.deepEqual(read.value.value, row);
    }
    const { attributionRow, address, comment } = shapes;
    assert.deepEqual(
      await reader.listAttributionForRepair(address.target.id, address.workId),
      { ok: true, value: [attributionRow] },
    );
    const { tree, workflowBlob } = attributionRow.request.binding;
    assert.deepEqual(
      await reader.listForTree(address.target.id, workflowBlob, tree),
      {
        ok: true,
        value: [attributionRow],
      },
    );
    const claim = await reader.readComment(address);
    assert.ok(claim.ok);
    assert.deepEqual(claim.value.value, comment);

    const repairHash = await canonicalStringifySha256(address.workId);
    const repairIndex = await gitRun(ctx.bare, [
      "ls-tree",
      "-r",
      "--name-only",
      PRIVATE_GATE_STATE_REF,
    ], ctx.env);
    assert.equal(repairIndex.ok, true, repairIndex.stderr);
    assert.match(
      repairIndex.stdout,
      new RegExp(
        `v1/repairs/${address.target.id}/${repairHash}/[a-f0-9]{64}\\.json`,
      ),
    );
  } finally {
    await ctx.cleanup();
  }
});

Deno.test({
  name:
    "private gate rollback floor: development 2c6c255968 reads origin and the E4 merge intent",
  ignore: !await available(DEVELOPMENT),
  async fn() {
    await withPinnedSource(DEVELOPMENT, async (url) => {
      const matrix = await import(
        url("src/contracts/matrix.ts")
      ) as typeof import("../../src/contracts/matrix.ts");
      const work = await import(
        url("src/contracts/work-record.ts")
      ) as typeof import("../../src/contracts/work-record.ts");
      const plan = await matrixFixture(true);
      assert.deepEqual(matrix.parseMatrixPlanV1(plan), plan);
      const { record, reference } = await mergeFixture();
      const priorRecord = work.parseWorkRecordV1(
        JSON.parse(JSON.stringify(record)),
      );
      assert.deepEqual(priorRecord, record);
      assert.ok(
        priorRecord.intent?.key.endsWith(
          `:gate:${reference.requestKey}:${reference.runId}:${reference.attempt}`,
        ),
      );
    });
  },
});

Deno.test({
  name:
    "private gate rollback floor: pre-origin 28c2d0f4b0 rejects the whole mixed matrix plan",
  ignore: !await available(PRE_ORIGIN),
  async fn() {
    await withPinnedSource(PRE_ORIGIN, async (url) => {
      const matrix = await import(
        url("src/contracts/matrix.ts")
      ) as typeof import("../../src/contracts/matrix.ts");
      const plan = await matrixFixture(true);
      const ordinaryPlan = await matrixFixture(false);
      assert.deepEqual(matrix.parseMatrixPlanV1(ordinaryPlan), ordinaryPlan);
      assert.deepEqual(
        matrix.parseMatrixCellPlanV1(plan.cells[0], "$.cells[0]"),
        plan.cells[0],
      );
      const result = matrix.tryParseMatrixPlanV1(plan);
      assert.equal(result.ok, false);
      if (result.ok) throw new Error("pre-origin plan unexpectedly readable");
      assert.match(
        JSON.stringify(result),
        /cells\[1\]\.request\.reviewFindings\[0\]\.origin/,
      );
    });
  },
});

Deno.test({
  name:
    "private gate rollback floor: development 2c6c255968 distinguishes rejected journal rows and opaque fields",
  ignore: !await available(DEVELOPMENT),
  async fn() {
    await withPinnedSource(DEVELOPMENT, async (url) => {
      const priorModule = await import(
        url("src/state/private-gate-store.ts")
      ) as Pick<
        typeof import("../../src/state/private-gate-store.ts"),
        "GitPrivateGateStore"
      >;
      const ctx = await makeCtx("private-gate-rollback-floor-prior");
      try {
        const options = { scratchDir: ctx.tmp, remoteUrl: ctx.remoteUrl };
        const prior = new priorModule.GitPrivateGateStore(options);
        const shapes = await writeJournal(
          new GitPrivateGateStore(options),
          async (settled, replacement, address) => {
            const claim = await prior.readComment(address);
            assert.ok(claim.ok && claim.value.revision !== null);
            assert.deepEqual(claim.value.value, settled);
            assert.deepEqual(
              await prior.writeComment(
                address,
                claim.value.revision,
                replacement,
              ),
              {
                ok: false,
                error: {
                  kind: "invalid",
                  detail: "invalid gate comment transition",
                },
              },
            );
            const request = await prior.read(settled.key);
            assert.ok(
              request.ok && request.value.revision !== null &&
                request.value.value?.commentId === settled.commentId,
            );
            assert.deepEqual(
              await prior.write(request.value.revision, {
                ...request.value.value,
                commentId: 42,
              }),
              {
                ok: false,
                error: {
                  kind: "invalid",
                  detail: "invalid gate state transition",
                },
              },
            );
          },
        );
        for (const row of shapes.rejectedAtDevelopment) {
          assert.deepEqual(await prior.read(row.request.key), {
            ok: false,
            error: {
              kind: "invalid",
              detail: "gate request state failed validation",
            },
          }, JSON.stringify(row));
        }
        for (const row of shapes.acceptedAtDevelopment) {
          const read = await prior.read(row.request.key);
          assert.ok(read.ok && read.value.revision !== null);
          assert.deepEqual(read.value.value, row);
        }
        const claim = await prior.readComment(shapes.address);
        assert.ok(claim.ok);
        assert.deepEqual(claim.value.value, shapes.comment);

        // Old exact-key reads can ignore newly indexed base requests while an
        // old repair-index traversal fails on historical candidate entries.
        const legacyAccounting = await prior.listForRepair(
          shapes.address.target.id,
          shapes.address.workId,
        );
        assert.equal(legacyAccounting.ok, false);
        assert.equal(typeof prior.listAttributionForRepair, "undefined");
        assert.equal(typeof prior.listForTree, "undefined");
      } finally {
        await ctx.cleanup();
      }
    });
  },
});
