import assert from "node:assert/strict";
import { parse } from "@std/yaml";
import { runGatewayIncidentIntake } from "../ops/gateway-incident-intake.ts";
import {
  isLocalRepairIssue,
  issueAuthorAdmitted,
} from "../src/repair/issue-admission.ts";
import { makeIndexPage, makeIndexRow, T0 } from "./adapters/gateway/helpers.ts";

const BASE = "https://ai.ubq.fi";
const REPO = "https://api.github.com/repos/ubiquity/ai.ubq.fi";
const APP = "ubiquity-sentinel[bot]";
const RUN = "https://github.com/ubiquity-sentinel/sentinel/actions/runs/";
const ENDPOINT = BASE + "/v1/responses";
const TOKEN = "ghs_synthetic-issue-token";
const HEADER = "synthetic-gateway-header";
const KEY = btoa("x".repeat(32));
const PRIVATE = "synthetic-private-payload";

function fingerprint(n: number) {
  return n.toString(16).padStart(64, "0");
}

function row(n: number, capture = "first", count = 1) {
  const id = "provider-00000000-0000-4000-8000-" +
    n.toString(16).padStart(12, "0");
  return makeIndexRow({
    incident_id: id,
    fingerprint: fingerprint(n),
    error_type: "http_error",
    context: {
      message: "request body " + PRIVATE,
      sample: ["response body " + PRIVATE, "ciphertext " + PRIVATE],
      location: "private-location",
    },
    provenance: {
      endpoint: ENDPOINT,
      captured_at_ms: T0,
      captured_by: "private-captor",
    },
    evidence_ref: {
      ref: "artifact://sentinel/" + id + "/" + capture,
      digest: "d".repeat(64),
    },
    last_seen_at_ms: T0 + count,
    count,
  });
}

function issue(number: number, body = "", author = APP) {
  return {
    number,
    body,
    title: "existing issue",
    state: "open",
    labels: [] as string[],
    user: { login: author, type: author === APP ? "Bot" : "User" },
    repository_url: REPO,
    created_at: "2026-12-07T00:00:00Z",
    pull_request: undefined as object | undefined,
  };
}

function captureMarker(n: number) {
  return "<!-- sentinel:gateway-incident:v1 fingerprint=" + fingerprint(n) +
    " -->";
}

type Comment = {
  id: number;
  issue_url: string;
  body: string;
  user: { login: string; type: string };
};

