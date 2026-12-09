import assert from "node:assert/strict";
import { isLocalRepairIssue } from "../../src/repair/issue-admission.ts";
import { publishDailyGatewayIssues } from "../../ops/daily-gateway-issues.ts";
import {
  InvalidReplayReport,
  parseReplayReport,
} from "../../ops/daily-gateway-replay-report.ts";
import {
  collectDailyGatewayHandoff,
  DAILY_GATEWAY_COUNT_KEYS,
} from "../../ops/daily-gateway-scan.ts";

const REPOSITORY = "https://api.github.com/repos/ubiquity/ai.ubq.fi";
const APP = "ubiquity-sentinel[bot]";
const RELEASE = "a".repeat(40);
const PREVIOUS = "b".repeat(40);
const WINDOW_MS = 48 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 23);
const ACTIONS = { repository: "ubiquity-sentinel/sentinel", runId: "1234" };

function report(release = RELEASE, start = START) {
  return {
    version: 1,
    window: { start_ms: start, end_ms: start + WINDOW_MS },
    release_sha: release,
    coverage: "complete",
    counts: {
      ...Object.fromEntries(DAILY_GATEWAY_COUNT_KEYS.map((key) => [key, 0])),
      observed_requests: 20,
      gateway_5xx: 6,
      unexpected_upstream_stream_end: 3,
    },
    dispositions: {
      repair_candidate: 9,
      gateway_fault_unconfirmed: 0,
      upstream_provider: 11,
      client_or_auth: 0,
      cancelled: 0,
      prior_release: 0,
      unclassified: 0,
    },
    findings: [
      {
        kind: "gateway_5xx",
        route: "responses",
        count: 6,
        release_sha: release,
      },
      {
        kind: "unexpected_upstream_stream_end",
        route: "chat.completions",
        count: 3,
        release_sha: release,
      },
    ],
  };
}

function issue(
  number: number,
  body = "",
  state: "open" | "closed" = "open",
  author = APP,
) {
  return {
    number,
    body,
    state,
    title: "fixture",
    labels: [] as { name: string }[],
    repository_url: REPOSITORY,
    created_at: "2026-11-24T04:20:00Z",
    user: { login: author, type: author === APP ? "Bot" : "User" },
  };
}

function marker(release: string) {
  return "<!-- sentinel:daily-gateway-failure:v1 kind=gateway_5xx route=responses release=" +
    release + " -->";
}

function fake(options: {
  listing?: (page: number) => unknown;
  scope?: unknown;
  ambiguous?: boolean;
  ambiguousAt?: number;
} = {}) {
  const calls: {
    method: string;
    path: string;
    body?: Record<string, unknown>;
  }[] = [];
  const opened: ReturnType<typeof issue>[] = [];
  return {
    calls,
    opened,
    request(
      method: string,
      path: string,
      body?: Record<string, unknown>,
    ) {
      calls.push({ method, path, body });
      if (path === "/installation/repositories?per_page=2") {
        assert.equal(method, "GET");
        return Promise.resolve(
          options.scope ?? {
            total_count: 1,
            repositories: [{
              full_name: "ubiquity/ai.ubq.fi",
              private: false,
              has_issues: true,
            }],
          },
        );
      }
      if (method === "PATCH") {
        const existing = opened.find((item) =>
          path === "/repos/ubiquity/ai.ubq.fi/issues/" + item.number
        );
        assert(existing);
        Object.assign(existing, body);
        return Promise.resolve(existing);
      }
      if (method === "POST" && path.endsWith("/labels")) {
        const existing = opened.find((item) =>
          path === "/repos/ubiquity/ai.ubq.fi/issues/" + item.number + "/labels"
        );
        assert(existing && Array.isArray(body?.labels));
        existing.labels.push(...body.labels.map((name) => ({ name })));
        return Promise.resolve(existing.labels);
      }
      if (method === "POST") {
        assert.equal(path, "/repos/ubiquity/ai.ubq.fi/issues");
        assert.equal(typeof body?.body, "string");
        assert.equal(typeof body?.title, "string");
        if (
          options.ambiguous ||
          options.ambiguousAt ===
            calls.filter((call) => call.method === "POST").length
        ) return Promise.resolve(null);
        const openedIssue = {
          ...issue(880 + opened.length, String(body?.body)),
          title: String(body?.title),
          labels: Array.isArray(body?.labels)
            ? body.labels.map((name) => ({ name }))
            : [],
        };
        opened.push(openedIssue);
        return Promise.resolve(openedIssue);
      }
      const url = new URL("https://api.github.com" + path);
      assert.equal(url.pathname, "/repos/ubiquity/ai.ubq.fi/issues");
      if (url.searchParams.get("state") === "open") {
        assert.equal(url.searchParams.get("creator"), APP);
        assert.equal(url.searchParams.get("direction"), "asc");
        return Promise.resolve(opened.filter((item) => item.state === "open"));
      }
      assert.equal(url.searchParams.get("state"), "all");
      assert.equal(url.searchParams.get("creator"), APP);
      return Promise.resolve(
        options.listing?.(Number(url.searchParams.get("page"))) ??
          [...opened],
      );
    },
  };
}

