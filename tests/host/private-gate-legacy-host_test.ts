import assert from "node:assert/strict";
import { parse } from "@std/yaml";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import legacy from "./private-gate-legacy-env-fixture.json" with {
  type: "json",
};
import { inheritedDenoCache } from "./private-gate-legacy-tools.ts";

const source = Deno.cwd();
const executable = Deno.execPath();
const path = Deno.env.get("PATH") ?? "/usr/bin:/bin";
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const runner = {
  PATH: path,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const enrollment = "SENTINEL_PRIVATE_GATE_ENROLLMENT";

async function run(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = runner,
) {
  const result = await new Deno.Command(command, {
    args,
    cwd,
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: result.code,
    out: decode(result.stdout),
    err: decode(result.stderr),
  };
}

async function mustRun(command: string, args: string[], cwd: string) {
  const result = await run(command, args, cwd);
  assert.equal(result.code, 0, result.err);
  return result.out;
}

async function workflow(name: string) {
  const raw = await Deno.readTextFile(".github/workflows/" + name + ".yml");
  return parse(raw) as { jobs: Record<string, { steps: { run?: string }[] }> };
}

function grant(run: string): string {
  const match = run.match(/--allow-env=[A-Z0-9_,]+/);
  assert.ok(match?.[0]);
  return match[0];
}

async function installOfflineTools(work: string, repository: string) {
  for (const name of ["git", "gh"]) {
    await Deno.copyFile(
      "tests/host/private-gate-legacy-" + name + ".sh",
      work + "/" + name,
    );
    await Deno.chmod(work + "/" + name, 0o755);
  }
  await Deno.writeTextFile(
    work + "/state-url",
    "https://github.com/" + repository + ".git",
  );
  await mustRun("git", ["init", "-q", "--bare", work + "/state-remote"], work);
}

async function revisionFixture(work: string, repository: string) {
  await installOfflineTools(work, repository);
  const launcher = work + "/launcher";
  await Deno.mkdir(launcher + "/ops", { recursive: true });
  await Deno.copyFile(
    "ops/private-actions-minutes.sh",
    launcher + "/ops/private-actions-minutes.sh",
  );
  await Deno.copyFile(
    "ops/private-actions-rates.json",
    launcher + "/ops/private-actions-rates.json",
  );
  await Deno.mkdir(launcher + "/src/host", { recursive: true });
  await Deno.copyFile(
    "tests/host/private-gate-legacy-runtime-child.ts",
    launcher + "/src/host/matrix-actions.ts",
  );
  await Deno.writeTextFile(
    launcher + "/.gitignore",
    "/.sentinel/\n/.hosted-autonomy/\n",
  );
  await mustRun("git", ["init", "-q"], launcher);
  await mustRun("git", ["add", "."], launcher);
  await mustRun("git", [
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
  ], launcher);
  await mustRun("git", ["clone", "-q", launcher, work + "/runtime"], work);
  return {
    launcher,
    revision: (await mustRun("git", ["rev-parse", "HEAD"], launcher)).trim(),
  };
}

function lastRecord(stdout: string) {
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

for (const { repository, role } of HOSTED_CONTROLLER_PROFILES) {
  Deno.test(
    role + " unenrolled hosted entrypoints preserve legacy workflow startup",
    async (t) => {
      const work = await Deno.makeTempDir({
        prefix: "private-gate-legacy-host-",
      });
      try {
        const { launcher, revision } = await revisionFixture(work, repository);
        const cache = await inheritedDenoCache();
        const supervisor = await workflow("supervisor");
        const daily = (await workflow("private-daily")).jobs.daily.steps;
        const binding = daily.find(({ run }) =>
          run?.includes("hosted-controller-deployment.ts")
        )?.run;
        assert.ok(binding);
        const currentTask = JSON.parse(await Deno.readTextFile("deno.json"))
          .tasks["supervisor:run"];
        const output = work + "/output";
        const summary = work + "/summary";
        const env: Record<string, string> = {
          ...runner,
          HOME: work,
          TMPDIR: work,
          DENO_DIR: cache,
          PATH: work + ":" + path,
          GITHUB_REPOSITORY: repository,
          GITHUB_REF: "refs/heads/sentinel-supervisor",
          GITHUB_SHA: revision,
          GITHUB_WORKFLOW_SHA: revision,
          GITHUB_WORKFLOW_REF: repository +
            "/.github/workflows/supervisor.yml@refs/heads/sentinel-supervisor",
          GITHUB_RUN_ID: "101",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_TOKEN: "supervisor-native-fixture",
          SENTINEL_SUPERVISOR_TOKEN: "supervisor-target-fixture",
          SENTINEL_SELF_TOKEN: "supervisor-self-fixture",
          UOS_AI_TOKEN: "supervisor-model-fixture",
        };
        const deno = (
          entry: string,
          permission: string,
          job: string,
          empty = false,
        ) =>
          run(
            executable,
            [
              "run",
              "--frozen",
              "--cached-only",
              "--no-prompt",
              "--config=" + source + "/deno.json",
              "--allow-read",
              "--allow-write=" + work,
              "--allow-run",
              permission,
              "--preload=" + source +
              "/tests/host/private-gate-legacy-host-fetch.ts",
              source + "/" + entry,
            ],
            launcher,
            { ...env, GITHUB_JOB: job, ...(empty ? { [enrollment]: "" } : {}) },
          );
        await t.step("private-daily binding", async () => {
          const entry = "src/contracts/hosted-controller-deployment.ts";
          const old = await deno(entry, legacy.privateDaily, "");
          assert.deepEqual(old, { code: 0, out: "", err: "" });
          assert.deepEqual(await deno(entry, grant(binding), "", true), old);
        });
        for (const [job, oldGrant] of Object.entries(legacy.supervisor)) {
          await t.step(job, async () => {
            const maintenance = job === "maintenance";
            const controller = job === "prepare" || job === "finalize";
            const entry = maintenance
              ? "ops/hosted-autonomy.ts"
              : controller
              ? "src/host/actions-supervisor.ts"
              : "src/host/hosted-runtime.ts";
            const command = supervisor.jobs[job].steps.find(({ run }) =>
              run?.includes(entry)
            )?.run;
            const current = grant(controller ? currentTask : command ?? "");
            const capture = async (permission: string, empty = false) => {
              await Deno.writeTextFile(output, "");
              await Deno.writeTextFile(summary, "");
              const result = await deno(entry, permission, job, empty);
              assert.ok(result.out, result.err);
              assert.doesNotMatch(
                result.out + result.err,
                /private[ -]?gate|NotCapable/i,
              );
              return {
                code: result.code,
                err: result.err,
                record: lastRecord(result.out),
                outputs: await mustRun("/bin/cat", [output], launcher),
                summary: await mustRun("/bin/cat", [summary], launcher),
              };
            };
            const old = await capture(oldGrant);
            assert.deepEqual(await capture(current, true), old);
            assert.doesNotMatch(old.outputs + old.summary, /private[ -]?gate/i);
            if (controller) {
              assert.equal(old.code, 0, old.err);
              assert.equal(old.record.job, job);
              assert.equal(old.record.status, "pending");
              assert.equal(old.record.run, false);
              assert.equal(
                old.record.detail,
                job === "prepare"
                  ? "hosted supervisor launcher revision is not verified"
                  : "hosted supervisor execution settlement is not available",
              );
            } else if (maintenance) {
              assert.equal(old.code, 0, old.err);
              assert.equal(old.record.kind, "hosted_autonomy");
              assert.deepEqual(old.record.actions, [
                "runtime-compatibility:hold",
              ]);
            } else {
              assert.equal(old.code, 1, old.err);
              assert.match(old.err, /hosted runtime result is unavailable/);
            }
          });
        }
        await t.step(
          "matrix planner launches the saved ordinary execution",
          async () => {
            const seed = await run(
              executable,
              [
                "run",
                "--frozen",
                "--cached-only",
                "--no-prompt",
                "--allow-env=PATH,GITHUB_REPOSITORY",
                "--allow-read=" + work,
                "--allow-write=" + work,
                "--allow-run=git",
                "tests/host/private-gate-legacy-runtime-seed.ts",
                work,
                revision,
              ],
              source,
              env,
            );
            assert.equal(seed.code, 0, seed.err);
            const entry = "src/host/hosted-runtime.ts";
            const matrix = supervisor.jobs.matrix_plan.steps.find(({ run }) =>
              run?.includes(entry)
            )?.run;
            assert.ok(matrix);
            for (
              const [permission, empty] of [
                [legacy.supervisor.matrix_plan, false],
                [grant(matrix), true],
              ] as const
            ) {
              const result = await deno(
                entry,
                permission,
                "matrix_plan",
                empty,
              );
              assert.equal(result.code, 0, result.out + result.err);
              assert.equal(result.err, "");
              const carrier = result.out.split("\n").find((line) =>
                line.startsWith('{"kind":"sentinel_matrix_plan"')
              );
              assert.ok(carrier);
              assert.deepEqual(JSON.parse(carrier), {
                kind: "sentinel_matrix_plan",
                waveId: "101:1:repair",
                run: { runId: 101, runAttempt: 1, launcherSha: revision },
                runtimeSha: revision,
                generation: 1,
                planDigest: "a".repeat(64),
                prepared: 0,
              });
            }
          },
        );
        const refs = await mustRun("git", [
          "for-each-ref",
          "--format=%(refname)",
        ], work + "/state-remote");
        assert.doesNotMatch(refs, /private[ -]?gate/i);
        if (role === "private") {
          await t.step("private-daily pacing", async () => {
            const pacing = daily.find(({ run }) =>
              run?.includes("ops/private-actions-minutes.sh")
            )?.run;
            assert.ok(pacing);
            const pacingEnv = {
              ...env,
              GH_REPO: repository,
              GH_TOKEN: "supervisor-native-fixture",
            };
            const absent = await run(
              "/bin/bash",
              ["-c", pacing],
              launcher,
              pacingEnv,
            );
            const empty = await run("/bin/bash", ["-c", pacing], launcher, {
              ...pacingEnv,
              [enrollment]: "",
            });
            assert.deepEqual(empty, absent);
            assert.equal(absent.code, 0, absent.err);
            assert.equal(absent.err, "");
            assert.match(
              absent.out,
              /used=\$0\.030000 budget=\$12 allowance=\$[0-9.]+ decision=dispatch\nfixture supervisor dispatch\n$/,
            );
          });
        }
      } finally {
        await Deno.remove(work, { recursive: true });
      }
    },
  );
}