// Run the launcher's real config, parsers, adapter and GitHub publication over
// wire responses. The test command grants neither network nor file writes.
function harness() {
  const issues: ReturnType<typeof issue>[] = [];
  const comments: Comment[] = [];
  const writes: {
    method: string;
    path: string;
    body: Record<string, unknown>;
  }[] = [];
  const cursors: (string | null)[] = [];
  const issuePages: number[] = [];
  const env: Record<string, string> = {
    GH_TOKEN: TOKEN,
    GITHUB_REPOSITORY: "ubiquity-sentinel/sentinel",
    GITHUB_RUN_ID: "42",
    RUNNER_TEMP: "/unused-synthetic-runner-temp",
    SENTINEL_GATEWAY_AUTH_JSON: JSON.stringify({ "x-monitor": HEADER }),
    SENTINEL_REPLAY_KEY_B64: KEY,
  };
  const state = {
    rows: [row(1)],
    index: (_cursor: string | null): Response =>
      Response.json(makeIndexPage(state.rows)),
    list: (page: number): Response =>
      Response.json(issues.slice((page - 1) * 100, page * 100)),
    failOnce: "" as "" | "create" | "comment" | "patch",
  };

  function respond(input: RequestInfo | URL, init?: RequestInit): Response {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    assert(!JSON.stringify([url.href, [...headers], init?.body]).includes(KEY));
    if (url.origin === BASE) {
      assert.equal(method, "GET");
      assert.equal(url.pathname, "/admin/sentinel/incidents");
      assert.equal(url.searchParams.get("limit"), "100");
      assert.equal(headers.get("x-monitor"), HEADER);
      assert(!headers.has("authorization"));
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      return state.index(cursor);
    }

    assert.equal(headers.get("authorization"), "Bearer " + TOKEN);
    assert(!headers.has("x-monitor"));
    assert(url.href.startsWith(REPO + "/issues"));
    const path = url.pathname.slice("/repos/ubiquity/ai.ubq.fi/issues".length);
    if (path === "" && method === "GET") {
      assert.equal(url.searchParams.get("creator"), APP);
      assert.equal(url.searchParams.get("state"), "open");
      assert.equal(url.searchParams.get("per_page"), "100");
      const page = Number(url.searchParams.get("page"));
      issuePages.push(page);
      return state.list(page);
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method !== "GET") writes.push({ method, path, body });
    if (path === "" && method === "POST") {
      assert.deepEqual(Object.keys(body).sort(), ["body", "title"]);
      const created = {
        ...issue(issues.length + 1, body.body),
        title: body.title,
      };
      issues.push(created);
      if (state.failOnce === "create") {
        state.failOnce = "";
        return new Response(PRIVATE, { status: 502 });
      }
      return Response.json(created, { status: 201 });
    }
    const number = Number(path.split("/")[1]);
    const target = issues.find((item) => item.number === number);
    assert(target);
    if (path === "/" + number && method === "GET") return Response.json(target);
    if (path === "/" + number && method === "PATCH") {
      if (state.failOnce === "patch") {
        state.failOnce = "";
        return new Response(PRIVATE, { status: 503 });
      }
      assert.deepEqual(Object.keys(body), ["body"]);
      target.body = body.body;
      return Response.json(target);
    }
    assert.equal(path, "/" + number + "/comments");
    const issueUrl = REPO + "/issues/" + number;
    if (method === "GET") {
      assert.equal(url.searchParams.get("per_page"), "100");
      const start = (Number(url.searchParams.get("page")) - 1) * 100;
      return Response.json(
        comments.filter((c) => c.issue_url === issueUrl).slice(
          start,
          start + 100,
        ),
      );
    }
    assert.equal(method, "POST");
    const saved = {
      id: comments.length + 1,
      issue_url: issueUrl,
      body: body.body,
      user: { login: APP, type: "Bot" },
    };
    comments.push(saved);
    if (state.failOnce === "comment") {
      state.failOnce = "";
      return new Response(PRIVATE, { status: 502 });
    }
    return Response.json(saved, { status: 201 });
  }

  const run = () =>
    runGatewayIncidentIntake(
      (name) => env[name],
      (url, init) => Promise.resolve(respond(url, init)),
    );
  return { state, issues, comments, writes, cursors, issuePages, env, run };
}

Deno.test("intake publishes one admissible issue per fingerprint with only structured index metadata", async () => {
  const h = harness();
  const latest = row(1, "latest", 7);
  h.state.index = (cursor) =>
    Response.json(
      cursor === null
        ? makeIndexPage([latest], "next")
        : makeIndexPage([row(1, "older", 2)]),
    );
  assert.deepEqual(await h.run(), { created: 1, commented: 0, deferred: 0 });
  assert.deepEqual(h.cursors, [null, "next"]);
  assert.deepEqual(h.issuePages, [1]);
  const [created] = h.issues;
  assert.equal(created.title, "Investigate http_error on " + ENDPOINT);
  assert.deepEqual(created.body.split("\n"), [
    captureMarker(1),
    "",
    "- incident_id: `" + latest.incident_id + "`",
    "- fingerprint: `" + fingerprint(1) + "`",
    "- severity: `P1`",
    "- error_type: `http_error`",
    "- endpoint: `" + ENDPOINT + "`",
    "- first_seen_at_ms: `" + T0 + "`",
    "- last_seen_at_ms: `" + (T0 + 7) + "`",
    "- count: `7`",
    "- failing_revision: `" + latest.failing_revision + "`",
    "- evidence_ref.ref: `artifact://sentinel/" + latest.incident_id +
    "/latest`",
    "- evidence_ref.digest: `" + "d".repeat(64) + "`",
    "- gateway_base_url: `" + BASE + "`",
    "- supervisor_run: " + RUN + "42",
  ]);
  assert(issueAuthorAdmitted({ author: created.user.login }));
  assert(isLocalRepairIssue(created));
  const published = JSON.stringify(h.writes);
  for (
    const excluded of [
      "sentinel:skip",
      "context",
      "message",
      "sample",
      PRIVATE,
      "private-location",
      "private-captor",
      HEADER,
      KEY,
      TOKEN,
    ]
  ) {
    assert(!published.includes(excluded));
  }
});

