import assert from "node:assert/strict";
import { asGitSha } from "../../src/contracts/brands.ts";
import { HOSTED_CONTROLLER_PROFILES } from "../../src/contracts/hosted-controller-deployment.ts";
import {
  portError,
  portOk,
  type PortResultV1,
} from "../../src/contracts/ports.ts";
import { readPrivateGateEnrollmentV1 } from "../../src/contracts/private-gate-enrollment.ts";
import type {
  PrivateGateDecisionV1,
  PrivateGateEnrollmentV1,
  PrivateGateExecutionBindingV1,
  PrivateGateSendV1,
  PrivateGateStateV1,
  PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import {
  fetchHttpTransport,
  type HttpTransportV1,
} from "../../src/github/http.ts";
import { SENTINEL_APP_SLUG } from "../../src/host/hosted-app-grant.ts";
import { createPrivateGateHostV1 } from "../../src/host/private-gate-host.ts";
import { ADMITTED_ISSUE_OWNER } from "../../src/repair/issue-admission.ts";
import {
  OPERATION_MARGIN_MS,
  REVIEW_BOUND_MS,
} from "../../src/repair/loop-bounds.ts";
import {
  GitPrivateGateStore,
  PRIVATE_GATE_STATE_REF,
} from "../../src/state/private-gate-store.ts";
import { DenoGitRunner, type GitRunnerV1 } from "../../src/state/state-git.ts";
import {
  fixtureGit,
  targetRepo,
  WORKFLOW_PATH,
} from "../host/backup-ci-test-repo.ts";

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
const RECOVERY_WRITE_WINDOW_MS = 10_000;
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

export type HostedGateTransportFault =
  | "staged-ref"
  | "pull"
  | "admission"
  | "default-tip"
  | "cooldown"
  | "cooldown-read-error"
  | "deadline"
  | "lost-reply"
  | "cooldown-write-error"
  | "ambiguous-intent"
  | "recovery-deadline";

interface HostedGateTransportObservation {
  decision: PrivateGateDecisionV1 | null;
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>;
  ownerKey: string | null;
  postRefs: string[];
  stagedRef: string;
  passId: string;
  finalGuard: boolean;
  recordedLimit: boolean;
  dispatchPreflight: boolean;
  lostIntentReadback: boolean;
  originalSend?: PrivateGateSendV1;
  settlement?: PortResultV1<readonly string[]>;
  finalReadTimeout?: number;
}

/** Exercise the real hosted controller with local Git and a scripted fetch. */
export async function withHostedGateTransportFixture<T>(
  use: (
    run: (
      fault: HostedGateTransportFault,
    ) => Promise<HostedGateTransportObservation>,
  ) => Promise<T>,
): Promise<T> {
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

    let invocation = 0;
    return await use(async (fault) => {
      const index = invocation++;
      const subject: PrivateGateSubjectV1 = {
        workId: "fixture-" + fault,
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
      const recoveryFault = fault === "recovery-deadline";
      const sweepDeadline = NOW + OPERATION_MARGIN_MS +
        RECOVERY_WRITE_WINDOW_MS;
      const deadline = recoveryFault
        ? sweepDeadline + OPERATION_MARGIN_MS
        : NOW + OPERATION_MARGIN_MS + 60_000;
      let now = recoveryFault ? NOW - REVIEW_BOUND_MS : NOW;
      let recovering = false;
      let stagedRef: string | undefined;
      let nativePullRead = false;
      let finalDefaultRead = false;
      let finalGuard = false;
      let recordedLimit = false;
      let finalReadTimeout: number | undefined;
      let loseReadback = false;
      let lostIntentReadback = false;
      let pushes = 0;
      const posts: string[] = [];
      const store = new GitPrivateGateStore({
        remoteUrl: "file://" + journal,
        scratchDir: scratch + "/readback",
        runner: new DenoGitRunner(scratch),
      });
      const stateRunner: GitRunnerV1 = {
        async runGit(args, options) {
          if (loseReadback && args[0] === "ls-remote") {
            loseReadback = false;
            lostIntentReadback = true;
            return { ok: false, code: 1, stdout: "", stderr: "" };
          }
          const result = await stateGit.runGit(args, options);
          if (
            fault === "ambiguous-intent" && args[0] === "push" && ++pushes === 2
          ) {
            assert(
              result.ok,
              "the intent push must apply before readback fails",
            );
            loseReadback = true;
          }
          return result;
        },
      };
      const trackFinalRead =
        (transport: HttpTransportV1): HttpTransportV1 => (request) => {
          if (
            recovering && request.url.endsWith("/git/ref/heads/" + GATE_DEFAULT)
          ) {
            finalReadTimeout = request.deadlineMs;
          }
          return transport(request);
        };

      const hostOptions = {
        profile: PROFILE,
        registry,
        mode: "advance",
        gateToken: () => "fixture-gate-token",
        clock: { now: () => now },
        deadline,
        cooldownGate: {
          beforeRequest(scope) {
            if (finalDefaultRead && !finalGuard) {
              assert.equal(scope, PROFILE.selfInstallationId);
              finalGuard = true;
              if (fault === "cooldown") {
                return Promise.resolve(
                  portError("rate_limited", "fixture cooldown"),
                );
              }
              if (fault === "cooldown-read-error") {
                return Promise.reject(
                  new Error("fixture cooldown read failed"),
                );
              }
              if (fault === "deadline") {
                now = deadline - OPERATION_MARGIN_MS;
              }
            }
            return Promise.resolve(portOk(undefined));
          },
          recordRateLimit() {
            recordedLimit = true;
            return fault === "cooldown-write-error"
              ? Promise.reject(new Error("fixture cooldown write failed"))
              : Promise.resolve(portOk(undefined));
          },
        },
        http: trackFinalRead(fetchHttpTransport(async (address, init) => {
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
            if (fault === "cooldown-write-error") {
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
                draft: fault === "pull",
              });
            }
            return Response.json(pull);
          }
          if (resource === "issues/" + ISSUE) {
            return Response.json(
              nativePullRead && fault === "admission"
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
            if (recovering) {
              const pending = await store.read(stagedRef!.split("/").at(-1)!);
              assert(pending.ok && pending.value.value?.sends.length === 2);
              now = sweepDeadline - OPERATION_MARGIN_MS;
            }
            return Response.json(refWire(
              GATE_DEFAULT,
              fault === "default-tip" ? head : gateDefault,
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
              refWire(ref, fault === "staged-ref" ? head : commit),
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
          if (resource === "actions/runs") {
            return Response.json({ total_count: 0, workflow_runs: [] });
          }
          assert.fail("Unexpected provider fixture path " + url.pathname);
        })),
        trustedPath,
        scratch,
        stateRunner,
      } satisfies Omit<Parameters<typeof createPrivateGateHostV1>[0], "pass">;
      const deliveryFor = (id: string) => {
        const host = createPrivateGateHostV1({
          ...hostOptions,
          pass: { id, startedAt: now },
        });
        return host.forTarget(
          TARGET_REPOSITORY,
          "fixture-target-token",
        )?.delivery;
      };
      const passId = "fixture:" + index;
      const delivery = deliveryFor(passId);
      assert(delivery);
      let decision: PrivateGateDecisionV1 | null = await delivery.evaluate(
        subject,
        "advance",
      );
      let originalSend: PrivateGateSendV1 | undefined;
      let settlement: PortResultV1<readonly string[]> | undefined;
      if (recoveryFault) {
        assert(stagedRef);
        const initial = await store.read(stagedRef.split("/").at(-1)!);
        assert(initial.ok && initial.value.value?.sends.length === 1);
        originalSend = initial.value.value.sends[0];
        assert.equal(originalSend.runId, null);
        assert.deepEqual(posts.splice(0), [stagedRef]);
        now = NOW;
        recovering = true;
        finalDefaultRead = finalGuard = false;
        const next = deliveryFor(passId + ":recovery");
        assert(next?.settleTarget);
        settlement = await next.settleTarget({
          deadline: sweepDeadline,
          recoverySubject: () => Promise.resolve(subject),
        });
        decision = null;
      }
      let key = stagedRef?.split("/").at(-1);
      if (fault === "ambiguous-intent") {
        const row = await fixtureGit(journal, [
          "ls-tree",
          "-r",
          "--name-only",
          PRIVATE_GATE_STATE_REF,
          "v1/requests",
        ]);
        key = /^v1\/requests\/([a-f0-9]{64})\.json$/.exec(row)?.[1];
      }
      assert(key, JSON.stringify(decision));
      const recorded = await store.read(key);
      assert(recorded.ok && recorded.value.value, JSON.stringify(recorded));
      const owner = await store.readCandidate(TARGET.id, BASE_REF);
      assert(owner.ok, JSON.stringify(owner));
      return {
        decision,
        state: recorded.value.value,
        ownerKey: owner.value.value?.request.key ?? null,
        postRefs: posts,
        stagedRef: recorded.value.value.request.ref,
        passId,
        finalGuard,
        recordedLimit,
        dispatchPreflight: nativePullRead,
        lostIntentReadback,
        originalSend,
        settlement,
        finalReadTimeout,
      };
    });
  } finally {
    await Promise.all([target.close(), gate.close()]);
  }
}

export function assertGateDispatchCleanup(
  result: HostedGateTransportObservation,
  fault: "ambiguous-intent" | "recovery-deadline",
) {
  assert.deepEqual(result.postRefs, []);
  assert.equal(result.ownerKey, null);
  if (fault === "ambiguous-intent") {
    assert(result.lostIntentReadback);
    assert.equal(result.dispatchPreflight, false);
    assert.deepEqual(result.state.sends, []);
    assert.deepEqual(result.state.abandoned, { passId: result.passId });
  } else {
    assert(result.finalGuard);
    assert.equal(result.finalReadTimeout, RECOVERY_WRITE_WINDOW_MS);
    assert.deepEqual(result.settlement, portOk([]));
    assert(result.originalSend);
    assert.deepEqual(result.state.sends, [result.originalSend]);
    assert.equal(result.state.unproven?.reason, "dispatch_unobservable");
  }
}
