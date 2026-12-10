/**
 * Execute the private workflow's pacing step with fake gh, git, date and
 * deno on PATH. The real shell must dispatch only after complete, usable
 * dollar reads.
 */
import assert from "node:assert/strict";
import { parse } from "@std/yaml";

import { PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR as documentFault } from "../../src/contracts/private-gate-enrollment.ts";
type Obj = Record<string, unknown>;

async function guardScript(): Promise<string> {
  const doc = parse(
    await Deno.readTextFile(".github/workflows/private-daily.yml"),
  ) as Obj;
  const steps = ((doc.jobs as Obj).daily as Obj).steps as Obj[];
  const step = steps.find((entry) =>
    String(entry.run).includes("gh workflow run supervisor.yml")
  );
  assert.ok(step);
  return String(step.run);
}

const FAKE_GH = `#!/bin/bash
if [ "$1" = workflow ]; then
  printf '%s\\n' "$*" >> "$LOG"
  exit 0
fi
if [ "$1" = api ]; then shift; fi
if [ "$1" = --paginate ]; then shift; fi
if [ "$1" = --slurp ]; then shift; fi
case "$*" in
  *"settings/billing/usage"*)
    if [[ "$BILLING" = fail ]]; then exit 1; fi
    printf '%s\\n' "[{\\"usageItems\\":[{\\"product\\":\\"actions\\",\\"sku\\":\\"Actions Linux\\",\\"grossAmount\\":\\"$SPEND\\"}]}]"
    ;;
  *"supervisor.yml/runs?status=queued&per_page=1"*)
    if [ -f "$LOG.checked" ]; then answer="$QUEUED_AFTER_BILLING"; else : > "$LOG.checked"; answer="$QUEUED"; fi
    ;;
  *"supervisor.yml/runs?status=in_progress&per_page=1"*) answer="$IN_PROGRESS";;
  *"/check-runs?"*) answer="$CI";;
  *"supervisor.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$SUPERVISOR_IDS";;
  *"ci.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$CI_IDS";;
  *"agent-jobs.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$AGENT_IDS";;
  *"agent-jobs-cleanup.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$CLEANUP_IDS";;
  *"private-daily.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$DAILY_IDS";;
  *"private-sync.yml/runs?created=%3E%3D$MONTH&per_page=100"*) answer="$SYNC_IDS";;
  *"/actions/runs/"*"/jobs?"*) answer="$JOBS";;
  *) echo "unexpected gh $*" >&2; exit 2;;
esac
case "$answer" in
  fail) exit 1;;
  partial) printf '11\\n'; echo "synthetic failed page" >&2; exit 1;;
esac
printf '%s\\n' "$answer"
`;

const FAKE_DATE = `#!/bin/bash
if [ "$1" = "-u" ] && [ "$2" = "+%F" ]; then
  [ "$TODAY" != fail ] || exit 1
  printf '%s\\n' "$TODAY"
  exit 0
fi
if [ "$1" = "-u" ] && [ "$2" = "-d" ] && [ "$4" = "+%d" ]; then
  case "$3" in
    2026-10-01*) printf '31\\n';;
    2026-11-01*) printf '30\\n';;
    2026-12-01*) printf '31\\n';;
    *) exit 2;;
  esac
  exit 0
fi
exit 2
`;

const OK = {
  TODAY: "2026-11-02",
  BUDGET: "12",
  SPEND: "0.030000",
  BILLING: "ok",
  QUEUED: "0",
  QUEUED_AFTER_BILLING: "0",
  IN_PROGRESS: "0",
  CI: "green",
  SUPERVISOR_IDS: "",
  CI_IDS: "",
  AGENT_IDS: "",
  CLEANUP_IDS: "",
  DAILY_IDS: "",
  SYNC_IDS: "",
  JOBS: "",
};

