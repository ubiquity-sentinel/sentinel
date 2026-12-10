import assert from "node:assert/strict";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import legacy from "./private-gate-legacy-env-fixture.json" with {
  type: "json",
};
import { inheritedDenoCache } from "./private-gate-legacy-tools.ts";

const target = "fixture-org/example";
const enrollment = "SENTINEL_PRIVATE_GATE_ENROLLMENT";
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const path = Deno.env.get("PATH") ?? "/usr/bin:/bin";

async function command(
  executable: string,
  args: string[],
  cwd: string,
): Promise<string> {
  const result = await new Deno.Command(executable, {
    args,
    cwd,
    clearEnv: true,
    env: {
      PATH: path,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert.equal(result.code, 0, decode(result.stderr));
  return decode(result.stdout);
}

async function fixtureKey(): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const exported = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", privateKey),
  );
  return "-----BEGIN PRIVATE KEY-----\n" +
    btoa(String.fromCharCode(...exported)) + "\n-----END PRIVATE KEY-----\n";
}

function plannerGrant(workflow: string): string {
  const grant = workflow.match(/--allow-env=[A-Z0-9_,]+/);
  assert.ok(grant?.[0]);
  return grant[0];
}

for (const { repository, role } of HOSTED_CONTROLLER_PROFILES) {
  Deno.test(
    role + " unenrolled agent planner preserves legacy workflow admission",
    async (t) => {
      const work = await Deno.makeTempDir({
        prefix: "private-gate-legacy-agent-",
      });
      try {
        await Deno.mkdir(work + "/target");
        await command("git", ["init", "-q", "-b", "main"], work + "/target");
        await command("git", [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.com",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "-qm",
          "fixture",
          "--allow-empty",
        ], work + "/target");
        const base =
          (await command("git", ["rev-parse", "HEAD"], work + "/target"))
            .trim();
        for (const name of ["git", "gh"]) {
          await Deno.copyFile(
            "tests/host/private-gate-legacy-" + name + ".sh",
            work + "/" + name,
          );
          await Deno.chmod(work + "/" + name, 0o755);
        }
        const event = work + "/event.json";
        await Deno.writeTextFile(
          event,
          JSON.stringify({
            sender: { type: "User", login: "fixture-user" },
            inputs: {
              jobs: JSON.stringify([{
                id: "fixture",
                repository: target,
                prompt: "Inspect the fixture",
                minutes: 2,
              }]),
            },
          }),
        );
        const key = role === "private" ? await fixtureKey() : "";
        const cache = await inheritedDenoCache();
        const current = plannerGrant(
          await Deno.readTextFile(".github/workflows/agent-jobs.yml"),
        );
        const trials = [
          { name: "legacy grants, unset", grant: legacy.agentJobs },
          { name: "current grants, unset", grant: current },
          { name: "current grants, empty", grant: current, value: "" },
          ...(role === "private"
            ? [
              {
                name: "legacy grants, native allowance exhausted",
                grant: legacy.agentJobs,
                hold: true,
              },
            ]
            : []),
        ];
        for (const [index, { name, grant, value, hold }] of trials.entries()) {
          await t.step(name, async () => {
            const output = work + "/out-" + index;
            const directory = work + "/plan-" + index;
            if (hold) await Deno.writeTextFile(work + "/hold", "");
            const result = await new Deno.Command(Deno.execPath(), {
              args: [
                "run",
                "--frozen",
                "--cached-only",
                "--no-prompt",
                "--allow-read=" + event + "," + directory,
                "--allow-write=" + directory + "," + output,
                "--allow-run=git,bash",
                grant,
                "--preload=tests/host/private-gate-legacy-agent-fetch.ts",
                "ops/agent-jobs-prepare.ts",
                "inbox",
              ],
              clearEnv: true,
              env: {
                PATH: work + ":" + path,
                TMPDIR: work,
                DENO_DIR: cache,
                RUNNER_TEMP: work,
                GITHUB_REPOSITORY: repository,
                GITHUB_REF: "refs/heads/development",
                GITHUB_WORKFLOW_REF: repository +
                  "/.github/workflows/agent-jobs.yml@refs/heads/development",
                GITHUB_ACTOR: "fixture-user",
                GITHUB_EVENT_NAME: "workflow_dispatch",
                GITHUB_EVENT_PATH: event,
                GITHUB_SHA: base,
                GITHUB_OUTPUT: output,
                AGENT_JOBS_PREP_DIR: directory,
                AGENT_JOBS_CONTROL_SHA: base,
                AGENT_JOBS_NATIVE_TOKEN: "agent-job-native-fixture",
                AGENT_JOBS_APP_PRIVATE_KEY: key,
                ...(value === undefined ? {} : { [enrollment]: value }),
              },
              stdout: "piped",
              stderr: "piped",
            }).output();
            const stderr = decode(result.stderr);
            if (hold) {
              assert.equal(result.code, 1);
              assert.match(
                stderr,
                /private Actions budget is insufficient: used=\$12\.000000.+requested=\$0\.010000/,
              );
              await command("bash", [
                "-c",
                'test ! -e "$1"',
                "fixture",
                directory,
              ], work);
              return;
            }
            assert.equal(result.code, 0, stderr);
            assert.equal(stderr, "");
            assert.equal(
              decode(result.stdout),
              "Planned 1 agent jobs in 1 cells\n",
            );
            const read = (file: string) => command("/bin/cat", [file], work);
            assert.match(await read(output), /^has-work=true\nmatrix=/);
            const plan = JSON.parse(await read(directory + "/plan.json"));
            assert.equal(plan.cells[0].jobs[0].baseSha, base);
            if (role === "private") {
              const bundle = directory + "/bases/" + target + "/" + base +
                ".bundle";
              assert.equal(
                (await command("git", ["bundle", "list-heads", bundle], work))
                  .trim(),
                base + " refs/heads/sentinel-base",
              );
            }
          });
        }
        if (role === "private") {
          const calls = await command(
            "/bin/cat",
            [work + "/minutes-calls"],
            work,
          );
          assert.equal(calls, "native\n".repeat(trials.length));
        } else {
          await command("bash", ["-c", "test ! -e minutes-calls"], work);
        }
      } finally {
        await Deno.remove(work, { recursive: true });
      }
    },
  );
}
