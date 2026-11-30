import assert from "node:assert/strict";
import { parseBlobBatch } from "../../../src/state/state-batch.ts";
import type { GitRunnerV1 } from "../../../src/state/state-git.ts";

export const PRIOR_REPAIR_RUNTIME = "93978391c8ca0f299e23411d85466b8f79eb94fc";
const PACK_SHA256 =
  "c1e1e0f2e58d8423efdb469f902db5824c9b1ebc50d7f9e9e9df2d0ce9929f6a";

/** Materialize only the pinned controller's public reader dependency graph. */
export async function loadPriorRepairRuntime(
  root: string,
  runner: GitRunnerV1,
) {
  const repo = `${root}/prior-objects.git`;
  const source = `${root}/prior-source`;
  const pack = await Deno.readFile(
    new URL("prior-state.pack", import.meta.url),
  );
  const hash = await crypto.subtle.digest("SHA-256", pack);
  assert.equal(
    Array.from(
      new Uint8Array(hash),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join(""),
    PACK_SHA256,
  );
  const manifest = await Deno.readTextFile(
    new URL("sources.txt", import.meta.url),
  );
  const files = manifest.trimEnd().split("\n").map((line) => {
    const item = /^([a-f0-9]{40}) (src\/[a-zA-Z0-9_/-]+\.(?:ts|json))$/.exec(
      line,
    );
    assert(item, "invalid pinned source object manifest");
    return { sha: item[1], path: item[2] };
  });
  assert.equal(new Set(files.map(({ path }) => path)).size, files.length);
  assert(
    (await runner.runGit(["init", "-q", "--bare", "--template=", repo], {
      cwd: root,
    })).ok,
    "prior reader object store initialization failed",
  );
  const installed = await runner.runGit(["index-pack", "--stdin"], {
    cwd: repo,
    stdin: pack,
  });
  assert(installed.ok, "prior reader Git pack failed validation");
  const read = await runner.runGit(["cat-file", "--batch"], {
    cwd: repo,
    stdin: new TextEncoder().encode(
      files.map(({ path }) => `${PRIOR_REPAIR_RUNTIME}:${path}\n`).join(""),
    ),
    rawOutput: true,
  });
  assert(read.ok && read.stdoutBytes, "pinned source is unavailable");
  const blobs = parseBlobBatch(read.stdoutBytes, files.map(({ sha }) => sha));
  assert(blobs.ok, "pinned source does not match its Git object identities");
  for (const [index, { path }] of files.entries()) {
    const full = `${source}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, blobs.value[index]);
  }
  const [state, selection] = await Promise.all([
    import(`${source}/src/state/mod.ts`) as Promise<
      typeof import("../../../src/state/mod.ts")
    >,
    import(`${source}/src/repair/selection.ts`) as Promise<
      typeof import("../../../src/repair/selection.ts")
    >,
  ]);
  return {
    GitStateStore: state.GitStateStore,
    isEligible: selection.isEligible,
  };
}
