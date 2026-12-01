import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateEnrollmentV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  privateGateRef,
  type PrivateGateRunV1,
} from "../../src/contracts/private-gate.ts";
import type { FetchLikeV1 } from "../../src/github/http.ts";
import { createPrivateGateRestV1 } from "../../src/github/private-gate-rest.ts";
import { checkHistoricalGateSettlement } from "../fixtures/private-gate-liveness.ts";

const sha = (digit: string) => digit.repeat(40) as GitSha;
const base = sha("1");
const head = sha("2");
const tree = sha("3");
const staged = sha("4");
const blob = sha("5");
const githubTree = sha("6");
const workflowsTree = sha("7");
const workflowId = 18;
const target = { id: 31, fullName: "example/source" };
const gate = { id: 32, fullName: "example/gate" };
const app = { id: 33, login: "fixture[bot]", appId: 34 };
const started = "2026-01-01T00:00:00Z";
const completed = "2026-01-01T00:02:00Z";
const first = { id: 70, runNumber: 10, attempt: 2 };
const acknowledged = { id: 71, runNumber: 11, attempt: 1 };
const enrollment: PrivateGateEnrollmentV1 = {
  target,
  gate,
  workflowPath: ".github/workflows/prior.yml",
  workflowBlob: blob,
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  expectedJobs: ["validate"],
  ciPaths: [],
};

const scenarios = [
  { kind: "candidate", registration: "inactive", outcome: "passed" },
  { kind: "base", registration: "missing", outcome: "failed" },
] as const;

Deno.test("private gate drains using only authenticated run identities", async (t) => {
  for (
    const scenario of [
      "contradicted listing",
      "direct read unavailable",
      "malformed direct read",
      "exact attempt unavailable",
      "acknowledgement for another ref",
      "acknowledgement for a fork head",
    ] as const
  ) {
    await t.step(scenario, () => checkHistoricalGateSettlement(scenario));
  }
});

