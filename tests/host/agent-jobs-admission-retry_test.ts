import assert from "node:assert/strict";
import {
  pinAgentJobsPlan,
  readAgentJobsGitHubObject,
  readPublicAgentJobRepository,
} from "../../ops/agent-jobs-admission.ts";
import { planAgentJobs } from "../../ops/agent-jobs-plan.ts";

const repository = "owner/target";
const sha = "a".repeat(40);
const metadata = {
  full_name: "Owner/Target",
  private: false,
  visibility: "public",
  default_branch: "work/main",
};
const branch = { name: "work/main", commit: { sha } };
const plan = () =>
  planAgentJobs(["one", "two"].map((id) => ({
    id,
    repository,
    prompt: "Update README",
  })));

Deno.test("public admission uses the workflow token on every metadata and branch retry", async () => {
  const calls = new Map<string, number>();
  const delays: number[] = [];
  const token = "fixture-workflow-token";
  const options = {
    nativeToken: token,
    read: (url: string, init: RequestInit): Promise<Response> => {
      assert.equal(init.redirect, "error");
      assert.equal(
        new Headers(init.headers).get("authorization"),
        `Bearer ${token}`,
      );
      assert.equal(init.method, undefined);
      assert.ok(init.signal);
      const attempt = (calls.get(url) ?? 0) + 1;
      calls.set(url, attempt);
      if (attempt === 1) {
        return Promise.resolve(new Response(null, { status: 502 }));
      }
      return Promise.resolve(Response.json(
        url.endsWith("/branches/work%2Fmain") ? branch : metadata,
      ));
    },
    sleep: (ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    },
  };
  const pinned = await pinAgentJobsPlan(plan(), 100, options);
  assert.equal(pinned.createdAtMs, 100);
  assert.ok(!JSON.stringify(pinned).includes(token));
  assert.deepEqual(
    pinned.cells.flatMap(({ jobs }) =>
      jobs.map(({ base, baseSha }) => ({
        base,
        baseSha,
      }))
    ),
    [branch, branch].map(() => ({ base: branch.name, baseSha: sha })),
  );
  assert.deepEqual([...calls], [
    [`https://api.github.com/repos/${repository}`, 2],
    [`https://api.github.com/repos/${repository}/branches/work%2Fmain`, 2],
  ]);
  assert.deepEqual(delays, [500, 500]);
});

const transientReads: [string, () => Response][] = [
  ["server error", () => new Response(null, { status: 503 })],
  ["rate limit", () => new Response(null, { status: 429 })],
  ["primary limit", () =>
    new Response(null, {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    })],
  [
    "retry-after",
    () => new Response(null, { status: 403, headers: { "retry-after": "1" } }),
  ],
  [
    "secondary limit",
    () =>
      Response.json({ message: "You have exceeded a secondary rate limit." }, {
        status: 403,
      }),
  ],
  ["network error", () => {
    throw new TypeError("fixture network failure");
  }],
  ["timeout", () => {
    throw new DOMException("fixture timeout", "TimeoutError");
  }],
  ["body read error", () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new TypeError("fixture body read failure"));
        },
      }),
    )],
];

for (const [name, failure] of transientReads) {
  Deno.test(`public admission recovers on its last attempt after ${name}`, async () => {
    let reads = 0;
    const delays: number[] = [];
    const pinned = await pinAgentJobsPlan(plan(), 100, {
      read: (url) => {
        if (url.includes("/branches/")) {
          return Promise.resolve(Response.json(branch));
        }
        return Promise.resolve(
          ++reads < 4 ? failure() : Response.json(metadata),
        );
      },
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    });
    assert.equal(reads, 4);
    assert.equal(pinned.cells[0].jobs[0].baseSha, sha);
    assert.deepEqual(delays, [500, 1000, 2000]);
  });
}

