import assert from "node:assert/strict";
import {
  privateGateDefaultTriggersV1,
  privateGateWorkflowSafetyV1,
} from "../../src/host/private-gate-git-workflows.ts";

const CHECKOUT = "actions/checkout@0123456789abcdef0123456789abcdef01234567";
const PATH = ".github/workflows/ci.yml";
const NAMESPACE = "sentinel-gates/";
const FIXTURE = `name: CI
on:
  push:
    branches: [development]
    paths: &changes ["src/**"]
  pull_request:
    paths: *changes
  workflow_dispatch:
permissions:
  contents: read
  actions: read
jobs:
  validation:
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: ${CHECKOUT}
        with:
          persist-credentials: false
          fetch-depth: \${{ github.event_name == 'pull_request' && '0' || '1' }}
      - run: deno task test
        env:
          GITHUB_TOKEN: \${{ github.token }}
`;
const SIBLING = `on:
  push:
    branches: [main]
  workflow_dispatch:
  schedule:
    - cron: "17 9 * * 1"
permissions: read-all
jobs:
  check:
    runs-on: macos-14
    steps:
      - run: echo sibling
`;

function filesFor(workflow: string, extra?: string) {
  const encoder = new TextEncoder();
  const files = [{ path: PATH, bytes: encoder.encode(workflow) }];
  if (extra !== undefined) {
    files.push({
      path: ".github/workflows/other.yml",
      bytes: encoder.encode(extra),
    });
  }
  return files;
}

function check(workflow: string, extra?: string, jobs?: readonly string[]) {
  return privateGateWorkflowSafetyV1(
    filesFor(workflow, extra),
    PATH,
    NAMESPACE,
    jobs,
  );
}

Deno.test("private gate derives the dispatch job from an approved workflow with path aliases", () => {
  assert.deepEqual(
    check(FIXTURE, SIBLING),
    { ok: true, expectedJobs: ["validation"] },
  );
});

Deno.test("private gate refuses workflow dispatch inputs", () => {
  const workflow = FIXTURE.replace(
    "  workflow_dispatch:",
    [
      "  workflow_dispatch:",
      "    inputs:",
      "      profile:",
      "        type: choice",
      "        options: [full, smoke]",
      "        default: full",
      "        required: true",
    ].join("\n"),
  );
  assert.deepEqual(check(workflow), {
    ok: false,
    reason: "gate_workflow_trigger",
  });
  assert.equal(
    privateGateDefaultTriggersV1(
      filesFor(workflow),
      PATH,
      NAMESPACE,
      "gate-default",
    ),
    false,
  );
});

Deno.test("private gate holds sibling triggers that could run for a push or dispatch", () => {
  for (
    const extra of [
      SIBLING.replace("branches: [main]", "branches: ['**']"),
      SIBLING.replace("branches: [main]", "branches: [sentinel-gates/next]"),
      SIBLING.replace("branches: [main]", "branches-ignore: [main]"),
      SIBLING.replace("  workflow_dispatch:", "  create:"),
      SIBLING.replace("  workflow_dispatch:", "  workflow_run:"),
      SIBLING.replace("  workflow_dispatch:", "  pull_request_target:"),
    ]
  ) {
    assert.deepEqual(check(FIXTURE, extra), {
      ok: false,
      reason: "gate_workflow_trigger",
    });
    assert.equal(
      privateGateDefaultTriggersV1(
        filesFor(FIXTURE, extra),
        PATH,
        NAMESPACE,
        "gate-default",
      ),
      false,
    );
  }
});

Deno.test("private gate rejects privileged or unbound dispatch jobs", () => {
  for (
    const workflow of [
      FIXTURE.replace("contents: read", "contents: write"),
      FIXTURE.replace("actions: read", "id-token: write"),
      FIXTURE.replace(
        "    runs-on:",
        "    permissions: write-all\n    runs-on:",
      ),
      FIXTURE.replace(
        "    runs-on:",
        "    environment: production\n    runs-on:",
      ),
      FIXTURE.replace("ubuntu-latest", "self-hosted"),
      FIXTURE.replace("github.token", "secrets['APP_TOKEN']"),
      FIXTURE.replace(
        "persist-credentials: false",
        "persist-credentials: true",
      ),
      FIXTURE.replace(
        "persist-credentials: false",
        "persist-credentials: false\n          ref: development",
      ),
      FIXTURE.replace(
        "persist-credentials: false",
        "persist-credentials: false\n          repository: fixture/other",
      ),
      FIXTURE.replace(
        "persist-credentials: false",
        "persist-credentials: false\n          token: another-token",
      ),
      FIXTURE.replace(CHECKOUT, "actions/checkout@v4"),
      FIXTURE.replace(
        "- run: deno task test",
        "- uses: ./scripts/unsafe-action",
      ),
    ]
  ) {
    assert.deepEqual(check(workflow), {
      ok: false,
      reason: "gate_workflow_privilege",
    });
  }
});

Deno.test("private gate requires explicit expected names when matrix jobs cannot be derived", () => {
  const matrix = FIXTURE.replace(
    "    runs-on:",
    "    strategy:\n      matrix:\n        profile: [smoke]\n    runs-on:",
  );
  assert.deepEqual(check(matrix), { ok: false, reason: "gate_workflow_jobs" });
  assert.deepEqual(check(FIXTURE, undefined, ["other"]), {
    ok: false,
    reason: "gate_workflow_jobs",
  });
  assert.deepEqual(check(matrix, undefined, ["validation (smoke)"]), {
    ok: true,
    expectedJobs: ["validation (smoke)"],
  });
});