Deno.test("private gate settles stored attempts after their workflow registration is inactive or missing", async (t) => {
  for (const scenario of scenarios) {
    await t.step(
      scenario.kind + " with " + scenario.registration + " workflow",
      async () => {
        const shared = {
          target,
          gate,
          workflowId,
          workflowPath: enrollment.workflowPath,
          workflowBlob: blob,
          expectedJobs: ["validate"],
          event: "workflow_dispatch" as const,
          tree,
          base,
          baseRef: "development",
        };
        const binding: PrivateGateExecutionBindingV1 =
          scenario.kind === "candidate"
            ? {
              ...shared,
              workId: "fixture-work",
              pullNumber: 17,
              issueNumber: 12,
              taskDigest: "ab".repeat(32),
              head,
              headRef: "retired/repair",
            }
            : { ...shared, kind: "base" };
        const key = await privateGateKey(binding);
        const request = {
          version: 1 as const,
          binding,
          key,
          ref: privateGateRef(key),
          commit: staged,
        };
        const calls: Array<{ method: string; path: string }> = [];
        const repo = (identity: typeof gate) => ({
          id: identity.id,
          full_name: identity.fullName,
          private: true,
          visibility: "private",
        });
        const conclusion = scenario.outcome === "passed"
          ? "success"
          : "failure";
        const runWire = (run: PrivateGateRunV1) => ({
          id: run.id,
          run_number: run.runNumber,
          run_attempt: run.attempt,
          created_at: started,
          status: "completed",
          conclusion,
          repository: repo(gate),
          head_repository: repo(gate),
          workflow_id: workflowId,
          path: enrollment.workflowPath,
          event: "workflow_dispatch",
          head_branch: request.ref,
          head_sha: staged,
          head_commit: { id: staged },
        });
        const namespace = (owner: typeof gate) => "/repos/" + owner.fullName;
        const response = (body: unknown) =>
          Promise.resolve(Response.json(body));
        const missing = () =>
          Promise.resolve(Response.json({}, { status: 404 }));
        const fetch: FetchLikeV1 = (address, init) => {
          const url = new URL(address);
          assert.equal(url.origin, "https://api.github.com");
          const isTarget = url.pathname.startsWith(namespace(target));
          const resource = url.pathname.slice(
            namespace(isTarget ? target : gate).length,
          );
          const method = init?.method ?? "GET";
          const headers = new Headers(init?.headers);
          assert.equal(
            headers.get("authorization"),
            isTarget ? "Bearer fixture-target" : "Bearer fixture-gate",
          );
          calls.push({ method, path: resource });
          if (resource === "") return response(repo(isTarget ? target : gate));
          if (resource === "/git/commits/" + (isTarget ? base : staged)) {
            return response({
              sha: isTarget ? base : staged,
              tree: { sha: tree },
              parents: [],
            });
          }
          if (resource.startsWith("/git/trees/")) {
            const sha = resource.slice("/git/trees/".length);
            const entry = sha === tree
              ? {
                path: ".github",
                type: "tree",
                mode: "040000",
                sha: githubTree,
              }
              : sha === githubTree
              ? {
                path: "workflows",
                type: "tree",
                mode: "040000",
                sha: workflowsTree,
              }
              : { path: "prior.yml", type: "blob", mode: "100644", sha: blob };
            return response({ sha, tree: [entry], truncated: false });
          }
          if (resource === "/actions/runs") {
            assert.equal(url.searchParams.get("branch"), request.ref);
            assert.equal(url.searchParams.get("event"), "workflow_dispatch");
            const earlier = runWire(first);
            if (url.searchParams.get("page") === "2") {
              return response({ total_count: 3, workflow_runs: [earlier] });
            }
            const unrelated = {
              ...earlier,
              id: 72,
              workflow_id: workflowId + 1,
              path: ".github/workflows/replacement.yml",
            };
            return Promise.resolve(Response.json(
              {
                total_count: 3,
                workflow_runs: [runWire(acknowledged), unrelated],
              },
              {
                headers: { link: '<https://ignored.invalid/next>; rel="next"' },
              },
            ));
          }
          const firstPath = "/actions/runs/" + first.id;
          if (resource === "/actions/runs/" + acknowledged.id) {
            return response(runWire(acknowledged));
          }
          const attempt = firstPath + "/attempts/" + first.attempt;
          if (resource === firstPath || resource === attempt) {
            return response(runWire(first));
          }
          if (resource === attempt + "/jobs") {
            return response({
              total_count: 1,
              jobs: [{
                id: 100,
                name: "validate",
                run_id: first.id,
                run_attempt: first.attempt,
                head_branch: request.ref,
                head_sha: staged,
                status: "completed",
                conclusion,
                runner_id: 11,
                started_at: started,
                completed_at: completed,
                steps: [{
                  name: "Validate",
                  status: "completed",
                  conclusion,
                  started_at: started,
                  completed_at: completed,
                }],
              }],
            });
          }
          if (
            scenario.registration === "inactive" &&
            ["/actions/workflows/" + workflowId, "/actions/workflows/prior.yml"]
              .includes(resource)
          ) {
            return response({
              id: workflowId,
              path: enrollment.workflowPath,
              state: "disabled_manually",
            });
          }
          return missing();
        };
        const remote = createPrivateGateRestV1({
          fetch,
          tokenFor: (repo) =>
            repo.id === target.id ? "fixture-target" : "fixture-gate",
          appAuthor: app,
        });
        assert.deepEqual(
          await remote.readRun(request, acknowledged.id),
          portOk(acknowledged),
        );
        assert.deepEqual(
          await remote.listRuns(request),
          portOk([first, acknowledged]),
        );
        const result = await remote.verify(request, first);
        assert(
          result.kind === "passed" || result.kind === "failed",
          JSON.stringify(result),
        );
        assert.equal(result.kind, scenario.outcome);
        assert.deepEqual(result.receipt.request, request);
        assert.deepEqual(result.receipt.run, first);
        assert(
          !calls.some(({ path }) =>
            path.startsWith("/actions/workflows/") || path.startsWith("/pulls/")
          ),
        );
        assert.equal(
          calls.filter(({ path }) => path === "/actions/runs").length,
          2,
        );

        // The same history supplies no permission to stage or pay for a new run.
        assert.equal((await remote.checkEnrollment(enrollment)).ok, false);
        assert.equal((await remote.stageState(request)).ok, false);
        const dispatch = await remote.dispatch(
          request,
          () => assert.fail("inactive or missing workflow reached admission"),
          { branch: "bootstrap", commit: sha("8") },
        );
        assert(!dispatch.ok && dispatch.notSent === true);
        assert(calls.every(({ method }) => method === "GET"));
      },
    );
  }
});
