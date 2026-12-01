import assert from "node:assert/strict";
import { asGitSha } from "../../src/contracts/brands.ts";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { readPrivateGateEnrollmentV1 } from "../../src/contracts/private-gate-enrollment.ts";
import type {
  PrivateGateEnrollmentV1,
  PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import { fetchHttpTransport } from "../../src/github/http.ts";
import { SENTINEL_APP_SLUG } from "../../src/host/hosted-app-grant.ts";
import { createPrivateGateHostV1 } from "../../src/host/private-gate-host.ts";
import { ADMITTED_ISSUE_OWNER } from "../../src/repair/issue-admission.ts";
import { OPERATION_MARGIN_MS } from "../../src/repair/loop-bounds.ts";
import { GitPrivateGateStore } from "../../src/state/private-gate-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import {
  fixtureGit,
  targetRepo,
  WORKFLOW_PATH,
} from "./backup-ci-test-repo.ts";

const PROFILE = HOSTED_CONTROLLER_PROFILES[1];
const TARGET = { fullName: "fixture/target", id: 1201 };
const GATE = { fullName: PROFILE.deployment.owner + "/example-gate", id: 1202 };
const TARGET_REPOSITORY = {
  owner: "fixture",
  name: "target",
  installationId: 71,
};
const WORKFLOW_ID = 44;
const PULL = 9;
const ISSUE = 7;
const BASE_REF = "main";
const HEAD_REF = "candidate";
const GATE_DEFAULT = "bootstrap";
const NOW = Date.parse("2026-01-01T00:00:00Z");
const ISSUE_BODY = "Repair fixture example";
const ISSUE_TITLE = "Fixture issue";
const WORKFLOW = "on:\n" +
  "  pull_request:\n" +
  "  workflow_dispatch:\n" +
  "permissions:\n" +
  "  contents: read\n" +
  "jobs:\n" +
  "  validation:\n" +
  "    runs-on: ubuntu-latest\n" +
  "    steps:\n" +
  "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567\n" +
  "        with:\n" +
  "          persist-credentials: false\n" +
  "      - run: 'true'\n";

const SCENARIOS = [
  { fault: "staged-ref", reason: "ref_mismatch", issued: 0 },
  { fault: "pull", reason: "pull_changed", issued: 0 },
  {
    fault: "admission",
    reason: "private gate source issue is no longer admitted",
    issued: 0,
  },
  { fault: "default-tip", reason: "default_tip_changed", issued: 0 },
  {
    fault: "cooldown",
    reason: "private gate GitHub request deferred",
    issued: 0,
  },
  {
    fault: "cooldown-read-error",
    reason: "private gate GitHub request deferred",
    issued: 0,
  },
  {
    fault: "deadline",
    reason: "private gate write deadline elapsed",
    issued: 0,
  },
  { fault: "lost-reply", reason: "github_unavailable", issued: 1 },
  { fault: "cooldown-write-error", reason: "github_unavailable", issued: 1 },
] as const;

function repoWire(identity: typeof TARGET, defaultBranch: string) {
  return {
    id: identity.id,
    full_name: identity.fullName,
    private: true,
    visibility: "private",
    default_branch: defaultBranch,
  };
}

function refWire(ref: string, sha: string) {
  return { ref: "refs/heads/" + ref, object: { type: "commit", sha } };
}

/** Keep the real staging Git path, with both GitHub remotes mapped to local fixtures. */
async function mapGitRemotes(
  scratch: string,
  remotes: Record<string, string>,
): Promise<string> {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const args = ["protocol.allow=never", "protocol.file.allow=always"];
  for (const [repository, local] of Object.entries(remotes)) {
    args.push(
      "url." + local + ".insteadOf=https://github.com/" + repository + ".git",
    );
  }
  const bin = scratch + "/bin";
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    bin + "/git",
    "#!/bin/sh\nexec /usr/bin/git " +
      args.map((arg) => "-c " + quote(arg)).join(" ") + ' "$@"\n',
    { mode: 0o700 },
  );
  return bin + ":/usr/local/bin:/usr/bin:/bin";
}

