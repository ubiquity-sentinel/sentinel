import assert from "node:assert/strict";
import { emitHostedParkSummary } from "../../ops/hosted-autonomy-summary.ts";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateBindingV1,
  privateGateKey,
  type PrivateGateReceiptV1,
  privateGateRef,
  privateGateRunUrl,
} from "../../src/contracts/private-gate.ts";
import { createPrivateGateCommentPublisher } from "../../src/host/private-gate-controller-comment.ts";
import {
  aggregateRunSummary,
  runSummaryMarkdown,
  runtimeSummaryWithPlanRefusal,
} from "../../src/host/run-summary.ts";
import { PRIVATE_GATE_COMMENT_FAILURE_KIND } from "../../src/repair/private-gate-comment-line.ts";
import { scanStepLines } from "../../src/repair/step-line.ts";

const sha = (n: string) => n.repeat(40) as GitSha;
const target = { id: 10, fullName: "example/target" };
const gate = { id: 11, fullName: "example/gate" };
const head = sha("1");
const pull = 7;
const workflowId = 39;
const workflow = ".github/workflows/ci.yml";
const run = { id: 51, runNumber: 2, attempt: 1 };

async function receipt(): Promise<PrivateGateReceiptV1> {
  const binding: PrivateGateBindingV1 = {
    target,
    gate,
    workflowId,
    workflowPath: workflow,
    workflowBlob: sha("2"),
    event: "workflow_dispatch",
    expectedJobs: ["validate"],
    tree: sha("3"),
    base: sha("4"),
    baseRef: "development",
    head,
    headRef: "fixture",
    pullNumber: pull,
    issueNumber: 8,
    taskDigest: "ab".repeat(32),
    workId: "issue-fixture",
  };
  const key = await privateGateKey(binding);
  const request = {
    version: 1 as const,
    binding,
    key,
    ref: privateGateRef(key),
    commit: sha("5"),
  };
  return {
    version: 1,
    request,
    run,
    outcome: "passed",
    jobs: [{ id: 52, name: "validate", runnerId: 3, conclusion: "success" }],
    url: privateGateRunUrl(request, run),
  };
}

Deno.test("private gate comment failure reports once and the landed attempt runs once", async () => {
  const saved = await receipt();
  let written = false;
  const reported: number[] = [];
  let writes = 0;
  const publish = createPrivateGateCommentPublisher(
    () => {
      if (++writes === 1) {
        return Promise.resolve(
          portError("unavailable", "fixture internal error"),
        );
      }
      written = true;
      return Promise.resolve(portOk(undefined));
    },
    (number) => reported.push(number),
  );
  await publish(saved, "open");
  await publish(saved, "open");
  assert.deepEqual(reported, [pull]);
  assert.equal(writes, 1);
  assert.equal(written, false);
  await publish(saved, "landed");
  await publish(saved, "landed");
  assert.deepEqual(reported, [pull]);
  assert.equal(writes, 2);
  assert.equal(written, true);

  const warning =
    "Private gate verdict comment unavailable for pull request #" +
    pull + ".";
  const advisory = JSON.stringify({
    kind: PRIVATE_GATE_COMMENT_FAILURE_KIND,
    pullNumber: reported[0],
  });
  const rejected = JSON.stringify({
    kind: PRIVATE_GATE_COMMENT_FAILURE_KIND,
    pullNumber: pull + 1,
    detail: "fixture internal error",
  });
  const forwarded = scanStepLines(advisory + "\n" + rejected);
  assert.deepEqual(forwarded, [JSON.parse(advisory)]);
  const child = runtimeSummaryWithPlanRefusal([
    "2026-01-01T00:00:00Z " + JSON.stringify(forwarded[0]),
    "2026-01-01T00:00:00Z " + rejected,
    JSON.stringify({ kind: "hosted_runtime_summary", outcome: "healthy" }),
  ].join("\n"));
  assert(child);
  const rendered = runSummaryMarkdown(aggregateRunSummary(
    { runId: 1, runAttempt: 1 },
    [{ name: "repair", conclusion: "success", summary: child }],
  ));
  assert.deepEqual(
    rendered.split("\n").filter((line) =>
      line.includes("Private gate verdict comment")
    ),
    ["- " + warning],
  );
  assert(!rendered.includes("fixture internal error"));

  const path = await Deno.makeTempFile({ dir: ".", prefix: ".gate-summary-" });
  try {
    const state = {
      readRepair: () =>
        Promise.resolve(portError("unavailable", "fixture state")),
    };
    await emitHostedParkSummary(state, path);
    const ordinary = await Deno.readTextFile(path);
    await Deno.writeTextFile(path, "");
    await emitHostedParkSummary(state, path, [], reported);
    assert.equal(
      await Deno.readTextFile(path),
      ordinary + "\n- " + warning + "\n",
    );
  } finally {
    await Deno.remove(path);
  }
});
