import assert from "node:assert/strict";
import { CHECK_POLL_MS } from "../../src/repair/loop-bounds.ts";
import { privateGateMergeIntentKey } from "../../src/repair/keys.ts";
import { SHA1, SHA3 } from "../state/helpers.ts";
import { check, ciFirstRig, taskRecord } from "./ci-first-rig.ts";

const PRIOR = "979397bff97fd1ec6936da341c0805fe5a8f2935";
const ROOT = decodeURIComponent(new URL("../../", import.meta.url).pathname);
const environment = {
  PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const git = (args: string[]) =>
  new Deno.Command("git", {
    args: ["-C", ROOT, ...args],
    clearEnv: true,
    env: environment,
    stdout: "piped",
    stderr: "piped",
  }).output();
const available = (await git(["cat-file", "-e", `${PRIOR}^{commit}`])).success;

Deno.test({
  name:
    "private gate rollback runs the exact prior handler and resumes with original native CI",
  ignore: !available,
  async fn() {
    const dir = await Deno.makeTempDir({
      dir: ROOT,
      prefix: "private-gate-prior-",
    });
    const options: Parameters<typeof ciFirstRig>[1] = {
      nextStep: "delivery",
      reviewed: true,
      reviewRounds: 1,
      checks: { [SHA1]: [], [SHA3]: [] },
    };
    const { rig: current } = await ciFirstRig(
      "private-gate-rollback-writer",
      options,
    );
    try {
      Object.assign(current.github, {
        privateGate: {
          evaluate: () =>
            Promise.resolve({ kind: "waiting", reason: "gate requested" }),
        },
      });
      assert.equal((await current.entry()).status, "idle");
      const unsettled = await current.snapshot();
      assert.equal(taskRecord(unsettled).wait?.reason, "ci_pending");
      assert.equal(current.github.calls.includes("merge"), false);

      const archive = await git([
        "archive",
        "--format=tar",
        PRIOR,
        "src",
        "tests",
        "ops",
      ]);
      assert.equal(
        archive.success,
        true,
        new TextDecoder().decode(archive.stderr),
      );
      await Deno.writeFile(dir + "/prior.tar", archive.stdout);
      const tar = await new Deno.Command("tar", {
        args: ["-xf", dir + "/prior.tar", "-C", dir],
        clearEnv: true,
        env: { PATH: environment.PATH },
      }).output();
      assert.equal(tar.success, true);
      const priorModule = await import(
        new URL(`file://${dir}/tests/repair/ci-first-rig.ts`).href
      ) as { ciFirstRig: typeof ciFirstRig };
      const priorIntents = await import(
        new URL(`file://${dir}/src/contracts/work-record-intent.ts`).href
      ) as typeof import("../../src/contracts/work-record-intent.ts");
      const receipt = unsettled.reviews[0];
      const intent = {
        kind: "merge",
        key: privateGateMergeIntentKey(7, SHA3, {
          requestKey: "a".repeat(64),
          runId: 81,
          attempt: 1,
        }),
        startedAt: unsettled.updatedAt,
        branch: taskRecord(unsettled).target.branch,
        expectedHead: SHA3,
        observedBase: SHA1,
        pr: 7,
        requestId: receipt.requestId,
        resultId: receipt.resultId,
      };
      assert.deepEqual(priorIntents.parseIntent(intent, "$intent"), intent);
      const { rig: prior, setChecks } = await priorModule.ciFirstRig(
        "private-gate-rollback-reader",
        options,
      );
      try {
        const state = await prior.store.readRepair();
        assert.ok(state.ok && state.value.status === "found");
        const head = state.value.head;
        const write = await prior.store.writeRepair(
          {
            ...unsettled,
            stateHead: head,
            sequence: state.value.snapshot.sequence + 1,
          },
          head,
        );
        assert.ok(
          write.ok && write.value.status === "applied",
          JSON.stringify(write),
        );
        prior.clock.advance(CHECK_POLL_MS);
        const waiting = await prior.entry();
        assert.equal(waiting.status, "idle", JSON.stringify(waiting));
        assert.equal(prior.github.calls.includes("merge"), false);
        assert.equal(
          taskRecord(await prior.snapshot()).wait?.reason,
          "ci_pending",
        );
        setChecks(SHA1, [check("validate", SHA1, "success")]);
        setChecks(SHA3, [check("validate", SHA3, "success")]);
        prior.clock.advance(CHECK_POLL_MS);
        const recovered = await prior.entry();
        assert.equal(recovered.status, "idle", JSON.stringify(recovered));
        assert.equal(
          prior.github.candidatePullRequests.get(7)?.state,
          "merged",
        );
        assert.deepEqual(
          (await prior.snapshot()).reservations,
          unsettled.reservations,
        );
        assert.equal((await prior.snapshot()).releaseRequests.length, 1);
      } finally {
        await prior.ctx.cleanup();
      }
    } finally {
      await current.ctx.cleanup();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
