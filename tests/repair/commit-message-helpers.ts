import assert from "node:assert/strict";

/** Historical subject used only to exercise readers of pre-#443 candidates. */
export const LEGACY_CANDIDATE_SUBJECT = "sentinel: autonomous repair candidate";

export function assertConventionalCommit(message: string): void {
  const lines = message.trimEnd().split("\n");
  assert.match(
    lines[0],
    /^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\([a-z0-9-]+\))?: .+/,
  );
  assert.ok(lines.every((line) => line.length <= 100), message);
}
