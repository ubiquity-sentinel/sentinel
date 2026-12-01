import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import {
  type PrivateGateBindingV1,
  privateGateKey,
  type PrivateGateReceiptV1,
  privateGateRef,
  privateGateRunUrl,
} from "../../src/contracts/private-gate.ts";
import type { FetchLikeV1 } from "../../src/github/http.ts";
import { createPrivateGateRestV1 } from "../../src/github/private-gate-rest.ts";

const sha = (n: string) => n.repeat(40) as GitSha;
const target = { id: 10, fullName: "example/target" };
const gate = { id: 11, fullName: "example/gate" };
const app = { id: 12, appId: 13, login: "fixture[bot]" };
const head = sha("1");
const pull = 7;
const workflowId = 39;
const workflow = ".github/workflows/ci.yml";
const run = { id: 51, runNumber: 2, attempt: 1 };
const marker = "<!-- sentinel-private-gate:v1:" + target.id + ":" + pull + ":" +
  head + " -->";
const scope = "/repos/" + target.fullName;
const list = "/issues/" + pull + "/comments";
const commentPath = (id: number) => "/issues/comments/" + id;

async function receipt(): Promise<PrivateGateReceiptV1> {
  const binding: PrivateGateBindingV1 = {
    target,
    gate,
    workflowId,
    workflowPath: workflow,
    workflowBlob: sha("2"),
    event: "workflow_dispatch",
    expectedJobs: ["validate"],
    tree: sha("3"),
    base: sha("4"),
    baseRef: "development",
    head,
    headRef: "fixture",
    pullNumber: pull,
    issueNumber: 8,
    taskDigest: "ab".repeat(32),
    workId: "issue-fixture",
  };
  const key = await privateGateKey(binding);
  const request = {
    version: 1 as const,
    binding,
    key,
    ref: privateGateRef(key),
    commit: sha("5"),
  };
  return {
    version: 1,
    request,
    run,
    outcome: "passed",
    jobs: [{ id: 52, name: "validate", runnerId: 3, conclusion: "success" }],
    url: privateGateRunUrl(request, run),
  };
}

function comment(
  id: number,
  body: string,
  author = { id: app.id, login: app.login, type: "Bot" },
) {
  return {
    id,
    body,
    user: author,
    performed_via_github_app: { id: app.appId },
    issue_url: "https://api.github.com" + scope + "/issues/" + pull,
  };
}

