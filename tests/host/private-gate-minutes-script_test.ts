import assert from "node:assert/strict";

async function estimate(enrollment?: string, gateAnswer = "17 complete") {
  await Deno.mkdir(".sentinel-artifacts", { recursive: true });
  const dir = await Deno.makeTempDir({
    dir: ".sentinel-artifacts",
    prefix: "gate-minutes-",
  });
  try {
    const log = `${dir}/commands`;
    await Deno.writeTextFile(
      `${dir}/gh`,
      `#!/bin/bash
if [[ -v SENTINEL_SUPERVISOR_APP_PRIVATE_KEY ]]; then exit 11; fi
printf '%s\n' "gh $*" >> "$LOG"
case "$*" in
  *"/actions/workflows/supervisor.yml/runs"*) printf '12\n';;
  *"/actions/runs/12/jobs"*) printf '2\n';;
  *"/actions/workflows/private-daily.yml/runs"*) printf '3\n';;
  *"/actions/workflows/private-sync.yml/runs"*) printf '4\n';;
esac
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${dir}/deno`,
      `#!/bin/bash
if [[ "$SENTINEL_SUPERVISOR_APP_PRIVATE_KEY" != 'synthetic-key' ]]; then exit 12; fi
printf '%s\n' "deno $*" >> "$LOG"
if [[ "$GATE_ANSWER" = fail ]]; then
  printf 'untrusted private detail\n' >&2
  exit 1
fi
printf '%s\n' "$GATE_ANSWER"
`,
      { mode: 0o755 },
    );
    const result = await new Deno.Command("/bin/bash", {
      args: ["ops/private-actions-minutes.sh", "2026-11-01"],
      clearEnv: true,
      env: {
        PATH: `${Deno.cwd()}/${dir}:/usr/bin:/bin`,
        GH_REPO: "controller/fixture",
        LOG: log,
        GATE_ANSWER: gateAnswer,
        ...(enrollment === undefined ? {} : {
          SENTINEL_PRIVATE_GATE_ENROLLMENT: enrollment,
          ...(enrollment.trim() === "" ? {} : {
            SENTINEL_SUPERVISOR_APP_PRIVATE_KEY: "synthetic-key",
          }),
        }),
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return {
      code: result.code,
      stdout: decode(result.stdout),
      stderr: decode(result.stderr),
      commands: await Deno.readTextFile(log),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("private estimate leaves the unenrolled command path and output unchanged", async () => {
  const absent = await estimate();
  const empty = await estimate("");
  const blank = await estimate(" \n");
  assert.equal(absent.code, 0);
  assert.equal(absent.stdout, "9\n");
  assert.equal(absent.stderr, "");
  assert.doesNotMatch(absent.commands, /^deno /m);
  assert.deepEqual(empty, absent);
  assert.deepEqual(blank, absent);
});

Deno.test("private estimate adds enrolled repository minutes without putting the enrollment on argv", async () => {
  const result = await estimate("fixture enrollment");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "26\n");
  assert.equal(result.stderr, "");
  assert.match(
    result.commands,
    /^deno .*ops\/private-gate-minutes-main\.ts 2026-11-01$/m,
  );
  assert.doesNotMatch(result.commands, /fixture enrollment|synthetic-key/);
});

Deno.test("private estimate preserves known usage and suppresses raw diagnostics when a gate is unreadable", async () => {
  for (
    const [answer, minutes] of [
      ["fail", "9\n"],
      ["unknown", "9\n"],
      ["12\n13", "9\n"],
      ["17 partial", "26\n"],
    ]
  ) {
    const result = await estimate("fixture enrollment", answer);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, minutes);
    assert.equal(
      result.stderr,
      "gate monthly Actions minutes estimate is partial\n",
    );
  }
});