for (const [name, failure] of transientReads) {
  Deno.test(`public admission distinguishes exhausted ${name} from a non-public target`, async () => {
    for (const failBranch of [false, true]) {
      let failures = 0;
      const delays: number[] = [];
      await assert.rejects(
        pinAgentJobsPlan(plan(), 100, {
          nativeToken: "fixture-workflow-token",
          read: (url) => {
            if (failBranch && !url.includes("/branches/")) {
              return Promise.resolve(Response.json(metadata));
            }
            failures++;
            return Promise.resolve(failure());
          },
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          const path = `/repos/${repository}` +
            (failBranch ? "/branches/work%2Fmain" : "");
          assert.ok(
            error.message.includes(`GET ${path} temporarily unavailable`),
          );
          assert.match(
            error.message,
            /after 4 attempts: (HTTP [0-9]+|no HTTP response)/,
          );
          assert.doesNotMatch(error.message, /not public|fixture-/);
          return true;
        },
      );
      assert.equal(failures, 4);
      assert.deepEqual(delays, [500, 1000, 2000]);
    }
  });
}

Deno.test("public admission without a workflow token retains anonymous reads and explicit base pins", async () => {
  const base = "feature/nested";
  const urls: string[] = [];
  const pinned = await pinAgentJobsPlan(
    planAgentJobs([{
      id: "explicit",
      repository,
      prompt: "Check fixture",
      base,
    }]),
    100,
    {
      read: (url, init) => {
        assert.equal(new Headers(init.headers).has("authorization"), false);
        urls.push(url);
        return Promise.resolve(Response.json(
          url.includes("/branches/")
            ? { name: base, commit: { sha } }
            : metadata,
        ));
      },
    },
  );
  assert.deepEqual(urls, [
    `https://api.github.com/repos/${repository}`,
    `https://api.github.com/repos/${repository}/branches/feature%2Fnested`,
  ]);
  assert.equal(pinned.cells[0].jobs[0].base, base);
  assert.equal(pinned.cells[0].jobs[0].baseSha, sha);
});

Deno.test("public admission bounds failures, cancels bodies and reports safe HTTP evidence", async () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: unknown) => warnings.push(String(message));
  try {
    for (const failBranch of [false, true]) {
      let failures = 0;
      let cancellations = 0;
      const delays: number[] = [];
      await assert.rejects(
        pinAgentJobsPlan(plan(), 100, {
          read: (url) => {
            if (failBranch && !url.includes("/branches/")) {
              return Promise.resolve(Response.json(metadata));
            }
            failures++;
            return Promise.resolve(
              new Response(
                new ReadableStream({
                  cancel() {
                    cancellations++;
                  },
                }),
                {
                  status: 503,
                  headers: {
                    "retry-after": "2",
                    "x-ratelimit-remaining": "0",
                    "x-ratelimit-reset": "1800000000",
                    authorization: "fixture-header-must-not-appear",
                    "x-debug": "fixture-debug-must-not-appear",
                  },
                },
              ),
            );
          },
          sleep: (ms) => {
            delays.push(ms);
            return Promise.resolve();
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          const path = `/repos/${repository}` +
            (failBranch ? "/branches/work%2Fmain" : "");
          assert.equal(
            error.message,
            `agent jobs GitHub GET ${path} temporarily unavailable after 4 attempts: HTTP 503, retry-after=2, x-ratelimit-remaining=0, x-ratelimit-reset=1800000000; retry the dispatch`,
          );
          return true;
        },
      );
      assert.equal(failures, 4);
      assert.equal(cancellations, 4);
      assert.deepEqual(delays, [500, 1000, 2000]);
    }
    assert.equal(warnings.length, 8);
    assert.match(warnings[3], /GET \/repos\/owner\/target: HTTP 503/);
    assert.match(warnings[7], /\/branches\/work%2Fmain: HTTP 503/);
    for (const warning of warnings) {
      assert.match(warning, /retry-after=2/);
      assert.match(warning, /x-ratelimit-remaining=0/);
      assert.match(warning, /x-ratelimit-reset=1800000000/);
      assert.doesNotMatch(warning, /fixture-|authorization|x-debug/);
    }
    assert.match(warnings[3], /attempt 4\/4; transient=true/);
  } finally {
    console.warn = warn;
  }
});

const definitiveReads: [string, () => Response][] = [
  ["unauthorized", () => new Response(null, { status: 401 })],
  ["forbidden", () => Response.json({ message: "Forbidden" }, { status: 403 })],
  ["not found", () => new Response(null, { status: 404 })],
  [
    "redirect",
    () =>
      new Response(null, { status: 301, headers: { location: "/elsewhere" } }),
  ],
  ["redirected success", () => {
    const response = Response.json(metadata);
    Object.defineProperty(response, "redirected", { value: true });
    return response;
  }],
  ["malformed JSON", () => new Response("{")],
  ["nonobject JSON", () => Response.json([])],
  ["null JSON", () => Response.json(null)],
  ["private repository", () => Response.json({ ...metadata, private: true })],
  [
    "internal repository",
    () => Response.json({ ...metadata, visibility: "internal" }),
  ],
  [
    "unknown visibility",
    () => Response.json({ full_name: repository, default_branch: "main" }),
  ],
  [
    "wrong repository",
    () => Response.json({ ...metadata, full_name: "different/target" }),
  ],
  ["missing branch", () => Response.json({ ...metadata, default_branch: "" })],
];

for (const [name, failure] of definitiveReads) {
  Deno.test(`public admission never retries a definitive ${name}`, async () => {
    let reads = 0;
    const delays: number[] = [];
    await assert.rejects(
      pinAgentJobsPlan(plan(), 100, {
        nativeToken: "fixture-workflow-token",
        read: () => {
          reads++;
          return Promise.resolve(
            reads === 1 ? failure() : Response.json(metadata),
          );
        },
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      }),
      /target is unavailable or not public/,
    );
    assert.equal(reads, 1);
    assert.deepEqual(delays, []);
  });
}

Deno.test("public admission still refuses invalid branch pins without retrying", async () => {
  let reads = 0;
  for (
    const body of [
      { name: "different", commit: { sha } },
      { name: branch.name, commit: { sha: "not-a-sha" } },
      { name: branch.name },
    ]
  ) {
    reads = 0;
    const delays: number[] = [];
    await assert.rejects(
      pinAgentJobsPlan(plan(), 100, {
        read: (url) => {
          reads++;
          return Promise.resolve(Response.json(
            url.includes("/branches/") ? body : metadata,
          ));
        },
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      }),
      /base is unavailable/,
    );
    assert.equal(reads, 2);
    assert.deepEqual(delays, []);
  }
});

Deno.test("admission reads preserve authenticated GET headers but never retry POSTs", async () => {
  const token = "fixture-read-credential";
  const body = { repositories: ["target"] };
  const url = `https://api.github.com/repos/${repository}`;
  const delays: number[] = [];
  const wait = (ms: number) => {
    delays.push(ms);
    return Promise.resolve();
  };
  const headers: Headers[] = [];
  const data = await readAgentJobsGitHubObject(
    url,
    (_url, init) => {
      headers.push(new Headers(init.headers));
      return Promise.resolve(
        headers.length === 1
          ? new Response(null, { status: 502 })
          : Response.json(metadata),
      );
    },
    token,
    undefined,
    wait,
  );
  assert.deepEqual(data, metadata);
  assert.equal(headers.length, 2);
  assert.ok(
    headers.every((header) =>
      header.get("authorization") === `Bearer ${token}`
    ),
  );
  assert.deepEqual(delays, [500]);
  for (const [, failure] of transientReads) {
    const requests: RequestInit[] = [];
    delays.length = 0;
    assert.equal(
      await readAgentJobsGitHubObject(
        url,
        (_url, init) => {
          requests.push(init);
          return Promise.resolve(failure());
        },
        token,
        body,
        wait,
      ),
      null,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].body, JSON.stringify(body));
    assert.equal(requests[0].redirect, "error");
    assert.equal(
      new Headers(requests[0].headers).get("authorization"),
      `Bearer ${token}`,
    );
    assert.deepEqual(delays, []);
  }
});