async function rig(options: { merged?: boolean } = {}) {
  const saved = await receipt();
  const comments = new Map<number, ReturnType<typeof comment>>();
  const calls: { method: string; path: string }[] = [];
  let createId = 90;
  let loseCreate = false;
  let omitList = false;
  let oldPagination = false;
  const repo = (r: typeof target) => ({
    id: r.id,
    full_name: r.fullName,
    private: true,
    visibility: "private",
  });
  const fetch: FetchLikeV1 = (address, init) => {
    const url = new URL(address);
    assert.equal(url.origin, "https://api.github.com");
    const isTarget = url.pathname.startsWith(scope);
    const root = isTarget ? scope : "/repos/" + gate.fullName;
    assert(url.pathname.startsWith(root));
    const path = url.pathname.slice(root.length);
    const method = init?.method ?? "GET";
    calls.push({ method, path });
    const reply = (value: unknown, status = 200, headers?: HeadersInit) =>
      Promise.resolve(Response.json(value, { status, headers }));
    if (path === "") return reply(repo(isTarget ? target : gate));
    if (path === "/actions/workflows/" + workflowId) {
      return options.merged
        ? reply({}, 404)
        : reply({ id: workflowId, path: workflow, state: "active" });
    }
    if (path === "/pulls/" + pull) {
      return reply({
        number: pull,
        draft: false,
        state: options.merged ? "closed" : "open",
        merged: options.merged === true,
        base: {
          ref: saved.request.binding.baseRef,
          sha: saved.request.binding.base,
          repo: repo(target),
        },
        head: {
          ref: saved.request.binding.headRef,
          sha: saved.request.binding.head,
          repo: repo(target),
        },
      });
    }
    if (path === "/actions/runs/" + run.id) {
      return reply({
        id: run.id,
        run_number: run.runNumber,
        run_attempt: run.attempt,
        workflow_id: workflowId,
        path: workflow,
        head_commit: { id: saved.request.commit },
        head_sha: saved.request.commit,
        head_branch: saved.request.ref,
        repository: repo(gate),
        head_repository: repo(gate),
        status: "completed",
        conclusion: "success",
        event: "workflow_dispatch",
        created_at: "2026-01-01T00:00:00Z",
      });
    }
    if (path === list && method === "GET") {
      if (omitList) {
        omitList = false;
        return reply([]);
      }
      const ranked = [...comments.values()].sort((a, b) => b.id - a.id);
      if (oldPagination && url.searchParams.get("page") === "1") {
        return reply(ranked.slice(0, 1), 200, {
          link: '<https://ignored.invalid/next>; rel="next"',
        });
      }
      return reply(oldPagination ? ranked.slice(1) : ranked);
    }
    if (path === list && method === "POST") {
      const { body } = JSON.parse(init?.body ?? "{}");
      const row = comment(createId++, body);
      comments.set(row.id, row);
      if (loseCreate) {
        loseCreate = false;
        throw new Error("fixture loses the reply after comment creation");
      }
      return reply(row, 201);
    }
    if (path.startsWith("/issues/comments/")) {
      const id = Number(path.slice("/issues/comments/".length));
      const found = comments.get(id);
      if (!found) return reply({}, 404);
      if (method === "PATCH") {
        const row = { ...found, body: JSON.parse(init?.body ?? "{}").body };
        comments.set(id, row);
        return reply(row);
      }
      if (method === "DELETE") {
        comments.delete(id);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return reply(found);
    }
    assert.fail("unexpected comment request " + path);
  };
  const remote = createPrivateGateRestV1({
    appAuthor: app,
    fetch,
    tokenFor: (repository) =>
      repository.id === target.id ? "target-fixture" : "gate-fixture",
  });
  return {
    calls,
    comments,
    publish: () => remote.publishComment(saved),
    paginate: () => {
      oldPagination = true;
    },
    loseNextCreate: () => {
      loseCreate = true;
    },
    hideNextList: () => {
      omitList = true;
    },
  };
}

Deno.test("private gate records verdict comments without owning their prior bodies", async (t) => {
  await t.step(
    "edits the lowest App marker across pages and retains other comments",
    async () => {
      const fixture = await rig();
      const foreign = comment(20, marker + "\nforeign body", {
        id: 93,
        login: "other",
        type: "User",
      });
      const unrelated = comment(
        24,
        marker.replace(head, sha("9")) + "\nother head",
      );
      fixture.comments.set(20, foreign);
      fixture.comments.set(24, unrelated);
      fixture.comments.set(31, comment(31, marker + "\nmutable old body"));
      fixture.comments.set(42, comment(42, marker + "\nanother older body"));
      fixture.paginate();
      assert.equal((await fixture.publish()).ok, true);
      assert(
        fixture.comments.get(31)?.body.includes(
          "Sentinel private CI gate passed",
        ),
      );
      assert.equal(
        fixture.comments.get(42)?.body,
        marker + "\nanother older body",
      );
      assert.equal(fixture.comments.get(20), foreign);
      assert.equal(fixture.comments.get(24), unrelated);
      assert.deepEqual(
        fixture.calls.filter(({ method }) => method !== "GET"),
        [{ method: "PATCH", path: commentPath(31) }],
      );
    },
  );

  await t.step(
    "lost creates can leave cosmetic duplicates without deletion",
    async () => {
      const fixture = await rig();
      fixture.loseNextCreate();
      assert.equal((await fixture.publish()).ok, false);
      fixture.hideNextList();
      assert.equal((await fixture.publish()).ok, true);
      assert.deepEqual([...fixture.comments.keys()], [90, 91]);
      assert.equal((await fixture.publish()).ok, true);
      assert.deepEqual([...fixture.comments.keys()], [90, 91]);
      assert(fixture.calls.every(({ method }) => method !== "DELETE"));
    },
  );

  await t.step(
    "a saved verdict can be written after its pull has landed",
    async () => {
      const fixture = await rig({ merged: true });
      assert.equal((await fixture.publish()).ok, true);
      assert.equal(fixture.comments.size, 1);
      assert(
        fixture.calls.every(({ path }) =>
          !path.startsWith("/actions/") && !path.startsWith("/pulls/")
        ),
      );
    },
  );
});
