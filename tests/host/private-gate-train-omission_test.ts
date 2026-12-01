import assert from "node:assert/strict";
import { makeTrainWorld } from "./delivery-train-rig.ts";
import { FOREIGN_REPO } from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot, run } from "./hosted-autonomy-rig.ts";
import { inheritedDenoCache } from "./private-gate-legacy-tools.ts";

async function checkTrainLanding(guarded: boolean) {
  const temp = await Deno.makeTempDir({ prefix: "private-gate-train-proof-" });
  try {
    const world = await makeTrainWorld(temp, [
      { file: "first.txt", content: "first\n" },
      { file: "second.txt", content: "second\n" },
    ]);
    const [first, second] = world.members;
    const { rig, github } = await makeRig("private-gate-train-proof", {
      repair: repairSnapshot([second.record], [second.receipt]),
    });
    try {
      const surface = world.surface(github);
      const prior = await surface.merge(first.pr, first.head);
      const landed = await surface.merge(second.pr, second.head);
      const read = await world.journal.read(FOREIGN_REPO);
      assert.ok(prior?.sha && landed?.sha && read);
      assert.notEqual(prior.sha, second.record.target.base);
      const tree = await surface.readCommitTree!(landed.sha);
      assert.ok(tree);
      assert.notEqual(tree, await surface.readCommitTree!(second.head));
      const saved = await world.journal.write({
        repository: FOREIGN_REPO,
        expectedHead: read.head,
        ledger: {
          ...read.ledger,
          landings: [{
            operationId: "a".repeat(24),
            recordId: second.id,
            pullRequest: second.pr,
            head: second.head,
            base: world.base,
            landedOn: prior.sha,
            revision: landed.sha,
            tree,
          }],
        },
      });
      assert.equal(saved?.status, "applied");
      const result = await run(rig, {
        ...surface,
        privateGate: {
          evaluate: () => assert.fail("must not dispatch for a merged pull"),
        },
      }, { deliveryTrain: world.trainDeps });
      const current = await rig.state.readRepair();
      assert.ok(current.ok && current.value.status === "found");
      const [record] = current.value.snapshot.work;
      assert.equal(
        record.nextStep === "done",
        guarded,
        result.actions.join("\n"),
      );
    } finally {
      await Deno.remove(rig.tmp, { recursive: true });
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

if (import.meta.main) await checkTrainLanding(false);

Deno.test("enrolled train landing stays open when its protected verifier call is omitted", async () => {
  const train = new URL(
    "../../ops/hosted-autonomy-train-landing.ts",
    import.meta.url,
  );
  const source = await Deno.readTextFile(train);
  const withoutVerification = source.replace(
    "return verifyTrainLanding(input);",
    "return Promise.resolve({ revision: input.pull.mergeCommitSha });",
  );
  const rewritten = withoutVerification.replaceAll(
    /"(\.\.?\/[^"\n]+\.ts)"/g,
    (_, specifier) => JSON.stringify(new URL(specifier, train).href),
  );
  const temp = await Deno.makeTempDir({ prefix: "omitted-train-proof-" });
  try {
    const mutant = new URL(`file://${temp}/hosted-autonomy-train-landing.ts`);
    const imports = `${temp}/imports.json`;
    await Deno.writeTextFile(mutant, rewritten);
    await Deno.writeTextFile(
      imports,
      JSON.stringify({ imports: { [train.href]: mutant.href } }),
    );
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        "--cached-only",
        "--no-check",
        "--no-prompt",
        `--import-map=${imports}`,
        `--allow-read=.,/usr,/bin,${Deno.execPath()},${temp}`,
        "--allow-run",
        "--allow-write",
        "--allow-env=PATH,NODE_V8_COVERAGE",
        import.meta.filename!,
      ],
      clearEnv: true,
      env: {
        DENO_DIR: await inheritedDenoCache(),
        PATH: Deno.env.get("PATH") ?? "",
        TMPDIR: temp,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
    assert.notEqual(withoutVerification, source, "removed the protected call");
    await checkTrainLanding(true);
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});