async function run(scenario: Record<string, string>) {
  await Deno.mkdir(".sentinel-artifacts", { recursive: true });
  const root = await Deno.makeTempDir({
    dir: ".sentinel-artifacts",
    prefix: "daily-guard-",
  });
  try {
    const bin = `${Deno.cwd()}/${root}/bin`;
    await Deno.mkdir(bin);
    for (
      const [name, script] of [
        ["gh", FAKE_GH],
        ["date", FAKE_DATE],
        ["deno", '#!/bin/bash\nprintf "%s\\n" "$GATE_ESTIMATE"\n'],
        ["git", "#!/bin/bash\necho " + "c".repeat(40) + "\n"],
      ]
    ) {
      await Deno.writeTextFile(`${bin}/${name}`, script, { mode: 0o755 });
    }
    const log = `${Deno.cwd()}/${root}/dispatches`;
    await Deno.writeTextFile(`${root}/guard.sh`, await guardScript());
    const today = scenario.TODAY ?? OK.TODAY;
    const result = await new Deno.Command("/bin/bash", {
      args: [`${root}/guard.sh`],
      clearEnv: true,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        GH_TOKEN: "synthetic",
        GH_REPO: "ubiquity-sentinel-private/sentinel",
        SENTINEL_PRIVATE_ACTIONS_BUDGET_USD: scenario.BUDGET ?? OK.BUDGET,
        LOG: log,
        MONTH: `${today.slice(0, 7)}-01`,
        ...OK,
        ...scenario,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const dispatches = await Deno.readTextFile(log).then(
      (text) => text.trim().split("\n"),
      () => [],
    );
    return {
      code: result.code,
      out: decode(result.stdout) + decode(result.stderr),
      dispatches,
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("private daily guard: an active supervisor blocks dispatch regardless of age", async (t) => {
  for (
    const [name, scenario, expected] of [
      ["queued", { QUEUED: "1" }, "queued"],
      ["in progress", { IN_PROGRESS: "1" }, "in_progress"],
      ["queued during billing", { QUEUED_AFTER_BILLING: "1" }, "queued"],
    ] as const
  ) {
    await t.step(name, async () => {
      const result = await run(scenario);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(result.dispatches, [], result.out);
      assert.equal(result.out, `no cycle: a supervisor run is ${expected}\n`);
    });
  }
});

Deno.test("private daily guard: any failed or malformed read ends green with one line and no dispatch", async (t) => {
  for (
    const [name, scenario, reason] of [
      ["date unreadable", { TODAY: "fail" }, "the UTC date is unreadable"],
      ["day malformed", { TODAY: "2026-11-00" }, "the UTC date is unreadable"],
      [
        "budget malformed",
        { BUDGET: "twelve" },
        "the monthly Actions budget is unreadable",
      ],
      [
        "queued runs unreadable",
        { QUEUED: "fail" },
        "queued supervisor runs are unreadable",
      ],
      [
        "in-progress runs unreadable",
        { IN_PROGRESS: "partial" },
        "in_progress supervisor runs are unreadable",
      ],
      [
        "in-progress count malformed",
        { IN_PROGRESS: "x" },
        "unreadable in_progress supervisor run count",
      ],
      [
        "checks unreadable",
        { CI: "fail" },
        "the launcher's checks are unreadable",
      ],
      [
        "CI not green",
        { CI: "not_green" },
        `launcher ${
          "c".repeat(40)
        } has no green test-local yet (running, red or absent)`,
      ],
      [
        "spend malformed",
        { SPEND: "1e999" },
        "unreadable month-to-date Actions spend",
      ],
      [
        "billing and first run page fail",
        { BILLING: "fail", SUPERVISOR_IDS: "fail" },
        "this month's supervisor.yml runs are unreadable",
      ],
      [
        "job minutes malformed",
        { BILLING: "fail", SUPERVISOR_IDS: "11", JOBS: "NaN\tlinux-x64" },
        "job minutes of run 11 are unreadable",
      ],
      [
        "runner rate malformed",
        { BILLING: "fail", SUPERVISOR_IDS: "11", JOBS: "1\tunknown" },
        "the runner rate is unreadable",
      ],
      [
        "daily run id malformed",
        { BILLING: "fail", DAILY_IDS: "x" },
        "unreadable private-daily.yml run id",
      ],
      [
        "sync run id malformed",
        { BILLING: "fail", SYNC_IDS: "x" },
        "unreadable private-sync.yml run id",
      ],
    ] as const
  ) {
    await t.step(name, async () => {
      const result = await run(scenario);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(result.dispatches, [], result.out);
      assert.equal(result.out, `no cycle: ${reason}\n`);
    });
  }
});

Deno.test("private daily guard: prices the same dollar inputs and pro-rates the monthly budget", async (t) => {
  for (
    const [name, scenario, used, allowance, decision] of [
      [
        "day one holds this usage",
        { TODAY: "2026-11-01", SPEND: "0.500000" },
        "0.500000",
        "0.400000",
        "hold",
      ],
      [
        "unused allowance carries into day two",
        { SPEND: "0.500000" },
        "0.500000",
        "0.800000",
        "dispatch",
      ],
      [
        "one micro-dollar under day two",
        { SPEND: "0.799999" },
        "0.799999",
        "0.800000",
        "dispatch",
      ],
      [
        "own usage reaches the allowance",
        { SPEND: "0.800000" },
        "0.800000",
        "0.800000",
        "hold",
      ],
      [
        "day 31 one micro-dollar below the cap",
        { TODAY: "2026-12-31", SPEND: "11.999999" },
        "11.999999",
        "12.000000",
        "dispatch",
      ],
      [
        "day 31 at the cap",
        { TODAY: "2026-12-31", SPEND: "12.000000" },
        "12.000000",
        "12.000000",
        "hold",
      ],
      [
        "zero-padded UTC day",
        { TODAY: "2026-11-08", SPEND: "3.200000" },
        "3.200000",
        "3.200000",
        "hold",
      ],
      [
        "custom budget",
        { BUDGET: "300", SPEND: "10.000000" },
        "10.000000",
        "20.000000",
        "dispatch",
      ],
    ] as const
  ) {
    await t.step(name, async () => {
      const result = await run(scenario);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual(
        result.dispatches,
        decision === "dispatch"
          ? [
            "workflow run supervisor.yml --repo ubiquity-sentinel-private/sentinel --ref sentinel-supervisor",
          ]
          : [],
        result.out,
      );
      const prefix = decision === "hold" ? "no cycle: " : "";
      assert.equal(
        result.out,
        `${prefix}month-to-date Actions spend: used=\$${used} budget=\$${
          scenario.BUDGET ?? "12"
        } allowance=\$${allowance} decision=${decision}\n`,
      );
    });
  }
});

Deno.test("private daily guard falls back to the one table and bills each runner", async () => {
  const result = await run({
    BILLING: "fail",
    SUPERVISOR_IDS: "11",
    JOBS: "1\tmacos-arm64\n1\tlinux-arm64\n1\tlinux-x64",
  });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(result.dispatches, [
    "workflow run supervisor.yml --repo ubiquity-sentinel-private/sentinel --ref sentinel-supervisor",
  ]);
  assert.equal(
    result.out,
    "month-to-date Actions spend: used=$0.073000 budget=$12 allowance=$0.800000 decision=dispatch\n",
  );
});

Deno.test("private daily guard holds when enrolled spend is partial and reports the subtotal", async () => {
  const held = await run({
    SENTINEL_PRIVATE_GATE_ENROLLMENT: "fixture enrollment",
    GATE_ESTIMATE: "9 complete",
    SPEND: "0.750000",
  });
  assert.equal(held.code, 0);
  assert.deepEqual(held.dispatches, []);
  assert.equal(
    held.out,
    "no cycle: month-to-date Actions spend: used=$0.805800 budget=$12 allowance=$0.800000 decision=hold\n",
  );
  const partial = await run({
    SENTINEL_PRIVATE_GATE_ENROLLMENT: "fixture enrollment",
    GATE_ESTIMATE: "6 partial",
  });
  assert.equal(partial.code, 0);
  assert.deepEqual(partial.dispatches, []);
  assert.equal(
    partial.out,
    "no cycle: gate monthly Actions spend estimate is partial (measured subtotal=0.067200)\n",
  );
});

Deno.test("private daily guard reports a document fault on its single refusal line", async () => {
  const held = await run({
    SENTINEL_PRIVATE_GATE_ENROLLMENT: "fixture enrollment",
    GATE_ESTIMATE: documentFault,
  });
  assert.equal(held.code, 0);
  assert.deepEqual(held.dispatches, []);
  assert.equal(held.out, `no cycle: ${documentFault}\n`);
});