Deno.test("intake matches only an open App issue with the exact first-line marker", async () => {
  const h = harness();
  const marker = captureMarker(1);
  h.issues.push(
    issue(1, marker, "other-author"),
    { ...issue(2, marker), state: "closed" },
    { ...issue(3, marker), pull_request: {} },
    issue(4, "other first line\n" + marker),
    issue(5, marker + " "),
  );
  assert.deepEqual(await h.run(), { created: 1, commented: 0, deferred: 0 });
  assert.equal(h.issues[5].body.split("\n")[0], marker);
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
});

Deno.test("intake leaves the issue untouched when only count, time, digest or run changes", async () => {
  const h = harness();
  await h.run();
  const original = h.issues[0].body;
  h.env.GITHUB_RUN_ID = "43";
  const repeat = row(1, "first", 5);
  h.state.rows = [{
    ...repeat,
    evidence_ref: { ...repeat.evidence_ref as object, digest: "e".repeat(64) },
  }];
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  assert.equal(h.issues[0].body, original);
  assert.equal(h.writes.length, 1);
});

Deno.test("intake comments once on a new capture and appends changed metadata without disturbing owner edits", async () => {
  const h = harness();
  await h.run();
  const existing = h.issues[0];
  existing.body += "\n\nOwner investigation notes.";
  existing.title = "Owner title";
  existing.labels.push("investigating");
  const prior = existing.body;
  h.env.GITHUB_RUN_ID = "43";
  const update = row(1, "next", 9);
  h.state.rows = [update];
  const refLine = "- evidence_ref.ref: `artifact://sentinel/" +
    update.incident_id + "/next`";
  h.comments.push({
    id: 1,
    issue_url: REPO + "/issues/1",
    body: refLine,
    user: { login: "contributor", type: "User" },
  });
  assert.deepEqual(await h.run(), { created: 0, commented: 1, deferred: 0 });
  const owned = h.comments.filter((comment) => comment.user.login === APP);
  assert.deepEqual(owned.map((comment) => comment.body), [[
    refLine,
    "- count: `9`",
    "- last_seen_at_ms: `" + (T0 + 9) + "`",
    "- supervisor_run: " + RUN + "43",
  ].join("\n")]);
  assert.deepEqual(h.writes.map((w) => w.method + w.path), [
    "POST",
    "POST/1/comments",
    "PATCH/1",
  ]);
  assert(existing.body.startsWith(prior + "\n\n"));
  assert(existing.body.endsWith("- supervisor_run: " + RUN + "43"));
  for (const line of owned[0].body.split("\n")) {
    assert(existing.body.slice(prior.length).includes(line));
  }
  assert.equal(existing.title, "Owner title");
  assert.deepEqual(existing.labels, ["investigating"]);
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  assert.equal(h.writes.length, 3);
});

Deno.test("intake recovers a posted capture comment after a lost reply or failed body update", async () => {
  for (const failure of ["comment", "patch"] as const) {
    const h = harness();
    await h.run();
    const original = h.issues[0].body;
    h.state.rows = [row(1, "second", 2)];
    h.state.failOnce = failure;
    await assert.rejects(h.run, /GitHub issue request failed/);
    assert.equal(h.issues[0].body, original);
    h.env.GITHUB_RUN_ID = "44";
    assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
    assert.equal(h.comments.length, 1);
    assert(h.issues[0].body.includes("/second`"));
    assert.equal(h.writes.filter((w) => w.path === "/1/comments").length, 1);
    assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  }
});