Deno.test("admission diagnostics never echo response prose, thrown errors or unsafe header values", async () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: unknown) => warnings.push(String(message));
  try {
    let calls = 0;
    const wait = () => Promise.resolve();
    const read = () => {
      calls++;
      if (calls === 1) throw new TypeError("fixture-exception-must-not-appear");
      return Promise.resolve(Response.json({
        message: "You have exceeded a secondary rate limit.",
        detail: "fixture-body-must-not-appear",
      }, {
        status: 403,
        headers: {
          "retry-after": "fixture-header-must-not-appear",
          "x-ratelimit-remaining": "fixture-remaining-must-not-appear",
        },
      }));
    };
    await assert.rejects(
      readPublicAgentJobRepository(repository, read, undefined, wait),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /temporarily unavailable after 4 attempts: HTTP 403/,
        );
        assert.doesNotMatch(
          error.message,
          /fixture-|secondary rate limit|not public/,
        );
        return true;
      },
    );
    assert.equal(calls, 4);
    assert.equal(warnings.length, 4);
    assert.match(warnings[0], /no HTTP response; attempt 1\/4/);
    assert.match(warnings[3], /HTTP 403; attempt 4\/4; transient=true/);
    assert.doesNotMatch(warnings.join("\n"), /fixture-|secondary rate limit/);
  } finally {
    console.warn = warn;
  }
});