type ReplayResultFixture = {
  capture_id: string;
  verdict:
    | "reproduced"
    | "not_reproduced"
    | "unavailable"
    | "expired"
    | "unsupported";
  class: string;
  release_sha: string;
  route: string;
};

function replayReport(results: ReplayResultFixture[]) {
  const count = (verdict: ReplayResultFixture["verdict"]) =>
    results.filter((result) => result.verdict === verdict).length;
  return {
    version: 2,
    window: { start_ms: START, end_ms: START + WINDOW_MS },
    key_status: "ready",
    scanned: results.length,
    replayable: results.length,
    replayed: results.length,
    skipped_judged: 0,
    counts: {
      reproduced: count("reproduced"),
      not_reproduced: count("not_reproduced"),
      unavailable: count("unavailable"),
      expired: count("expired"),
      unsupported: count("unsupported"),
    },
    non_replayable: {},
    non_replayable_sample: [],
    results,
    consumer_sha256: "c".repeat(64),
  };
}

Deno.test("daily writer publishes both fixed findings and suppresses a repeated observation", async () => {
  const gh = fake();
  const first = await publishDailyGatewayIssues(report(), ACTIONS, gh.request);
  assert.deepEqual(first, {
    status: "published",
    created: [880, 881],
    existing: 0,
    deferred: 0,
  });
  assert.equal(gh.opened.length, 2);
  assert.equal(
    gh.opened[0].title,
    "Investigate recurring gateway server errors on responses",
  );
  assert.match(gh.opened[0].body, /recorded 6 occurrences/);
  assert.match(
    gh.opened[0].body,
    /using synthetic input and mocked upstream behavior/,
  );
  assert.match(
    gh.opened[0].body,
    /https:\/\/github.com\/ubiquity-sentinel\/sentinel\/actions\/runs\/1234/,
  );
  assert(!gh.opened[0].body.includes("sentinel:review-followup"));
  gh.opened[0].state = "closed";
  const retry = await publishDailyGatewayIssues(report(), ACTIONS, gh.request);
  assert.deepEqual(retry, {
    status: "unchanged",
    created: [],
    existing: 2,
    deferred: 0,
  });
  const sameObservation = await publishDailyGatewayIssues(report(), {
    ...ACTIONS,
    runId: "1235",
  }, gh.request);
  assert.equal(sameObservation.status, "unchanged");
  assert.equal(gh.calls.filter((call) => call.method === "POST").length, 2);
});

Deno.test("daily writer suppresses an open incident or a closed same-release signature", async () => {
  for (
    const prior of [
      issue(77, marker(PREVIOUS)),
      issue(77, marker(RELEASE), "closed"),
    ]
  ) {
    const gh = fake({ listing: () => [prior] });
    const data = report();
    data.findings.pop();
    data.dispositions.repair_candidate -= 3;
    data.dispositions.upstream_provider += 3;
    const result = await publishDailyGatewayIssues(data, ACTIONS, gh.request);
    assert.deepEqual(result, {
      status: "unchanged",
      created: [],
      existing: 1,
      deferred: 0,
    });
    assert.equal(gh.opened.length, 0);
  }
  const prior = issue(77, marker(PREVIOUS), "closed");
  const spoof = issue(76, marker(RELEASE), "open", "external-author");
  const gh = fake({ listing: () => [prior, spoof] });
  const result = await publishDailyGatewayIssues(report(), ACTIONS, gh.request);
  assert.equal(result.status, "published");
  assert.equal(gh.opened.length, 2);
});