Deno.test("intake reconciles a lost issue create reply by its fingerprint", async () => {
  const h = harness();
  h.state.failOnce = "create";
  await assert.rejects(h.run, /GitHub issue request failed/);
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  assert.equal(h.issues.length, 1);
  assert.equal(h.writes.length, 1);
});

Deno.test("intake rechecks that a listed issue is still open before commenting", async () => {
  const h = harness();
  await h.run();
  const listed = { ...h.issues[0] };
  h.issues[0].state = "closed";
  h.state.list = () => Response.json([listed]);
  h.state.rows = [row(1, "second", 2)];
  await assert.rejects(h.run, /marked GitHub issue changed/);
  assert.equal(h.comments.length, 0);
  assert.equal(h.writes.length, 1);
});

Deno.test("intake compares against the latest capture when an older ref becomes current again", async () => {
  const h = harness();
  await h.run();
  for (const [count, capture] of ["second", "third", "second"].entries()) {
    h.state.rows = [row(1, capture, count + 2)];
    assert.deepEqual(await h.run(), { created: 0, commented: 1, deferred: 0 });
  }
  assert.equal(h.comments.length, 3);
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
});

Deno.test("intake defers operations after eighteen creates plus comments and resumes the remainder", async () => {
  const h = harness();
  await h.run();
  h.state.rows = Array.from({ length: 21 }, (_, i) => row(i + 1, "second", 2));
  assert.deepEqual(await h.run(), { created: 17, commented: 1, deferred: 3 });
  assert.deepEqual(await h.run(), { created: 3, commented: 0, deferred: 0 });
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  assert.equal(h.issues.length, 21);
  assert.equal(h.comments.length, 1);
});

Deno.test("intake records nullable evidence and comments when the first capture becomes available", async () => {
  const h = harness();
  const missing = { ...row(1), evidence_ref: null, failing_revision: null };
  h.state.rows = [missing];
  await h.run();
  const original = h.issues[0].body;
  for (
    const field of [
      "evidence_ref.ref",
      "evidence_ref.digest",
      "failing_revision",
    ]
  ) {
    assert(original.includes("- " + field + ": null"));
  }
  h.state.rows = [row(1)];
  assert.deepEqual(await h.run(), { created: 0, commented: 1, deferred: 0 });
  h.state.rows = [missing];
  assert.deepEqual(await h.run(), { created: 0, commented: 0, deferred: 0 });
  assert(h.issues[0].body.startsWith(original));
});

Deno.test("intake rejects malformed, unsafe, incomplete or unavailable later index pages before publication", async () => {
  const invalid = "gateway index read failed (invalid)";
  const unsafe = "incident has non-publishable error or endpoint metadata";
  const cases: [() => Response, string][] = [
    [
      () =>
        Response.json(makeIndexPage([{ ...row(2), fingerprint: "invalid" }])),
      invalid,
    ],
    [() => Response.json(makeIndexPage([{ ...row(2), count: 0 }])), invalid],
    [
      () =>
        Response.json(
          makeIndexPage([{ ...row(2), error_type: "failure: " + PRIVATE }]),
        ),
      unsafe,
    ],
    [() =>
      Response.json(makeIndexPage([{
        ...row(2),
        provenance: {
          endpoint: ENDPOINT + "?token=" + PRIVATE,
          captured_at_ms: T0,
          captured_by: null,
        },
      }])), unsafe],
    [() =>
      Response.json(makeIndexPage([], null, {
        status: "incomplete",
        reason: PRIVATE,
        nextCursor: null,
      })), "gateway index coverage is incomplete"],
    [
      () => new Response(PRIVATE, { status: 503 }),
      "gateway index read failed (unavailable)",
    ],
  ];
  for (const [badPage, message] of cases) {
    const h = harness();
    h.state.index = (cursor) =>
      cursor === null
        ? Response.json(makeIndexPage([row(1)], "next"))
        : badPage();
    await assert.rejects(h.run, { message });
    assert.deepEqual(h.cursors, [null, "next"]);
    assert.deepEqual(h.issuePages, []);
    assert.deepEqual(h.writes, []);
  }
});

