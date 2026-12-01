import assert from "node:assert/strict";
import { createHostedSourceReads } from "../../ops/hosted-autonomy-source-reads.ts";
import { checkRunWire, checksPageWire, issueWire } from "../github/helpers.ts";
import { createHostedAutonomyGitHub } from "../../ops/hosted-autonomy-github.ts";
import { runHostedClosurePass } from "../../ops/hosted-autonomy-closure-pass.ts";
import { runHostedDeliveryPass } from "../../ops/hosted-autonomy-delivery-pass.ts";
import { hostedDeliveryKey } from "../../ops/hosted-autonomy-policy.ts";
import {
  createHostedAutonomyScopes,
  type HostedAutonomyPassContextV1,
} from "../../ops/hosted-autonomy-scopes.ts";
import type {
  HostedAutonomyDepsV1,
  HostedAutonomyGitHubV1,
  HostedAutonomyRecordV1,
} from "../../ops/hosted-autonomy-types.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { type GitHubCheckV1, portOk } from "../../src/contracts/ports.ts";
import {
  type PrivateGateBindingV1,
  type PrivateGateDecisionV1,
  privateGateKey,
  type PrivateGateLandingV1,
  privateGateRef,
  type PrivateGateSubjectV1,
} from "../../src/contracts/private-gate.ts";
import { carriedMergeMarker } from "../../src/repair/carried-review.ts";
import {
  mergeIntentKey,
  privateGateMergeIntentKey,
  privateGateReceiptReference,
  reviewOperationKey,
  reviewReceiptId,
} from "../../src/repair/keys.ts";
import { standingReviewAttempt } from "../../src/repair/loop-review-records.ts";
import { ciFirstRig, taskRecord } from "../repair/ci-first-rig.ts";
import { SHA1, SHA2, SHA3, T0 } from "../state/helpers.ts";
import {
  BASE,
  finding,
  FOREIGN_BRANCH,
  FOREIGN_PR,
  FOREIGN_REPO,
  FOREIGN_TARGET,
  FOREIGN_TASK,
  foreignPullFacts,
  foreignReceipt,
  foreignRecord,
  HEAD,
  MERGE,
  OWNER_ISSUE_USER,
} from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot, type RigV1 } from "./hosted-autonomy-rig.ts";

const NOW = T0 + 5_000_000;

async function runDelivery(
  rig: RigV1,
  surface: HostedAutonomyGitHubV1,
  extra: Partial<HostedAutonomyDepsV1> = {},
  runPass = runHostedDeliveryPass,
) {
  const repair = await rig.state.readRepair();
  const release = await rig.state.readRelease();
  assert.ok(repair.ok && repair.value.status === "found");
  assert.ok(release.ok && release.value.status === "found");
  const deps: HostedAutonomyDepsV1 = {
    state: rig.state,
    githubFor: () => surface,
    clock: { now: () => NOW },
    ciMinutes: INACTIVE_CI_MINUTES,
    ...extra,
  };
  const context: HostedAutonomyPassContextV1 = {
    deps,
    ...createHostedAutonomyScopes(deps),
    snapshot: repair.value.snapshot,
    observedHead: repair.value.head,
    initialHead: repair.value.head,
    releaseSnapshot: release.value.snapshot,
    actions: [],
    revisions: [],
    closedIssues: new Set(),
    foreignMerged: new Map(),
    dedicatedReservations: new Set(),
  };
  await runPass(context);
  return context;
}

function openPull() {
  return foreignPullFacts({
    state: "open",
    merged: false,
    mergeCommitSha: null,
    parents: [],
    revisionOnBaseBranch: false,
    mergeable: true,
    author: "ubiquity-sentinel[bot]",
  });
}

function landedPull() {
  return foreignPullFacts({
    author: "ubiquity-sentinel[bot]",
    mergedBy: "ubiquity-sentinel[bot]",
  });
}