Deno.test("daily writer refuses unsafe schema and unexpected token scope", async () => {
  const gh = fake();
  const unsafe = report();
  unsafe.findings[0].kind = "auth_security";
  await assert.rejects(() =>
    publishDailyGatewayIssues(unsafe, ACTIONS, gh.request)
  );
  const leaking = report();
  Object.assign(leaking.findings[0], { body: "synthetic untrusted body" });
  await assert.rejects(() =>
    publishDailyGatewayIssues(leaking, ACTIONS, gh.request)
  );
  await assert.rejects(() =>
    publishDailyGatewayIssues(report(), {
      ...ACTIONS,
      repository: "other/repo",
    }, gh.request)
  );
  const partial = { ...report(), coverage: "partial", findings: [] };
  partial.dispositions = {
    ...partial.dispositions,
    repair_candidate: 0,
    upstream_provider: 20,
  };
  const result = await publishDailyGatewayIssues(partial, ACTIONS, gh.request);
  assert.equal(result.status, "no_findings");
  assert.equal(gh.calls.length, 0);

  const overprivileged = fake({ scope: { total_count: 2, repositories: [] } });
  await assert.rejects(
    () => publishDailyGatewayIssues(report(), ACTIONS, overprivileged.request),
    /scope/,
  );
  assert.deepEqual(overprivileged.calls.map((call) => call.method), ["GET"]);
});

Deno.test("daily writer processes actual repeats in a capped sample and resumes after a confirmed create", async () => {
  const gh = fake({ ambiguousAt: 2 });
  const partial = { ...report(), coverage: "partial" };
  await assert.rejects(
    () => publishDailyGatewayIssues(partial, ACTIONS, gh.request),
    /create not verified/,
  );
  assert.equal(gh.opened.length, 1);
  assert.match(gh.opened[0].body, /bounded telemetry sample/);
  const retry = await publishDailyGatewayIssues(partial, ACTIONS, gh.request);
  assert.deepEqual(retry, {
    status: "published",
    created: [881],
    existing: 1,
    deferred: 0,
  });
  const post = gh.calls.filter((call) => call.method === "POST");
  assert.equal(post.length, 3);
  assert.notEqual(post[0].body?.body, post[2].body?.body);
  assert.equal(post[1].body?.body, post[2].body?.body);
});

Deno.test("daily writer fails closed on truncated pagination and ambiguity after one POST", async () => {
  const saturated = fake({
    listing: (page) =>
      Array.from({ length: 100 }, (_, index) => issue(page * 100 + index)),
  });
  await assert.rejects(
    () => publishDailyGatewayIssues(report(), ACTIONS, saturated.request),
    /page budget/,
  );
  assert(!saturated.calls.some((call) => call.method === "POST"));

  const shifted = fake({
    listing: () => Array.from({ length: 100 }, (_, index) => issue(index + 1)),
  });
  await assert.rejects(
    () => publishDailyGatewayIssues(report(), ACTIONS, shifted.request),
    /changed during pagination/,
  );
  assert(!shifted.calls.some((call) => call.method === "POST"));

  const ambiguous = fake({ ambiguous: true });
  await assert.rejects(
    () => publishDailyGatewayIssues(report(), ACTIONS, ambiguous.request),
    /create not verified/,
  );
  assert.equal(
    ambiguous.calls.filter((call) => call.method === "POST").length,
    1,
  );
});

