/** Synthesizes only the child boundary after the real launcher checks custody. */
if (
  Deno.env.has("SENTINEL_PRIVATE_GATE_ENROLLMENT") ||
  Deno.env.has("SENTINEL_PRIVATE_GATE_TOKEN_FILE")
) Deno.exit(1);

const launcherSha = Deno.env.get("GITHUB_SHA");
console.log(JSON.stringify({
  kind: "sentinel_matrix_plan",
  waveId: "101:1:repair",
  run: { runId: 101, runAttempt: 1, launcherSha },
  runtimeSha: launcherSha,
  generation: 1,
  planDigest: "a".repeat(64),
  prepared: 0,
}));