async function passed(
  subject: PrivateGateSubjectV1,
  overrides: Partial<PrivateGateBindingV1> = {},
): Promise<PrivateGateDecisionV1> {
  const binding: PrivateGateBindingV1 = {
    ...subject,
    target: { fullName: `${FOREIGN_REPO.owner}/${FOREIGN_REPO.name}`, id: 7 },
    gate: { fullName: "example-org/example-gate", id: 9 },
    workflowId: 12,
    workflowPath: ".github/workflows/ci.yml",
    workflowBlob: SHA2,
    event: "workflow_dispatch",
    expectedJobs: ["validation"],
    tree: SHA2,
    ...overrides,
  };
  const key = await privateGateKey(binding);
  return {
    kind: "passed",
    receipt: {
      version: 1,
      request: {
        version: 1,
        binding,
        key,
        ref: privateGateRef(key),
        commit: SHA2,
      },
      run: { id: 101, runNumber: 2, attempt: 1 },
      outcome: "passed",
      jobs: [{
        id: 103,
        name: "validation",
        runnerId: 104,
        conclusion: "success",
      }],
      url: "https://github.com/example-org/example-gate/actions/runs/101",
    },
  };
}

function targetFailure(overrides: Partial<GitHubCheckV1> = {}): GitHubCheckV1 {
  return {
    name: "validation",
    head: HEAD,
    status: "completed",
    conclusion: "failure",
    app: "github-actions",
    startedAt: T0,
    completedAt: T0 + 10,
    ...overrides,
  };
}

async function enrolledFixture(
  name: string,
  record: HostedAutonomyRecordV1 = foreignRecord(),
  reviews?: ReturnType<typeof foreignReceipt>[],
) {
  const fixtures = {
    pull: openPull(),
    issue: {
      ...FOREIGN_TASK,
      author: OWNER_ISSUE_USER.login,
      authorId: OWNER_ISSUE_USER.id,
      state: "open" as "open" | "closed",
      labels: [] as string[],
    },
    head: HEAD,
    tip: BASE,
    landingTree: SHA2 as typeof SHA2 | null,
    checks: [] as readonly GitHubCheckV1[],
    verify: passed as (
      subject: PrivateGateSubjectV1,
    ) => Promise<PrivateGateDecisionV1>,
  };
  const { pr, head } = record.target;
  assert.ok(pr !== null && head !== null);
  const currentReview = foreignReceipt({
    id: await reviewReceiptId(
      reviewOperationKey(pr, head, standingReviewAttempt(record)),
      head,
    ),
  });
  const { rig, github } = await makeRig(name, {
    repair: repairSnapshot([record], reviews ?? [currentReview]),
    afterMerge: landedPull(),
    defaultBranch: FOREIGN_BRANCH,
    branchTip: (branch) =>
      branch === FOREIGN_BRANCH
        ? fixtures.tip
        : branch === record.target.branch
        ? fixtures.head
        : null,
    issueFacts: () => fixtures.issue,
  });
  const calls: PrivateGateSubjectV1[] = [];
  const landings: PrivateGateLandingV1[] = [];
  const surface: HostedAutonomyGitHubV1 = {
    ...github,
    readPull: () => Promise.resolve(fixtures.pull),
    readCommitTree: (sha) =>
      Promise.resolve(sha === MERGE ? fixtures.landingTree : SHA2),
    hasAllChecksGreen: () => {
      throw new Error("the enrolled path must use verified gate evidence");
    },
    privateGateChecks: (head) => {
      assert.equal(head, HEAD);
      return Promise.resolve(fixtures.checks);
    },
    privateGate: {
      recordLanding: (landing) => {
        landings.push(landing);
        return Promise.resolve(portOk(undefined));
      },
      evaluate: async (subject, mode) => {
        assert.equal(mode, "verify", "maintenance must never dispatch");
        calls.push(subject);
        return await fixtures.verify(subject);
      },
    },
  };
  const readWork = async () => {
    const current = await rig.state.readRepair();
    assert.ok(current.ok && current.value.status === "found");
    return current.value.snapshot.work[0];
  };
  return {
    fixtures,
    rig,
    surface,
    calls,
    landings,
    readWork,
    run: () => runDelivery(rig, surface),
    cleanup: () => Deno.remove(rig.tmp, { recursive: true }),
  };
}

