/** Construct the launcher's actual release-state input in a disposable Git remote. */
import assert from "node:assert/strict";
import { asGitSha } from "../../src/contracts/brands.ts";
import { HOSTED_CONTROLLER_RUNTIME_ID } from "../../src/contracts/hosted-controller-deployment.ts";
import { createReleaseStateStore, DenoGitRunner } from "../../src/state/mod.ts";

const [work, rawRevision] = Deno.args;
const revision = asGitSha(rawRevision);
const state = createReleaseStateStore({
  remoteUrl: work + "/state-remote",
  scratchDir: work + "/seed",
  runner: new DenoGitRunner(work),
});
const read = await state.readRelease();
assert.ok(read.ok && read.value.status === "found");
const now = Date.now();
const execution = {
  id: "101:1:repair",
  runId: 101,
  runAttempt: 1,
  launcherSha: revision,
  purpose: "ordinary" as const,
  revision,
  generation: 1,
  releaseId: null,
  createdAt: now,
};
const result = await state.writeRelease({
  ...read.value.snapshot,
  stateHead: read.value.head,
  sequence: read.value.snapshot.sequence + 1,
  updatedAt: now,
  hostedRuntimes: [{
    version: "v1",
    kind: "hosted_runtime",
    id: HOSTED_CONTROLLER_RUNTIME_ID,
    activeRevision: revision,
    generation: execution.generation,
    lastHealthyProof: null,
    lastExecutionProof: null,
    nextOrdinaryAt: now,
    execution,
    createdAt: now,
    updatedAt: now,
  }],
}, read.value.head);
assert.ok(
  result.ok && result.value.status === "applied",
  JSON.stringify(result),
);