Deno.test("daily writer reconciles two active incident groups across retries, overlap and a clean scan", async () => {
  const gh = fake();
  const data = report();
  data.findings = [];
  data.counts.observed_requests = 8;
  Object.assign(data.counts, {
    gateway_5xx: 0,
    unexpected_upstream_stream_end: 0,
    other_failures: 8,
    upstream_in_band_failures: 1,
    active_incident_groups: 2,
  });
  Object.assign(data.dispositions, {
    repair_candidate: 0,
    upstream_provider: 1,
    unclassified: 7,
  });
  await publishDailyGatewayIssues(data, ACTIONS, gh.request);
  assert.equal(gh.opened.length, 1);
  const first = gh.opened[0];
  assert.equal(
    first.title,
    "Gateway incidents observed without a reproducible repair case",
  );
  assert.match(first.body, /Active incident groups: 2/);
  assert.match(first.body, /unclassified: 7/);
  assert.match(first.body, /upstream_provider: 1/);
  assert.match(first.body, /Coverage: complete/);
  assert(first.body.includes(RELEASE));
  assert(first.body.includes(new Date(START).toISOString()));
  assert(first.body.includes("/actions/runs/1234"));
  assert.deepEqual(
    gh.calls.find((call) => call.method === "POST")?.body?.labels,
    ["sentinel:skip"],
  );
  const labels = first.labels.map((label) => label.name);
  assert.equal(isLocalRepairIssue({ body: "", labels }), false);
  first.labels = [{ name: "owner-label" }];
  await publishDailyGatewayIssues(data, ACTIONS, gh.request);
  assert.deepEqual(first.labels, [{ name: "owner-label" }, {
    name: "sentinel:skip",
  }]);
  data.window.start_ms += 3600000;
  data.window.end_ms += 3600000;
  await publishDailyGatewayIssues(
    data,
    { ...ACTIONS, runId: "1235" },
    gh.request,
  );
  assert.equal(gh.opened.length, 1);
  assert(
    gh.opened[0].body.includes(new Date(data.window.start_ms).toISOString()),
  );
  assert(gh.opened[0].body.includes("/actions/runs/1235"));
  Object.assign(data.counts, {
    active_incident_groups: 0,
    observed_requests: 0,
    other_failures: 0,
    upstream_in_band_failures: 0,
  });
  Object.assign(data.dispositions, { upstream_provider: 0, unclassified: 0 });
  const count = gh.calls.length;
  await publishDailyGatewayIssues(data, ACTIONS, gh.request);
  assert.equal(gh.calls.length, count);
  assert.equal(first.state, "open");
});

Deno.test("an unconfirmed gateway fault is operational even alongside an unrelated repair", async () => {
  const gh = fake();
  const data = report();
  data.dispositions.gateway_fault_unconfirmed++;
  data.dispositions.upstream_provider--;
  await publishDailyGatewayIssues(data, ACTIONS, gh.request);
  assert.equal(gh.opened.length, 3);
  assert.equal(
    gh.opened.filter((item) =>
      item.labels.some((label) => label.name === "sentinel:skip")
    ).length,
    1,
  );
});