Deno.test("intake rejects a repeated cursor and a 33rd gateway page", async () => {
  for (const repeat of [true, false]) {
    const h = harness();
    h.state.index = () =>
      Response.json(
        makeIndexPage([row(1)], repeat ? "same" : String(h.cursors.length)),
      );
    await assert.rejects(h.run, repeat ? /repeated a cursor/ : /page bound/);
    assert.equal(h.cursors.length, repeat ? 2 : 32);
    assert.deepEqual(h.writes, []);
  }
});

Deno.test("intake proves open issue coverage through page eight before creating an issue", async () => {
  const h = harness();
  h.issues.push(...Array.from({ length: 800 }, (_, i) => issue(i + 1)));
  h.state.list = (page) =>
    Response.json(
      h.issues.slice((page - 1) * 100, page * 100),
      { headers: { link: '<https://api.github.com/unused>; rel="next"' } },
    );
  await assert.rejects(h.run, /page bound/);
  assert.deepEqual(h.issuePages, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(h.writes, []);
  h.state.list = (page) =>
    Response.json(h.issues.slice((page - 1) * 100, page * 100), {
      headers: {
        link: page === 8
          ? '<https://api.github.com/unused>; rel="prev"'
          : '<https://api.github.com/unused>; rel="next"',
      },
    });
  assert.deepEqual(await h.run(), { created: 1, commented: 0, deferred: 0 });
  assert.equal(h.issuePages.length, 16);
});

Deno.test("intake refuses invalid gateway credentials before reading either service", async () => {
  for (
    const name of ["SENTINEL_REPLAY_KEY_B64", "SENTINEL_GATEWAY_AUTH_JSON"]
  ) {
    const h = harness();
    h.env[name] = PRIVATE;
    await assert.rejects(
      h.run,
      (error) => error instanceof Error && !error.message.includes(PRIVATE),
    );
    assert.deepEqual(h.cursors, []);
    assert.deepEqual(h.issuePages, []);
  }
});

Deno.test("the supervisor repair job publishes incidents from the launcher with scoped permissions", async () => {
  const yaml = await Deno.readTextFile(".github/workflows/supervisor.yml");
  const workflow = parse(yaml, { schema: "core" }) as {
    jobs: { repair: { steps: Record<string, unknown>[] } };
  };
  const steps = workflow.jobs.repair.steps;
  const intake = steps.filter((s) =>
    s.name === "Publish unresolved gateway incidents"
  );
  assert.equal(intake.length, 1);
  const [step] = intake;
  const mint = steps.findIndex((s) => s.id === "app-token");
  const runtime = steps.findIndex((s) =>
    s.name === "Run selected Sentinel runtime"
  );
  assert(
    mint >= 0 && mint < steps.indexOf(step) && steps.indexOf(step) < runtime,
  );
  assert.equal(step["working-directory"], "launcher");
  assert.equal(step["timeout-minutes"], 5);
  assert.equal(step["continue-on-error"], true);
  assert.deepEqual(step.env, {
    GH_TOKEN: "${{ steps.app-token.outputs.token }}",
    SENTINEL_GATEWAY_AUTH_JSON: "${{ secrets.SENTINEL_GATEWAY_AUTH_JSON }}",
    SENTINEL_REPLAY_KEY_B64: "${{ secrets.SENTINEL_REPLAY_KEY_B64 }}",
  });
  const args = String(step.run).trim().split(/\s+/);
  assert.deepEqual(args.slice(0, 2), ["deno", "run"]);
  assert.equal(args.at(-1), "ops/gateway-incident-intake.ts");
  assert.deepEqual(
    new Set(args.slice(2, -1)),
    new Set([
      "--no-lock",
      "--no-prompt",
      "--allow-read",
      "--allow-net=api.github.com:443,ai.ubq.fi:443",
      "--allow-env=GH_TOKEN,GITHUB_REPOSITORY,GITHUB_RUN_ID,RUNNER_TEMP,SENTINEL_GATEWAY_AUTH_JSON,SENTINEL_REPLAY_KEY_B64",
    ]),
  );
});