Deno.test("host private gate records local dispatch refusals without spending a send", async (t) => {
  const target = await targetRepo("private-gate-transport-target-");
  const gate = await targetRepo("private-gate-transport-gate-");
  try {
    const base = await target.commit({ [WORKFLOW_PATH]: WORKFLOW });
    const head = await target.commit({
      "example.ts": "export const example = 1;",
    });
    const work = target.root + "/work";
    const preview = await fixtureGit(work, [
      "commit-tree",
      head + "^{tree}",
      "-p",
      base,
      "-p",
      head,
      "-m",
      "preview",
    ]);
    await fixtureGit(work, [
      "push",
      "--quiet",
      target.remote,
      base + ":refs/heads/" + BASE_REF,
      head + ":refs/heads/" + HEAD_REF,
      preview + ":refs/pull/" + PULL + "/merge",
    ]);
    const gateDefault = await gate.commit({ [WORKFLOW_PATH]: WORKFLOW });
    await fixtureGit(gate.remote, [
      "update-ref",
      "refs/heads/" + GATE_DEFAULT,
      gateDefault,
    ]);
    const trustedPath = await mapGitRemotes(target.root, {
      [TARGET.fullName]: target.url,
      [GATE.fullName]: gate.url,
    });
    const baseTree = await fixtureGit(work, ["rev-parse", base + "^{tree}"]);
    const tree = asGitSha(
      await fixtureGit(work, ["rev-parse", preview + "^{tree}"]),
    );
    const dotGitHub = await fixtureGit(work, ["rev-parse", base + ":.github"]);
    const workflows = await fixtureGit(work, [
      "rev-parse",
      base + ":.github/workflows",
    ]);
    const workflowBlob = asGitSha(
      await fixtureGit(work, ["rev-parse", base + ":" + WORKFLOW_PATH]),
    );
    const enrollment: PrivateGateEnrollmentV1 = {
      target: TARGET,
      gate: GATE,
      workflowPath: WORKFLOW_PATH,
      workflowBlob,
      event: "workflow_dispatch",
      dispatchCoversPullRequest: true,
      expectedJobs: ["validation"],
      ciPaths: [],
    };
    const registry = readPrivateGateEnrollmentV1(
      PROFILE,
      JSON.stringify({ version: 1, targets: [enrollment] }),
    );
    assert.equal(registry.enrollments.length, 1);
    const taskDigest = await reviewTaskStatementDigest({
      issueNumber: ISSUE,
      title: ISSUE_TITLE,
      body: ISSUE_BODY,
    });
    const times = {
      created_at: new Date(NOW).toISOString(),
      updated_at: new Date(NOW).toISOString(),
    };
    const targetWire = repoWire(TARGET, BASE_REF);
    const issue = {
      ...times,
      number: ISSUE,
      title: ISSUE_TITLE,
      body: ISSUE_BODY,
      state: "open",
      user: ADMITTED_ISSUE_OWNER,
      labels: [],
      closed_at: null,
    };
    const pull = {
      ...times,
      number: PULL,
      title: "Fixture pull request",
      body: "Resolves #" + ISSUE,
      state: "open",
      draft: false,
      user: { login: SENTINEL_APP_SLUG + "[bot]", id: 319834869 },
      base: { ref: BASE_REF, sha: base, repo: targetWire },
      head: { ref: HEAD_REF, sha: head, repo: targetWire },
      merged_at: null,
      merge_commit_sha: null,
    };
    const treeWire = (
      sha: string,
      path: string,
      entry: string,
      mode: string,
    ) => ({
      sha,
      truncated: false,
      tree: [{
        path,
        sha: entry,
        mode,
        type: mode === "040000" ? "tree" : "blob",
      }],
    });

    for (const [index, scenario] of SCENARIOS.entries()) {
      await t.step(scenario.fault, async () => {
        const subject: PrivateGateSubjectV1 = {
          workId: "fixture-" + scenario.fault,
          pullNumber: PULL,
          issueNumber: ISSUE,
          taskDigest,
          base,
          head,
          baseRef: BASE_REF,
          headRef: HEAD_REF,
        };
        const journal = target.root + "/journal-" + index + ".git";
        const scratch = target.root + "/scratch-" + index;
        await fixtureGit(target.root, ["init", "--bare", "--quiet", journal]);
        await Deno.mkdir(scratch);
        const stateGit = new DenoGitRunner(scratch, {
          GIT_CONFIG_COUNT: "3",
          GIT_CONFIG_KEY_0: "url.file://" + journal + ".insteadOf",
          GIT_CONFIG_VALUE_0: "https://github.com/" + PROFILE.repository +
            ".git",
          GIT_CONFIG_KEY_1: "protocol.allow",
          GIT_CONFIG_VALUE_1: "never",
          GIT_CONFIG_KEY_2: "protocol.file.allow",
          GIT_CONFIG_VALUE_2: "always",
        });
        let now = NOW;
        const deadline = NOW + OPERATION_MARGIN_MS + 60_000;
        let stagedRef: string | undefined;
        let nativePullRead = false;
        let finalDefaultRead = false;
        let finalGuard = false;
        let recordedLimit = false;
        const posts: string[] = [];

        const host = createPrivateGateHostV1({
          profile: PROFILE,
          registry,
          mode: "advance",
          gateToken: () => "fixture-gate-token",
          pass: { id: "fixture:" + index, startedAt: NOW },
          clock: { now: () => now },
          deadline,
          cooldownGate: {
            beforeRequest(scope) {
              if (finalDefaultRead && !finalGuard) {
                assert.equal(scope, PROFILE.selfInstallationId);
                finalGuard = true;
                if (scenario.fault === "cooldown") {
                  return Promise.resolve(
                    portError("rate_limited", "fixture cooldown"),
                  );
                }
                if (scenario.fault === "cooldown-read-error") {
                  return Promise.reject(
                    new Error("fixture cooldown read failed"),
                  );
                }
                if (scenario.fault === "deadline") {
                  now = deadline - OPERATION_MARGIN_MS;
                }
              }
              return Promise.resolve(portOk(undefined));
            },
            recordRateLimit() {
              recordedLimit = true;
              return scenario.fault === "cooldown-write-error"
                ? Promise.reject(new Error("fixture cooldown write failed"))
                : Promise.resolve(portOk(undefined));
            },
          },
          http: fetchHttpTransport(async (address, init) => {
            const url = new URL(address);
            assert.equal(url.origin, "https://api.github.com");
            const [, , owner, name, ...parts] = url.pathname.split("/");
            const repository = owner + "/" + name;
            const resource = parts.join("/");
            const isTarget = repository === TARGET.fullName;
            assert(isTarget || repository === GATE.fullName);
            const headers = new Headers(init?.headers);
            assert.equal(
              headers.get("authorization"),
              "Bearer fixture-" + (isTarget ? "target" : "gate") + "-token",
            );
            if (init?.method === "POST") {
              assert(!isTarget);
              assert.equal(
                resource,
                "actions/workflows/" + WORKFLOW_ID + "/dispatches",
              );
              posts.push(JSON.parse(init.body ?? "{}").ref);
              if (scenario.fault === "cooldown-write-error") {
                return Response.json({}, {
                  status: 429,
                  headers: { "retry-after": "10" },
                });
              }
              throw new Error("fixture loses the reply to an issued POST");
            }
            assert.equal(init?.method, "GET");
            if (!resource) {
              return Response.json(
                isTarget ? targetWire : repoWire(GATE, GATE_DEFAULT),
              );
            }
            if (resource === "pulls/" + PULL) {
              if (headers.get("x-github-api-version") === "2026-03-10") {
                nativePullRead = true;
                return Response.json({
                  ...pull,
                  draft: scenario.fault === "pull",
                });
              }
              return Response.json(pull);
            }
            if (resource === "issues/" + ISSUE) {
              return Response.json(
                nativePullRead && scenario.fault === "admission"
                  ? { ...issue, labels: [{ name: "sentinel:skip" }] }
                  : issue,
              );
            }
            if (resource === "git/ref/heads/" + BASE_REF && isTarget) {
              return Response.json(refWire(BASE_REF, base));
            }
            if (resource === "git/ref/heads/" + HEAD_REF && isTarget) {
              return Response.json(refWire(HEAD_REF, head));
            }
            if (resource === "git/ref/heads/" + GATE_DEFAULT && !isTarget) {
              finalDefaultRead = true;
              return Response.json(refWire(
                GATE_DEFAULT,
                scenario.fault === "default-tip" ? head : gateDefault,
              ));
            }
            if (resource.startsWith("git/ref/heads/sentinel-gates/")) {
              const ref = resource.slice("git/ref/heads/".length);
              const commit = await fixtureGit(gate.remote, [
                "for-each-ref",
                "--format=%(objectname)",
                "refs/heads/" + ref,
              ]);
              if (!commit) return Response.json({}, { status: 404 });
              stagedRef = ref;
              return Response.json(
                refWire(ref, scenario.fault === "staged-ref" ? head : commit),
              );
            }
            if (resource.startsWith("git/commits/")) {
              const commit = resource.slice("git/commits/".length);
              return Response.json({
                sha: commit,
                tree: { sha: isTarget ? baseTree : tree },
                parents: [],
              });
            }
            if (resource === "git/trees/" + (isTarget ? baseTree : tree)) {
              return Response.json(
                treeWire(
                  isTarget ? baseTree : tree,
                  ".github",
                  dotGitHub,
                  "040000",
                ),
              );
            }
            if (resource === "git/trees/" + dotGitHub) {
              return Response.json(
                treeWire(dotGitHub, "workflows", workflows, "040000"),
              );
            }
            if (resource === "git/trees/" + workflows) {
              return Response.json(
                treeWire(workflows, "ci.yml", workflowBlob, "100644"),
              );
            }
            if (
              resource === "actions/workflows/ci.yml" ||
              resource === "actions/workflows/" + WORKFLOW_ID
            ) {
              return Response.json({
                id: WORKFLOW_ID,
                path: WORKFLOW_PATH,
                state: "active",
              });
            }
            if (resource === "actions/workflows/" + WORKFLOW_ID + "/runs") {
              return Response.json({ total_count: 0, workflow_runs: [] });
            }
            assert.fail("Unexpected provider fixture path " + url.pathname);
          }),
          trustedPath,
          scratch,
          stateRunner: stateGit,
        });
        const delivery = host.forTarget(
          TARGET_REPOSITORY,
          "fixture-target-token",
        )?.delivery;
        assert(delivery);
        const decision = await delivery.evaluate(subject, "advance");
        assert(stagedRef, JSON.stringify(decision));
        if (
          scenario.fault.startsWith("cooldown") || scenario.fault === "deadline"
        ) {
          assert(
            finalGuard,
            "the installation guard runs after the final provider read",
          );
        }

        // Read an independently composed journal on the same real Git ref. The
        // production host above bounded its own journal writes with the hard deadline.
        const store = new GitPrivateGateStore({
          remoteUrl: "file://" + journal,
          scratchDir: scratch + "/readback",
          runner: new DenoGitRunner(scratch),
        });
        const recorded = await store.read(stagedRef.split("/").at(-1)!);
        assert(recorded.ok && recorded.value.value, JSON.stringify(recorded));
        assert.equal(
          recorded.value.value.sends.length,
          scenario.issued,
          JSON.stringify(decision),
        );
        if (scenario.issued === 1) {
          assert.equal(recorded.value.value.sends[0].runId, null);
        } else {
          assert.deepEqual(recorded.value.value.abandoned, {
            passId: "fixture:" + index,
          });
        }
        assert.deepEqual(posts, scenario.issued === 0 ? [] : [stagedRef]);
        assert.equal(recordedLimit, scenario.fault === "cooldown-write-error");
        assert.deepEqual(decision, {
          kind: "waiting",
          reason: scenario.reason,
        });
      });
    }
  } finally {
    await Promise.all([target.close(), gate.close()]);
  }
});