Deno.test("failed gateway reads cross the workflow handoff and reconcile the matching operational issue", async () => {
  const gh = fake();
  const privateText = "NEVER-PUBLISH-GATEWAY-DATA";
  const now = START + WINDOW_MS;
  const cases = [
    ["health", "timeout", "origin_availability", "deadline", "none"],
    ["health", 502, "origin_availability", "http_status", "5xx"],
    ["health", 522, "origin_availability", "http_status", "5xx"],
    [
      "errors",
      "offline",
      "origin_availability",
      "transport_unavailable",
      "none",
    ],
    ["errors", 401, "admin_auth", "auth_failed", "4xx"],
    ["incidents", 403, "admin_auth", "auth_failed", "4xx"],
    ["auth", "invalid", "admin_auth", "auth_failed", "none"],
    ["health", 403, "monitor_read", "auth_failed", "4xx"],
    ["errors", 429, "monitor_read", "rate_limited", "4xx"],
    ["incidents", 200, "monitor_read", "invalid_data", "2xx"],
  ] as const;
  const titles = {
    origin_availability: "Gateway availability degraded",
    admin_auth: "Gateway monitor credentials need attention",
    monitor_read: "Gateway monitor could not complete its scan",
  };
  for (const [stage, fault, kind, reason, statusClass] of cases) {
    const handoff = await collectDailyGatewayHandoff(
      stage === "auth"
        ? ""
        : JSON.stringify({ authorization: "Bearer " + privateText }),
      {
        now,
        requestTimeoutMs: 30,
        transport(input) {
          const path =
            new URL(input instanceof Request ? input.url : input).pathname;
          if (path.endsWith("/" + stage)) {
            if (fault === "timeout") return new Promise<Response>(() => {});
            if (fault === "offline") {
              return Promise.reject(new Error(privateText));
            }
            assert.equal(typeof fault, "number");
            return Promise.resolve(Response.json({ message: privateText }, {
              status: Number(fault),
              headers: { "x-error": privateText },
            }));
          }
          if (path === "/health") {
            return Promise.resolve(Response.json({
              status: "available",
              release: { git_sha: RELEASE, deployment_id: "vps-" + RELEASE },
            }, {
              headers: {
                "x-uos-git-sha": RELEASE,
                "x-uos-deployment-id": "vps-" + RELEASE,
              },
            }));
          }
          assert.equal(path, "/admin/errors");
          return Promise.resolve(Response.json({ object: "list", data: [] }));
        },
      },
    );
    const [json, gate, end] = handoff.output.split("\n");
    assert.equal(gate, "qualifies=true");
    assert.equal(end, "");
    assert(json.startsWith("findings_json="));
    const observation = JSON.parse(json.slice("findings_json=".length));
    assert.deepEqual(observation, {
      version: 1,
      stage,
      reason,
      availability: kind,
      status_class: statusClass,
      observed_at_ms: now,
    });
    assert(handoff.summary.includes("Observation: " + kind));
    const prior = gh.calls.length;
    const result = await publishDailyGatewayIssues(
      observation,
      ACTIONS,
      gh.request,
    );
    const writes = gh.calls.slice(prior).filter((call) =>
      call.method !== "GET"
    );
    assert.deepEqual(writes.map((write) => write.body?.title), [titles[kind]]);
    const issue = gh.opened.find((item) => item.title === titles[kind]);
    assert(issue);
    assert.deepEqual(issue.labels.map((label) => label.name), [
      "sentinel:skip",
    ]);
    assert.deepEqual(issue.body.split("\n"), [
      "<!-- sentinel:skip -->",
      `<!-- sentinel:daily-gateway-failure:v1 operational=${kind} -->`,
      "",
      "Stage: " + stage,
      "Reason: " + reason,
      "HTTP status class: " + statusClass,
      "UTC time: " + new Date(now).toISOString(),
      "https://github.com/ubiquity-sentinel/sentinel/actions/runs/1234",
    ]);
    assert(!JSON.stringify([handoff, issue, result]).includes(privateText));
  }
  assert.equal(gh.opened.length, 3);
});

Deno.test("publisher rejects untrusted availability fields and contradictory outage claims before GitHub", async () => {
  const gh = fake();
  const failure = {
    version: 1,
    observed_at_ms: START,
    stage: "errors",
    reason: "auth_failed",
    status_class: "4xx",
    availability: "admin_auth",
  };
  for (
    const change of [
      { stage: "private-stage" },
      { reason: "private-reason" },
      { status_class: "private-status" },
      { availability: "origin_availability" },
      { details: "private-text" },
      { observed_at_ms: Number.MAX_SAFE_INTEGER },
    ]
  ) {
    await assert.rejects(() =>
      publishDailyGatewayIssues({ ...failure, ...change }, ACTIONS, gh.request)
    );
  }
  assert.equal(gh.calls.length, 0);
});

