import assert from "node:assert/strict";

/** Reuse the test parent's dependency cache even in a cold CI checkout. */
export async function inheritedDenoCache(): Promise<string> {
  const info = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert.equal(info.code, 0, new TextDecoder().decode(info.stderr));
  const { denoDir } = JSON.parse(new TextDecoder().decode(info.stdout));
  assert.equal(typeof denoDir, "string");
  return denoDir;
}