Deno.test("launcher delivery keeps ordinary CI and performs no extra state write without enrollment", async () => {
  const { rig, github } = await makeRig("private-gate-disabled", {
    repair: repairSnapshot([foreignRecord()], [foreignReceipt()]),
    pull: openPull(),
    afterMerge: landedPull(),
    defaultBranch: FOREIGN_BRANCH,
  });
  try {
    const checks: string[][] = [];
    const context = await runDelivery(rig, {
      ...github,
      hasAllChecksGreen: (head, base) => {
        checks.push(base === undefined ? [head] : [head, base]);
        return Promise.resolve(true);
      },
      get privateGateChecks(): never {
        throw new Error(
          "unenrolled records never resolve gate settings or reads",
        );
      },
    });
    assert.deepEqual(checks, [[HEAD, BASE]]);
    assert.equal(rig.merges, 1);
    assert.equal(rig.writes, 0);
    assert.equal(
      context.foreignMerged.get(
        hostedDeliveryKey(FOREIGN_REPO, FOREIGN_PR, HEAD, BASE),
      )?.revision,
      MERGE,
    );
    assert.deepEqual(context.actions, [
      `merge:${FOREIGN_TARGET}:pr=${FOREIGN_PR}:sha=${MERGE}`,
      `delivery:${FOREIGN_TARGET}:foreign_merged`,
    ]);
  } finally {
    await Deno.remove(rig.tmp, { recursive: true });
  }
});