Deno.test("publisher adds the replay section and one repair issue per reproduced capture", async () => {
  const gh = fake();
  const scan = report();
  scan.findings = [];
  scan.counts.gateway_5xx = 0;
  scan.counts.unexpected_upstream_stream_end = 0;
  scan.dispositions.repair_candidate = 0;
  scan.dispositions.gateway_fault_unconfirmed = 20;
  scan.dispositions.upstream_provider = 0;
  const replay = {
    version: 2,
    window: { start_ms: START, end_ms: START + WINDOW_MS },
    key_status: "ready",
    scanned: 4,
    replayable: 2,
    replayed: 1,
    skipped_judged: 0,
    counts: {
      reproduced: 1,
      not_reproduced: 0,
      unavailable: 0,
      expired: 0,
      unsupported: 0,
    },
    non_replayable: { capture_incomplete: 2 },
    non_replayable_sample: [{
      capture_id: "capture-2",
      class: "capture_incomplete",
    }],
    results: [{
      capture_id: "capture-1",
      verdict: "reproduced",
      class: "premature_eof",
      release_sha: RELEASE,
      route: "/v1/responses",
    }],
    consumer_sha256: "c".repeat(64),
  };
  const first = await publishDailyGatewayIssues(
    scan,
    ACTIONS,
    gh.request,
    replay,
  );
  assert.deepEqual(first, {
    status: "published",
    created: [880, 881],
    existing: 0,
    deferred: 0,
  });
  assert.equal(gh.opened.length, 2);
  assert.match(gh.opened[0].body, /## Replay/);
  assert.match(gh.opened[0].body, /Replay key: ready/);
  assert.match(gh.opened[0].body, /replayable: 2; replayed: 1/);
  assert.match(gh.opened[0].body, /capture_incomplete 2/);
  assert.match(gh.opened[0].body, /capture-2 \(capture_incomplete\)/);
  assert.match(gh.opened[0].body, /capture-1 \(reproduced\/premature_eof\)/);
  assert.match(
    gh.opened[1].body,
    /kind=replay_reproduced route=responses release=a{40} capture=capture-1/,
  );
  assert(!JSON.stringify(gh.opened).includes("SECRET_PAYLOAD"));
  const retry = await publishDailyGatewayIssues(
    scan,
    ACTIONS,
    gh.request,
    replay,
  );
  assert.deepEqual(retry, {
    status: "published",
    created: [],
    updated: [880],
    existing: 0,
    deferred: 0,
  });
});

Deno.test("publisher accepts an unavailable replay result whose release is unknown", async () => {
  const gh = fake();
  const scan = report();
  scan.findings = [];
  scan.counts.gateway_5xx = 0;
  scan.counts.unexpected_upstream_stream_end = 0;
  scan.dispositions.repair_candidate = 0;
  scan.dispositions.gateway_fault_unconfirmed = 20;
  scan.dispositions.upstream_provider = 0;
  const result = await publishDailyGatewayIssues(
    scan,
    ACTIONS,
    gh.request,
    replayReport([{
      capture_id: "capture-1",
      verdict: "unavailable",
      class: "decrypt_failed",
      release_sha: "",
      route: "",
    }]),
  );
  assert.deepEqual(result, {
    status: "published",
    created: [880],
    existing: 0,
    deferred: 0,
  });
  assert.equal(gh.opened.length, 1);
  assert.match(gh.opened[0].body, /Replay key: ready/);
  assert.match(gh.opened[0].body, /capture-1 \(unavailable\/decrypt_failed\)/);
  assert(!gh.opened[0].body.includes("undefined"));
});

Deno.test("replay report accepts an unknown release only without a judged verdict", () => {
  for (
    const accepted of [
      { verdict: "unavailable", class: "decrypt_failed" },
      { verdict: "expired", class: "source_expired" },
      { verdict: "unsupported", class: "request_body_not_json" },
    ] as const
  ) {
    const parsed = parseReplayReport(replayReport([{
      capture_id: "capture-1",
      route: "",
      release_sha: "",
      ...accepted,
    }]));
    assert.equal(parsed.results[0].release_sha, "");
  }
  for (
    const rejected of [
      { verdict: "reproduced", class: "premature_eof", release_sha: "" },
      { verdict: "not_reproduced", class: "clean", release_sha: "" },
      {
        verdict: "unavailable",
        class: "decrypt_failed",
        release_sha: "A".repeat(40),
      },
      {
        verdict: "unavailable",
        class: "decrypt_failed",
        release_sha: "a".repeat(39),
      },
    ] as const
  ) {
    assert.throws(
      () =>
        parseReplayReport(replayReport([{
          capture_id: "capture-1",
          route: "",
          ...rejected,
        }])),
      InvalidReplayReport,
    );
  }
  const judged = parseReplayReport(replayReport([{
    capture_id: "capture-1",
    verdict: "reproduced",
    class: "premature_eof",
    release_sha: RELEASE,
    route: "/v1/responses",
  }]));
  assert.equal(judged.results[0].release_sha, RELEASE);
});
