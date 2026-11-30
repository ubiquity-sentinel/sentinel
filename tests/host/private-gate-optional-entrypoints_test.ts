import assert from "node:assert/strict";
import {
  HOSTED_CONTROLLER_PROFILES,
} from "../../src/contracts/hosted-controller-deployment.ts";
import {
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
} from "../../src/contracts/private-gate-enrollment.ts";
import {
  PRIVATE_GATE_TOKEN_FILE_PREFIX,
} from "../../src/host/private-gate-token.ts";
import legacy from "./private-gate-legacy-env-fixture.json" with {
  type: "json",
};
import { inheritedDenoCache } from "./private-gate-legacy-tools.ts";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

Deno.test("unenrolled gate entrypoints exit before reading App credentials or handoff inputs", async () => {
  const cache = await inheritedDenoCache();
  for (const { repository } of HOSTED_CONTROLLER_PROFILES) {
    for (const enrollment of [undefined, ""]) {
      const env = {
        DENO_DIR: cache,
        GITHUB_REPOSITORY: repository,
        ...(enrollment === undefined
          ? {}
          : { [PRIVATE_GATE_ENROLLMENT_VARIABLE]: enrollment }),
      };
      const grant = enrollment === undefined
        ? legacy.privateDaily
        : legacy.privateDaily + "," + PRIVATE_GATE_ENROLLMENT_VARIABLE;
      for (
        const [entrypoint, arg, stdout] of [
          ["ops/private-gate-token.ts", "verify", ""],
          ["ops/private-gate-minutes-main.ts", "2026-11-01", "0 complete\n"],
        ]
      ) {
        const result = await new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            "--frozen",
            "--cached-only",
            "--no-prompt",
            grant,
            entrypoint,
            arg,
          ],
          clearEnv: true,
          env,
          stdout: "piped",
          stderr: "piped",
        }).output();
        assert.equal(result.code, 0, decode(result.stderr));
        assert.equal(decode(result.stdout), stdout);
        assert.equal(decode(result.stderr), "");
      }
    }
  }
});

Deno.test("denied, absent, and empty gate credential files stay unavailable", async () => {
  const cache = await inheritedDenoCache();
  const dir = await Deno.makeTempDir({ prefix: "private-gate-file-off-" });
  const file = (name: string) =>
    dir + "/" + PRIVATE_GATE_TOKEN_FILE_PREFIX + name;
  const denied = file("denied");
  const empty = file("empty");
  const missing = file("missing");
  try {
    await Deno.writeTextFile(denied, '{"4":"fixture-token"}', { mode: 0o600 });
    await Deno.writeTextFile(empty, "", { mode: 0o600 });
    const module =
      new URL("../../src/host/private-gate-token.ts", import.meta.url).href;
    const probe = "data:application/typescript," + encodeURIComponent(
      "import { consumePrivateGateTokenFileV1 } from " +
        JSON.stringify(module) + ";\n" +
        "if (consumePrivateGateTokenFileV1(Deno.args[0]) !== null) Deno.exit(1);\n",
    );
    for (const path of [denied, empty, missing, ""]) {
      const result = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--frozen",
          "--cached-only",
          "--no-prompt",
          "--allow-read=" + dir,
          "--deny-read=" + denied,
          "--allow-write=" + dir,
          probe,
          path,
        ],
        clearEnv: true,
        env: { DENO_DIR: cache },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert.equal(result.code, 0, decode(result.stderr));
      assert.equal(decode(result.stderr), "");
    }
    for (const path of [denied, empty]) {
      const result = await new Deno.Command("/usr/bin/test", {
        args: ["-f", path],
        clearEnv: true,
      }).output();
      assert.equal(result.code, 0);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