Deno.test("the launcher still enforces target CI when maintenance gate wiring is dropped", async (t) => {
  for (const losesBinding of [false, true]) {
    await t.step(
      losesBinding ? "dropped during preflight" : "never bound",
      async () => {
        const fixture = await enrolledFixture("private-gate-launcher-unbound");
        const { privateGate, privateGateChecks, ...ordinary } = fixture.surface;
        assert.ok(privateGate && privateGateChecks);
        fixture.fixtures.verify = () =>
          Promise.resolve({ kind: "waiting", reason: "receipt unavailable" });
        const github = createHostedAutonomyGitHub(
          "fixture-token",
          FOREIGN_REPO,
          undefined,
          INACTIVE_CI_MINUTES,
        );
        const original = globalThis.fetch;
        const job = {
          id: 501,
          name: "validation",
          head_sha: HEAD,
          status: "completed",
          conclusion: "failure",
          runner_id: 0,
          steps: [],
        };
        const checks: string[] = [];
        const merges: string[] = [];
        globalThis.fetch = (input, init) => {
          const request = input instanceof Request
            ? input
            : new Request(input, init);
          const url = new URL(request.url);
          if (request.method === "PUT") {
            merges.push(url.pathname);
            return Promise.resolve(Response.json({ merged: true, sha: MERGE }));
          }
          if (url.pathname.endsWith(`/commits/${HEAD}/check-runs`)) {
            checks.push(url.pathname);
            return Promise.resolve(Response.json(checksPageWire([
              checkRunWire({
                id: job.id,
                name: job.name,
                head_sha: job.head_sha,
                status: job.status,
                conclusion: job.conclusion,
                app: { slug: "github-actions" },
              }),
            ])));
          }
          if (url.pathname.endsWith(`/actions/jobs/${job.id}`)) {
            return Promise.resolve(Response.json(job));
          }
          if (
            url.pathname === `/repos/${FOREIGN_REPO.owner}/${FOREIGN_REPO.name}`
          ) {
            return Promise.resolve(Response.json({
              allow_squash_merge: true,
              allow_merge_commit: true,
            }));
          }
          if (url.pathname.endsWith(`/pulls/${FOREIGN_PR}`)) {
            return Promise.resolve(Response.json({
              title: "A reviewed candidate",
              body: `Resolves #${FOREIGN_TASK.issueNumber}`,
              head: { sha: HEAD },
            }));
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        };
        try {
          const surface = {
            ...ordinary,
            hasAllChecksGreen: github.hasAllChecksGreen,
            merge: github.merge,
          };
          if (losesBinding) {
            let bound = true;
            Object.defineProperty(surface, "privateGate", {
              get() {
                if (!bound) return undefined;
                bound = false;
                return privateGate;
              },
            });
            Object.assign(surface, { privateGateChecks });
          }
          const result = await runDelivery(fixture.rig, surface);
          assert.deepEqual(merges, []);
          const reason = losesBinding
            ? "private_gate_wait:receipt unavailable"
            : "checks_pending";
          assert.ok(
            result.actions.includes(`delivery:${FOREIGN_TARGET}:${reason}`),
          );
          assert.equal(checks.length, losesBinding ? 0 : 1);
          assert.equal(fixture.calls.length, losesBinding ? 1 : 0);
          assert.equal((await fixture.readWork()).intent, null);
          assert.equal(fixture.rig.writes, 0);
        } finally {
          globalThis.fetch = original;
          await fixture.cleanup();
        }
      },
    );
  }
});

Deno.test("enrolled launcher rejects unverified and stale green receipts", async (t) => {
  const fixture = await enrolledFixture("private-gate-invalid");
  try {
    for (
      const [name, verify] of [
        ["waiting", () =>
          Promise.resolve<PrivateGateDecisionV1>({
            kind: "waiting",
            reason: "queued",
          })],
        [
          "wrong PR",
          (subject: PrivateGateSubjectV1) => passed(subject, { pullNumber: 1 }),
        ],
        [
          "wrong base",
          (subject: PrivateGateSubjectV1) => passed(subject, { base: SHA2 }),
        ],
        [
          "wrong head",
          (subject: PrivateGateSubjectV1) => passed(subject, { head: SHA2 }),
        ],
        [
          "wrong work",
          (subject: PrivateGateSubjectV1) =>
            passed(subject, { workId: "other" }),
        ],
        [
          "wrong task",
          (subject: PrivateGateSubjectV1) =>
            passed(subject, { taskDigest: "a".repeat(64) }),
        ],
        [
          "wrong repository",
          (subject: PrivateGateSubjectV1) =>
            passed(subject, {
              target: { fullName: "example-org/unrelated", id: 2 },
            }),
        ],
      ] as const
    ) {
      await t.step(name, async () => {
        fixture.fixtures.verify = verify;
        const result = await fixture.run();
        assert.ok(
          result.actions.some((line) => line.includes("private_gate_")),
        );
        assert.equal(fixture.rig.merges, 0);
        assert.equal(fixture.rig.writes, 0);
        assert.equal((await fixture.readWork()).intent, null);
      });
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("enrolled launcher persists the owner handoff with the exact changed CI paths", async () => {
  const fixture = await enrolledFixture("private-gate-owner-ci-handoff");
  fixture.fixtures.verify = () =>
    Promise.resolve({
      kind: "changed_ci",
      paths: ["scripts/ci/validate.sh"],
    });
  try {
    const result = await fixture.run();
    const record = await fixture.readWork();
    assert.deepEqual(record.ownerLanding?.paths, ["scripts/ci/validate.sh"]);
    assert.equal(record.nextStep, "delivery");
    assert.equal(record.wait?.reason, "manual");
    assert.equal(record.intent, null);
    assert.match(result.actions.join("\n"), /private_gate_owner_landing/);
    assert.equal(fixture.rig.merges, 0);
    assert.equal(fixture.rig.writes, 1);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("the launcher returns a verified red private gate to runtime despite native failure", async () => {
  const fixture = await enrolledFixture(
    "private-gate-launcher-red-attribution",
  );
  try {
    fixture.fixtures.checks = [targetFailure()];
    fixture.fixtures.verify = async (subject) => {
      const result = await passed(subject);
      assert.equal(result.kind, "passed");
      return {
        kind: "failed",
        receipt: {
          ...result.receipt,
          outcome: "failed",
          jobs: result.receipt.jobs.map((job) => ({
            ...job,
            conclusion: "failure",
          })),
        },
      };
    };
    const result = await fixture.run();
    assert.match(result.actions.join("\n"), /private_gate_failed/);
    assert.equal(fixture.rig.merges, 0);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("launcher closure preserves an enrolled off-tip park without tested-tree proof", async (t) => {
  for (
    const [label, landedTree] of [
      ["different tree", SHA3],
      ["unreadable tree", null],
      ["exact tree", SHA2],
    ] as const
  ) {
    await t.step(label, async () => {
      const record = foreignRecord({
        nextStep: "blocked",
        blocker: {
          kind: "other",
          since: T0,
          message: "the merge landed off its reviewed base: fixture",
        },
      });
      const fixture = await enrolledFixture(
        "private-gate-closure-proof",
        record,
      );
      try {
        fixture.fixtures.pull = landedPull();
        fixture.fixtures.landingTree = landedTree;
        const context = await runDelivery(
          fixture.rig,
          {
            ...fixture.surface,
            hasAllChecksGreen: () => Promise.resolve(true),
          },
          {},
          runHostedClosurePass,
        );
        const current = await fixture.readWork();
        if (label === "exact tree") {
          assert.equal(current.nextStep, "done");
          assert.deepEqual(fixture.rig.closed, [FOREIGN_TASK.issueNumber]);
          assert.equal(context.foreignMerged.size, 1);
        } else {
          assert.equal(current.nextStep, "blocked");
          assert.deepEqual(current.blocker, record.blocker);
          assert.deepEqual(fixture.rig.closed, []);
          assert.equal(context.foreignMerged.size, 0);
        }
        assert.deepEqual(fixture.landings, []);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

Deno.test("enrolled launcher records the CI owner handoff before native CI precheck can refuse", async () => {
  const fixture = await enrolledFixture("private-gate-ci-owner-before-native");
  const path = ".github/ci-helper.ts";
  let nativeReads = 0;
  try {
    fixture.fixtures.verify = () =>
      Promise.resolve({ kind: "changed_ci", paths: [path] });
    const context = await runDelivery(fixture.rig, {
      ...fixture.surface,
      listPullFiles: () => Promise.resolve([path]),
      targetCiSuccessNames: () => {
        nativeReads++;
        return Promise.resolve(null);
      },
    });
    const current = await fixture.readWork();
    assert.deepEqual(
      current.ownerLanding?.paths,
      [path],
      context.actions.join("\n"),
    );
    assert.equal(current.wait?.reason, "manual");
    assert.equal(current.intent, null);
    assert.equal(nativeReads, 0);
    assert.equal(fixture.rig.merges, 0);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("launcher routes another merger or destination out of gate credit", async (t) => {
  for (const scenario of ["maintainer", "different destination"] as const) {
    await t.step(scenario, async () => {
      const record = foreignRecord();
      const review = foreignReceipt();
      const fixture = await enrolledFixture("private-gate-closure-external", {
        ...record,
        intent: {
          kind: "merge",
          key: privateGateMergeIntentKey(FOREIGN_PR, HEAD, {
            requestKey: "a".repeat(64),
            runId: 101,
            attempt: 1,
          }),
          startedAt: T0,
          branch: record.target.branch,
          pr: FOREIGN_PR,
          expectedHead: HEAD,
          observedBase: BASE,
          requestId: review.requestId,
          resultId: review.resultId,
        },
      });
      try {
        const maintained = scenario === "maintainer";
        fixture.fixtures.pull = {
          ...landedPull(),
          ...(maintained
            ? { mergedBy: "maintainer" }
            : { baseRef: "release", revisionOnBaseBranch: false }),
        };
        const seen: string[] = [];
        const context = await runDelivery(fixture.rig, {
          ...fixture.surface,
          privateGate: {
            ...fixture.surface.privateGate!,
            recordLanding: (_landing, observation) => {
              seen.push(observation.baseRef);
              return Promise.resolve(portOk("other_destination"));
            },
          },
        });
        assert.match(context.actions.join("\n"), /landed_without_gate_receipt/);
        assert.deepEqual(seen, maintained ? [] : ["release"]);
        assert.deepEqual(fixture.landings, []);
        assert.equal(context.foreignMerged.size, maintained ? 1 : 0);
        assert.notEqual((await fixture.readWork()).nextStep, "blocked");
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

Deno.test("enrolled launcher only reports an untagged landing after exact tree proof", async () => {
  const fixture = await enrolledFixture("private-gate-landing-tree");
  try {
    fixture.fixtures.pull = landedPull();
    fixture.fixtures.landingTree = SHA3;
    const mismatched = await fixture.run();
    assert.match(mismatched.actions.join("\n"), /private_gate_landing_off_tip/);
    assert.equal(mismatched.foreignMerged.size, 0);
    fixture.fixtures.landingTree = SHA2;
    const exact = await fixture.run();
    assert.match(exact.actions.join("\n"), /landed_without_gate_receipt/);
    assert.equal(exact.foreignMerged.size, 1);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("enrolled launcher re-reads PR, branch, base and issue before merge intent CAS", async (t) => {
  const fixture = await enrolledFixture("private-gate-drift");
  const initial = { ...fixture.fixtures };
  try {
    for (
      const [name, drift, reason] of [
        [
          "closed PR",
          { pull: { ...openPull(), state: "closed" } },
          "pull_changed",
        ],
        [
          "new head",
          { pull: { ...openPull(), headSha: SHA2 } },
          "pull_changed",
        ],
        ["new branch head", { head: SHA2 }, "pull_changed"],
        ["moved base", { tip: SHA2 }, "base_moved"],
        ["edited task", {
          issue: { ...initial.issue, body: "Updated after review." },
        }, "task_acceptance_refused"],
        ["late issue opt-out", {
          issue: { ...initial.issue, labels: ["Sentinel:Skip"] },
        }, "issue_not_admitted"],
        ["late issue labels missing", {
          issue: { ...initial.issue, labels: undefined },
        }, "issue_labels_unavailable"],
        [
          "closed issue",
          { issue: { ...initial.issue, state: "closed" } },
          "issue_not_open",
        ],
      ] as const
    ) {
      await t.step(name, async () => {
        Object.assign(fixture.fixtures, initial, {
          verify: (subject: PrivateGateSubjectV1) => {
            Object.assign(fixture.fixtures, drift);
            return passed(subject);
          },
        });
        const result = await fixture.run();
        assert.ok(
          result.actions.includes(`delivery:${FOREIGN_TARGET}:${reason}`),
          result.actions.join("\n"),
        );
        assert.equal(fixture.rig.merges, 0);
        assert.equal(fixture.rig.writes, 0);
      });
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("only enrolled issue reads require native-shaped label evidence", async () => {
  let wire = issueWire({ labels: [{ name: "Sentinel:Skip" }] });
  const reads = createHostedSourceReads((method, path) => {
    assert.equal(method, "GET");
    assert.equal(path, "/repos/example-org/example-product/issues/7");
    return Promise.resolve(wire);
  }, "example-org/example-product");
  assert.equal(
    Object.hasOwn((await reads.readIssueFacts(7))!, "labels"),
    false,
  );
  assert.deepEqual((await reads.readIssueFacts(7, true))?.labels, [
    "Sentinel:Skip",
  ]);
  for (const labels of [undefined, null, [{ name: "" }], ["Sentinel:Skip"]]) {
    wire = issueWire({ labels });
    assert(await reads.readIssueFacts(7));
    assert.equal(await reads.readIssueFacts(7, true), null);
  }
});

Deno.test("enrolled launcher hands one durable intent to runtime with missing or never-started native CI", async (t) => {
  for (
    const checks of [
      [],
      [targetFailure({ startedAt: null, neverStarted: true })],
    ]
  ) {
    await t.step(checks.length === 0 ? "absent" : "never started", async () => {
      const fixture = await enrolledFixture("private-gate-handoff");
      fixture.fixtures.checks = checks;
      try {
        const approved = await fixture.run();
        assert.ok(
          approved.actions.includes(
            `delivery:${FOREIGN_TARGET}:private_gate_runtime_merge_intent`,
          ),
          approved.actions.join("\n"),
        );
        const row = await fixture.readWork();
        const review = foreignReceipt();
        const gate = await passed(fixture.calls[0]);
        assert.equal(gate.kind, "passed");
        const reference = privateGateReceiptReference(gate.receipt);
        assert.deepEqual(row.intent, {
          kind: "merge",
          key: privateGateMergeIntentKey(FOREIGN_PR, HEAD, reference),
          startedAt: NOW,
          branch: row.target.branch,
          pr: FOREIGN_PR,
          expectedHead: HEAD,
          observedBase: BASE,
          requestId: review.requestId,
          resultId: review.resultId,
        });
        assert.equal(row.nextStep, "delivery");
        assert.equal(fixture.rig.writes, 1);
        assert.equal(fixture.rig.merges, 0);
        assert.equal(fixture.calls.length, 1);
        assert.equal(fixture.calls[0].taskDigest, FOREIGN_TASK.digest);
        assert.equal(fixture.calls[0].workId, row.id);

        await fixture.run();
        assert.equal(
          fixture.rig.writes,
          1,
          "replay leaves the saved intent to runtime",
        );
        assert.equal(fixture.rig.merges, 0);
        fixture.fixtures.pull = landedPull();
        const landed = await fixture.run();
        assert.equal(fixture.landings.length, 1);
        assert.deepEqual(fixture.landings[0].reference, reference);
        assert.equal(
          landed.foreignMerged.get(
            hostedDeliveryKey(FOREIGN_REPO, FOREIGN_PR, HEAD, BASE),
          )?.revision,
          MERGE,
        );
        assert.equal(fixture.rig.writes, 1);
        assert.equal(
          fixture.rig.merges,
          0,
          "bookkeeping does not replay a merge",
        );
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

Deno.test("an exact gate never overrides a genuine native failure or a blocking review", async (t) => {
  await t.step("target job ran and failed", async () => {
    const fixture = await enrolledFixture("private-gate-target-failure");
    fixture.fixtures.checks = [
      targetFailure(),
      targetFailure({
        app: undefined,
        conclusion: "success",
        completedAt: T0 + 100,
      }),
    ];
    try {
      const result = await fixture.run();
      assert.ok(
        result.actions.includes(
          `delivery:${FOREIGN_TARGET}:target_checks_failed`,
        ),
      );
      assert.equal(fixture.rig.merges, 0);
      assert.equal(fixture.rig.writes, 0);
    } finally {
      await fixture.cleanup();
    }
  });
  await t.step("latest review reports P0", async () => {
    const blocked = foreignReceipt({
      id: `review-receipt:${"f".repeat(64)}`,
      requestId: "review-rerun",
      resultId: "msg_second",
      findings: [finding("P0")],
      unresolvedSeverities: ["P0"],
      completedAt: T0 + 5_000,
      observedAt: T0 + 5_000,
    });
    const fixture = await enrolledFixture(
      "private-gate-blocking-review",
      foreignRecord(),
      [foreignReceipt(), blocked],
    );
    try {
      const result = await fixture.run();
      assert.ok(
        result.actions.includes(
          `delivery:${FOREIGN_TARGET}:latest_review_blocking`,
        ),
      );
      assert.equal(fixture.calls.length, 0);
      assert.equal(fixture.rig.merges, 0);
      assert.equal(fixture.rig.writes, 0);
    } finally {
      await fixture.cleanup();
    }
  });
});

Deno.test("enrolled launcher wakes an eligible spent park so runtime can obtain the missing receipt", async () => {
  const fixture = await enrolledFixture(
    "private-gate-legacy-spent",
    foreignRecord({
      nextStep: "blocked",
      blocker: {
        kind: "other",
        message: "CI checks failed: validation",
        since: T0 + 1,
      },
      counters: { attempts: 1, retries: 0, reviewRounds: 5 },
    }),
  );
  fixture.fixtures.verify = () =>
    Promise.resolve({ kind: "waiting", reason: "not yet staged" });
  try {
    const result = await fixture.run();
    assert.ok(
      result.actions.includes(
        `delivery:${FOREIGN_TARGET}:private_gate_runtime_delivery`,
      ),
      result.actions.join("\n"),
    );
    const row = await fixture.readWork();
    assert.equal(row.intent, null);
    assert.equal(row.nextStep, "delivery");
    assert.equal(row.blocker, null);
    assert.equal(fixture.rig.merges, 0);
    assert.equal(fixture.rig.writes, 1);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("enrolled launcher refuses a carried predecessor verdict and a mismatched saved merge intent", async (t) => {
  await t.step("predecessor review", async () => {
    const fixture = await enrolledFixture(
      "private-gate-carried",
      foreignRecord({
        nextStep: "work",
        wait: carriedMergeMarker(T0 + 1_000),
        counters: { attempts: 1, retries: 0, reviewRounds: 5 },
      }),
      [
        foreignReceipt({
          pullRequest: { number: FOREIGN_PR, head: SHA2, base: BASE },
        }),
      ],
    );
    try {
      const result = await fixture.run();
      assert.ok(
        result.actions.includes(
          `delivery:${FOREIGN_TARGET}:private_gate_current_head_review_required`,
        ),
        result.actions.join("\n"),
      );
      assert.equal(fixture.calls.length, 0);
      assert.equal(fixture.rig.merges, 0);
      assert.equal(fixture.rig.writes, 0);
    } finally {
      await fixture.cleanup();
    }
  });
  await t.step("wrong saved request", async () => {
    const fixture = await enrolledFixture(
      "private-gate-old-intent",
      foreignRecord({
        intent: {
          kind: "merge",
          key: mergeIntentKey(FOREIGN_PR, HEAD),
          startedAt: NOW - 1,
          branch: foreignRecord().target.branch,
          pr: FOREIGN_PR,
          expectedHead: HEAD,
          observedBase: BASE,
          requestId: "unrelated-review-request",
          resultId: "unrelated-review-result",
        },
      }),
    );
    try {
      const result = await fixture.run();
      assert.ok(
        result.actions.includes(
          `delivery:${FOREIGN_TARGET}:private_gate_merge_intent_changed`,
        ),
        result.actions.join("\n"),
      );
      assert.equal(fixture.calls.length, 0);
      assert.equal(fixture.rig.merges, 0);
      assert.equal(fixture.rig.writes, 0);
    } finally {
      await fixture.cleanup();
    }
  });
});

Deno.test("private gate launcher hands its exact stored intent to ordinary repair runtime for one merge", async () => {
  const nativeReview = foreignReceipt({
    id: await reviewReceiptId(reviewOperationKey(7, SHA3, 1), SHA3),
    pullRequest: { number: 7, head: SHA3, base: SHA1 },
  });
  const runtime = await ciFirstRig("private-gate-launcher-runtime", {
    identity: {
      repository: FOREIGN_REPO,
      id: FOREIGN_TARGET,
      issue: FOREIGN_TASK.issueNumber,
    },
    configOverrides: { adapter: { kind: "github" } },
    nextStep: "delivery",
    reviewRounds: 1,
    reviews: [nativeReview],
    checks: { [SHA3]: [] },
  });
  const { rig: launcher, github } = await makeRig(
    "private-gate-launcher-view",
    {
      defaultBranch: "development",
      branchTip: (branch) => branch === "development" ? SHA1 : SHA3,
      pull: foreignPullFacts({
        number: 7,
        state: "open",
        merged: false,
        headSha: SHA3,
        baseSha: SHA1,
        baseRef: "development",
        mergeCommitSha: null,
        mergeable: true,
        author: "ubiquity-sentinel[bot]",
      }),
      issueFacts: () => ({
        ...FOREIGN_TASK,
        author: OWNER_ISSUE_USER.login,
        authorId: OWNER_ISSUE_USER.id,
        labels: [],
      }),
    },
  );
  const modes: string[] = [];
  const gate: NonNullable<HostedAutonomyGitHubV1["privateGate"]> = {
    recordLanding: () => Promise.resolve(portOk(undefined)),
    evaluate: (subject, mode) => {
      modes.push(mode);
      assert.equal(subject.head, SHA3);
      assert.equal(subject.base, SHA1);
      assert.equal(subject.workId, FOREIGN_TARGET);
      assert.equal(subject.taskDigest, FOREIGN_TASK.digest);
      return passed(subject);
    },
  };
  Object.assign(runtime.rig.github, {
    readCommitParents: () => Promise.resolve(portOk([SHA1, SHA3])),
    readCommitTree: () => Promise.resolve(portOk(SHA2)),
  });
  const storage = runtime.rig.store;
  const clock = runtime.rig.clock;
  try {
    const publish = runtime.rig.github.candidatePullRequests.get(7);
    assert.ok(publish);
    runtime.rig.github.candidatePullRequests.set(7, {
      ...publish,
      body: `Resolves #${FOREIGN_TASK.issueNumber}`,
      author: "ubiquity-sentinel[bot]",
    });
    const originalReadIssue = runtime.rig.github.readIssue.bind(
      runtime.rig.github,
    );
    Object.assign(runtime.rig.github, {
      privateGate: gate,
      reviewerIdentity: "ubiquity-sentinel[bot]",
      publicationIdentity: "ubiquity-sentinel[bot]",
      readIssue: async (issueNumber: number) => {
        const issue = await originalReadIssue(issueNumber);
        return issue.ok && issue.value !== null
          ? portOk({
            ...issue.value,
            title: FOREIGN_TASK.title,
            body: FOREIGN_TASK.body,
          })
          : issue;
      },
      readCommitTree: () => Promise.resolve(portOk(SHA2)),
    });
    const sharedState = {
      ...launcher.state,
      readRepair: storage.readRepair.bind(storage),
      writeRepair: storage.writeRepair.bind(storage),
    };
    const result = await runDelivery(
      { ...launcher, state: sharedState },
      {
        ...github,
        privateGate: gate,
        privateGateChecks: () => Promise.resolve([]),
      },
      { clock },
    );
    assert.ok(
      result.actions.includes(
        `delivery:${FOREIGN_TARGET}:private_gate_runtime_merge_intent`,
      ),
      result.actions.join("\n"),
    );
    const admitted = taskRecord(await runtime.rig.snapshot(), FOREIGN_TARGET);
    assert.ok(admitted.intent?.kind === "merge");
    assert.equal(admitted.intent.requestId, nativeReview.requestId);
    assert.deepEqual(modes, ["verify"]);
    assert.equal(launcher.merges, 0);

    const runtimeResult = await runtime.rig.entry();
    assert.equal(
      runtime.rig.github.candidatePullRequests.get(7)?.state,
      "merged",
      JSON.stringify(runtimeResult),
    );
    assert.equal(
      runtime.rig.github.calls.filter((call) => call === "merge").length,
      1,
    );
    assert.ok(modes.includes("advance"));
    assert.ok(modes.filter((mode) => mode === "verify").length >= 2);
    assert.deepEqual(runtime.rig.github.reviewRequestIdentities, []);
  } finally {
    await Deno.remove(launcher.tmp, { recursive: true });
    await runtime.rig.ctx.cleanup();
  }
});
