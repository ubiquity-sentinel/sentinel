/** Deterministic refresh bytes, including exact recovery of an old preparation. */
import type { GitSha } from "../contracts/brands.ts";
import type { GitRunResultV1 } from "./git-executor.ts";

export async function writeBaseRefreshCommit(
  tree: string,
  head: GitSha,
  base: GitSha,
  preparedHead: GitSha | undefined,
  run: (args: string[], stdin: string) => Promise<GitRunResultV1>,
): Promise<GitRunResultV1> {
  const identity = "Sentinel Base Refresh <sentinel-base-refresh@localhost>";
  const commitText = (message: string) =>
    [
      `tree ${tree}`,
      `parent ${head}`,
      `parent ${base}`,
      `author ${identity} 0 +0000`,
      `committer ${identity} 0 +0000`,
      "",
      message,
      "",
    ].join("\n");
  let text = commitText("fix: refresh repair branch base");
  if (preparedHead !== undefined) {
    // Restore only the EXACT previously prepared identity. Never select this
    // historical subject when authoring a new refresh (or a different head).
    const legacyText = commitText("Sentinel deterministic base refresh");
    const legacy = await run(
      ["hash-object", "-t", "commit", "--stdin"],
      legacyText,
    );
    if (!legacy.ok) return legacy;
    if (legacy.stdout.trim() === preparedHead) text = legacyText;
  }
  return await run(["hash-object", "-t", "commit", "-w", "--stdin"], text);
}
