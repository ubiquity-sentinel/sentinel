import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import {
  type IssueCandidateBoundV1,
  issueCandidateKey,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewStoreV1,
} from "../../src/contracts/issue-candidate-review.ts";
import { portOk } from "../../src/contracts/ports.ts";
import {
  type ReviewReceiptV1,
  reviewTaskStatementDigest,
} from "../../src/contracts/review-receipt.ts";
import {
  createIssueCandidateVerdictPublisher,
} from "../../src/github/candidate-verdict-publication.ts";
import { checkCandidateVerdictCapacity } from "../../src/github/candidate-verdict-evidence.ts";
import { GitHubPrAssociationsClient } from "../../src/github/client-pr-associations.ts";
import type { HttpTransportV1 } from "../../src/github/http.ts";
import { GitHubPortImpl } from "../../src/github/impl.ts";
import { DEFAULT_FINDING_CAP } from "../../src/github/port-contracts.ts";
import {
  parseReviewJournalBody,
  renderReviewJournalBody,
  reviewResultDigest,
  type ReviewResultV1,
} from "../../src/github/review-journal.ts";
import {
  completedReviewMatchesReceipt,
  reviewRecordId,
} from "../../src/github/review-normalize.ts";
import {
  candidateBranch,
  reviewOperationKey,
  reviewReceiptId,
} from "../../src/repair/keys.ts";
import { workRecord } from "../state/helpers.ts";
import {
  API,
  BASE,
  FINDINGS_RESULT,
  HEAD,
  jsonResponse,
  makeHarness,
  onlyReview,
  oversizedFindingsResult,
  PR,
  readyExecution,
} from "./codex-review-transport-helpers.ts";
import {
  FakeAuthProvider,
  FakeCooldownGate,
  FakeGitExecutor,
  issueWire,
  pullWire,
  REPO,
  REVIEWER,
  SHA3,
  SHA4,
  SHA5,
  T0,
} from "./helpers.ts";
import { inactiveNativeQueueFixture } from "./native-queue-fixture.ts";

class ReviewReadProbe extends GitHubPortImpl {
  // The merge adapter uses this ordinary fresh read by request id.
  evidence(receipt: ReviewReceiptV1) {
    return this.currentReviewEvidence(receipt.pullRequest.number, {
      expectedHead: receipt.pullRequest.head,
      review: receipt,
    });
  }
}

const ISSUE = 7;
const ROUND = 2;
const BASE_BRANCH = "development";
const TASK_TITLE = "Keep the account statement accurate";
const TASK_BODY = "Update the account statement when a deposit is posted.";

async function fixture(
  reviseResult: (result: ReviewResultV1) => ReviewResultV1 = (result) => result,
  options: {
    taskBody?: string;
    controllerRevision?: GitSha;
    round?: number;
    pr?: number;
    head?: GitSha;
    tree?: GitSha;
    priorIssuePublicationIdentity?: string;
    retiredOwnPr?: number;
  } = {},
) {
  const harness = makeHarness();
  const { store, clock } = harness;
  const pr = options.pr ?? PR;
  const head = options.head ?? HEAD;
  const tree = options.tree ?? SHA3;
  const round = options.round ?? ROUND;
  const controllerRevision = options.controllerRevision ?? SHA4;
  const taskText = {
    issueNumber: ISSUE,
    title: TASK_TITLE,
    body: options.taskBody ?? TASK_BODY,
  };
  const task = {
    ...taskText,
    digest: await reviewTaskStatementDigest(taskText),
  };
  const emptyRecord = workRecord(`issue:${ISSUE}`);
  const branch = candidateBranch(emptyRecord.id);
  const record = workRecord(emptyRecord.id, {
    repository: REPO,
    source: { kind: "issue", id: String(ISSUE), revision: BASE },
    related: { issueNumber: ISSUE, incidentId: null },
    // A work item can predate the active controller which reviewed this head.
    controller: { sha: SHA5 },
    target: {
      pr,
      ...(options.retiredOwnPr === undefined
        ? {}
        : { retiredOwnPr: options.retiredOwnPr }),
      branch,
      base: BASE,
      head,
      checkpoint: null,
      candidateState: {
        preserved: {
          operationKey: `impl:${"f".repeat(64)}`,
          head,
          base: BASE,
          ref: `refs/heads/sentinel-candidates/${"e".repeat(64)}`,
        },
        publishedHead: head,
      },
    },
    counters: { attempts: 2, retries: 1, reviewRounds: round },
  });
  const binding = {
    repository: REPO,
    taskId: record.id,
    issueNumber: ISSUE,
    taskDigest: task.digest,
    base: BASE,
    head,
    tree,
    controllerRevision,
  };
  const key = await issueCandidateKey(binding);
  const requestId = `issue-review:${key}`;
  const result = reviseResult({
    ...FINDINGS_RESULT,
    taskAcceptance: {
      issueNumber: ISSUE,
      taskDigest: task.digest,
      verdict: "fulfilled",
      evidence: ["The statement now includes the posted deposit."],
    },
  });
  const ready: IssueCandidateReadyV1 = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "ready",
    binding,
    reservationId: "c".repeat(64),
    requestId,
    round,
    requestedAt: T0 - 5000,
    completedAt: T0 - 1000,
    execution: readyExecution({ invocationId: requestId }),
    result,
    resultDigest: await reviewResultDigest(result),
  };
  const identity = {
    node_id: "TEST_REPOSITORY",
    name: REPO.name,
    owner: { login: REPO.owner },
  };
  const pull = pullWire({
    number: pr,
    body: `Resolves #${ISSUE}`,
    node_id: "TEST_PULL",
    draft: false,
    merged: false,
    head: { ref: branch, sha: head, repo: identity },
    base: { ref: BASE_BRANCH, sha: BASE, repo: identity },
    user: { login: REVIEWER, type: "Bot", node_id: "TEST_BOT" },
  });
  const issue = issueWire({
    number: ISSUE,
    title: TASK_TITLE,
    body: taskText.body,
  });
  const remote = {
    pull,
    issue,
    tree,
    refHead: head,
    omitReady: false,
    onIssueRead: undefined as (() => void) | undefined,
    priorPulls: new Map<number, Record<string, unknown>>(),
    priorTrees: new Map<GitSha, GitSha>(),
    ancestors: new Set<string>(),
  };
  const repoPath = `/repos/${REPO.owner}/${REPO.name}`;
  const writes = () => [store.creates, store.updates, store.submits];
  const http: HttpTransportV1 = (request) => {
    switch (new URL(request.url).pathname) {
      case `${repoPath}/pulls/${pr}`:
        return Promise.resolve(jsonResponse(200, remote.pull));
      case `${repoPath}/issues/${ISSUE}`:
        remote.onIssueRead?.();
        return Promise.resolve(jsonResponse(200, remote.issue));
      case `${repoPath}/git/commits/${head}`:
        return Promise.resolve(
          jsonResponse(200, { sha: head, tree: { sha: remote.tree } }),
        );
      case `${repoPath}/git/ref/heads/${branch}`:
        return Promise.resolve(jsonResponse(200, {
          ref: `refs/heads/${branch}`,
          object: { sha: remote.refHead },
        }));
      case `${repoPath}/pulls/${pr}/comments`:
        return Promise.resolve(jsonResponse(200, []));
      default: {
        const object = new URL(request.url).pathname;
        for (const [sha, oldTree] of remote.priorTrees) {
          if (object === `${repoPath}/git/commits/${sha}`) {
            return Promise.resolve(
              jsonResponse(200, { sha, tree: { sha: oldTree } }),
            );
          }
        }
        const prefix = `${repoPath}/pulls/`;
        const prior = remote.priorPulls.get(
          Number(new URL(request.url).pathname.slice(prefix.length)),
        );
        if (prior && new URL(request.url).pathname.startsWith(prefix)) {
          return Promise.resolve(jsonResponse(200, prior));
        }
        return store.handle(request);
      }
    }
  };
  const sidecar: { bound: IssueCandidateBoundV1 | null } = { bound: null };
  const priorReady = new Map<string, IssueCandidateReadyV1>();
  const durable: IssueCandidateReviewStoreV1 = {
    readBindings(repository, address) {
      assert.deepEqual(repository, REPO);
      assert.equal(address, key);
      return Promise.resolve(
        portOk(sidecar.bound === null ? [] : [sidecar.bound]),
      );
    },
    read(repository, address, phase) {
      assert.deepEqual(repository, REPO);
      if (address !== key) {
        return Promise.resolve(
          portOk(phase === "ready" ? priorReady.get(address) ?? null : null),
        );
      }
      return Promise.resolve(
        portOk(
          phase === "ready" && !remote.omitReady
            ? ready
            : phase === "bound"
            ? sidecar.bound
            : null,
        ),
      );
    },
    append() {
      throw new Error("the publisher cannot write candidate review state");
    },
  };
  const clientOptions = {
    repository: REPO,
    apiBaseUrl: API,
    http,
    auth: new FakeAuthProvider(),
    cooldownGate: new FakeCooldownGate(),
    clock,
  };
  const client = new GitHubPrAssociationsClient(clientOptions, null);
  const freshPublisher = () =>
    createIssueCandidateVerdictPublisher({
      client,
      reviewService: harness.freshTransport(),
      repository: REPO,
      controllerRevision,
      baseBranch: BASE_BRANCH,
      trustedPrAuthor: REVIEWER,
      readCommitAncestry: (ancestor: GitSha, descendant: GitSha) =>
        Promise.resolve(
          portOk(remote.ancestors.has(`${ancestor}:${descendant}`)),
        ),
      ...(options.priorIssuePublicationIdentity === undefined ? {} : {
        priorIssuePublicationIdentity: options.priorIssuePublicationIdentity,
      }),
      publisher: REVIEWER,
      findingCap: DEFAULT_FINDING_CAP,
      clock,
      store: durable,
    });
  const port = new ReviewReadProbe({
    ...clientOptions,
    nativeQueue: inactiveNativeQueueFixture(),
    git: new FakeGitExecutor(),
    reviewService: harness.freshTransport(),
    trustedPrAuthor: REVIEWER,
    trustedReviewer: REVIEWER,
    trustedResolutionAuthors: [],
  });
  const input = {
    record,
    task,
    ready,
    operationKey: reviewOperationKey(pr, head, round),
  };
  const publish = freshPublisher();
  return {
    harness,
    sidecar,
    priorReady,
    remote,
    input,
    publish,
    freshPublisher,
    port,
    writes,
  };
}

Deno.test("candidate verdict publishes original native execution as one exact-head App COMMENT and ordinary review readers recover it", async () => {
  const f = await fixture();
  const result = await f.publish(f.input);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  const { receipt, reviewId } = result.value;
  const standing = onlyReview(f.harness.store);
  assert.equal(standing.state, "commented");
  assert.equal(standing.id, reviewId);
  assert.equal(standing.head, HEAD);
  assert.equal(standing.body, f.harness.store.submittedBodies[0]);
  const journal = await parseReviewJournalBody(standing.body!);
  assert.equal(journal.phase, "ready");
  if (journal.phase !== "ready") return;
  assert.equal(journal.reviewId, reviewId);
  assert.equal(journal.prNumber, PR);
  assert.deepEqual(journal.execution, f.input.ready.execution);
  assert.deepEqual(journal.result, f.input.ready.result);
  assert.equal(receipt.id, await reviewReceiptId(f.input.operationKey, HEAD));
  assert.equal(receipt.requestId, reviewRecordId(f.input.operationKey));
  assert.notEqual(receipt.requestId, f.input.ready.requestId);
  assert.equal(receipt.resultId, f.input.ready.execution.resultId);
  assert.equal(receipt.submittedAt, f.input.ready.requestedAt);
  assert.equal(receipt.completedAt, f.input.ready.completedAt);
  assert.deepEqual(receipt.pullRequest, { number: PR, head: HEAD, base: BASE });
  assert.deepEqual(receipt.unresolvedSeverities, ["P1"]);
  assert.equal(receipt.taskAcceptance?.taskDigest, f.input.task.digest);

  const byKey = await f.port.observeReview({
    operationKey: f.input.operationKey,
    prNumber: PR,
    head: HEAD,
  });
  assert.equal(byKey.ok && byKey.value.status, "completed");
  const byId = await f.port.evidence(receipt);
  assert.equal(
    byId.ok && byId.normalized !== null &&
      completedReviewMatchesReceipt(byId.normalized, receipt),
    true,
  );
  assert.deepEqual(f.writes(), [1, 1, 1]);
  assert.equal(f.harness.sessions.length, 0);
});

Deno.test("candidate verdict reconciles lost create, update and submit and adopts the same bound id after restart", async () => {
  const f = await fixture();
  Object.assign(f.harness.store, {
    lostCreate: true,
    lostUpdate: true,
    lostSubmit: true,
  });
  const published = await f.publish(f.input);
  assert.equal(published.ok, true, JSON.stringify(published));
  if (!published.ok) return;
  const ready = f.input.ready;
  f.sidecar.bound = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "bound",
    binding: ready.binding,
    reservationId: ready.reservationId,
    requestId: ready.requestId,
    round: ready.round,
    requestedAt: ready.requestedAt,
    readyDigest: await canonicalStringifySha256(ready),
    pullRequestNumber: PR,
    reviewId: published.value.reviewId,
    boundAt: T0,
  };
  assert.deepEqual(await f.freshPublisher()(f.input), published);
  assert.deepEqual(f.writes(), [1, 1, 1]);
  assert.equal(f.harness.sessions.length, 0);

  f.harness.store.reviews.clear();
  assert.equal((await f.freshPublisher()(f.input)).ok, false);
  assert.deepEqual(f.writes(), [1, 1, 1]);
});

Deno.test("candidate verdict leaves an unconfirmed create ambiguous after one attempt", async () => {
  const f = await fixture();
  Object.assign(f.harness.store, {
    lostCreate: true,
    lostCreateApplies: false,
  });
  assert.equal((await f.publish(f.input)).ok, false);
  assert.deepEqual(f.writes(), [1, 0, 0]);
});

Deno.test("candidate verdict preflight applies the standing journal byte bound before publication", async () => {
  const ordinary = await fixture();
  assert.deepEqual(
    await checkCandidateVerdictCapacity(ordinary.input.ready, REVIEWER),
    portOk(undefined),
  );

  const large = await fixture((result) => ({
    ...result,
    findings: oversizedFindingsResult().findings.map((finding) => ({
      ...finding,
      priority: 1,
    })),
  }));
  const capacity = await checkCandidateVerdictCapacity(
    large.input.ready,
    REVIEWER,
  );
  assert.equal(capacity.ok, false);
  assert.deepEqual(large.harness.store.requests, []);
  assert.deepEqual(await large.publish(large.input), capacity);
  assert.deepEqual(large.writes(), [0, 0, 0]);
});

Deno.test("candidate verdict rechecks its deadline immediately before every effect", async () => {
  const expired = await fixture();
  assert.equal(
    (await expired.publish({ ...expired.input, deadline: T0 })).ok,
    false,
  );
  assert.deepEqual(expired.harness.store.requests, []);

  for (const effect of [0, 1, 2]) {
    const f = await fixture();
    const deadline = T0 + 1000;
    let reads = 0;
    f.remote.onIssueRead = () => {
      if (reads++ === effect) f.harness.clock.advance(1000);
    };
    const held = await f.publish({ ...f.input, deadline });
    assert.equal(
      !held.ok && held.error.detail,
      "candidate verdict publication deadline reached",
    );
    assert.deepEqual(
      f.writes(),
      [1, 2, 3].map((stage) => stage <= effect ? 1 : 0),
    );
    const resumed = await f.freshPublisher()({
      ...f.input,
      deadline: deadline + 1000,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.deepEqual(f.writes(), [1, 1, 1]);
    assert.equal(f.harness.sessions.length, 0);
  }
});

for (const change of ["task", "controller"] as const) {
  Deno.test(`candidate verdict reuses a proved superseded pending draft after ${change} changes`, async () => {
    const old = await fixture();
    const updatesBeforeExpiry = change === "task" ? 1 : 0;
    let reads = 0;
    old.remote.onIssueRead = () => {
      if (reads++ === 1 + updatesBeforeExpiry) old.harness.clock.advance(1000);
    };
    const first = await old.publish({ ...old.input, deadline: T0 + 1000 });
    assert.equal(first.ok, false);
    assert.deepEqual(old.writes(), [1, updatesBeforeExpiry, 0]);
    const oldDraft = structuredClone(onlyReview(old.harness.store));
    assert.equal(oldDraft.state, "pending");

    const updated = await fixture(undefined, {
      round: ROUND + 1,
      ...(change === "task"
        ? { taskBody: `${TASK_BODY} Include the reference.` }
        : { controllerRevision: SHA5 }),
    });
    updated.harness.store.reviews.set(oldDraft.id, oldDraft);
    updated.harness.store.nextId = oldDraft.id + 1;
    assert.equal(
      (await updated.publish(updated.input)).ok,
      false,
      "the draft alone cannot establish trusted lineage",
    );
    assert.deepEqual(updated.writes(), [0, 0, 0]);
    updated.priorReady.set(
      await issueCandidateKey(old.input.ready.binding),
      old.input.ready,
    );
    const pending = await parseReviewJournalBody(oldDraft.body!);
    if (pending.phase === "intent") {
      const exact = oldDraft.body;
      oldDraft.body = renderReviewJournalBody({
        ...pending,
        requestId: reviewRecordId(pending.operationKey),
      });
      assert.equal(
        (await updated.publish(updated.input)).ok,
        false,
        "a standalone legacy intent has no prior native identity",
      );
      assert.deepEqual(updated.writes(), [0, 0, 0]);
      oldDraft.body = exact;
    }
    const published = await updated.freshPublisher()(updated.input);
    assert.equal(published.ok, true, JSON.stringify(published));
    if (!published.ok) return;
    assert.equal(published.value.reviewId, oldDraft.id);
    assert.equal(onlyReview(updated.harness.store).state, "commented");
    assert.equal(
      published.value.receipt.taskAcceptance?.taskDigest,
      updated.input.task.digest,
    );
    assert.deepEqual(updated.writes(), [0, 1, 1]);
  });
}

Deno.test("candidate verdict retires a verified H1 draft before commenting on its corrected H2", async () => {
  const original = await fixture();
  let reads = 0;
  original.remote.onIssueRead = () => {
    if (reads++ === 2) original.harness.clock.advance(1000);
  };
  assert.equal(
    (await original.publish({ ...original.input, deadline: T0 + 1000 })).ok,
    false,
  );
  assert.deepEqual(original.writes(), [1, 1, 0]);
  const pending = structuredClone(onlyReview(original.harness.store));
  assert.equal(pending.state, "pending");

  const taskBody = `${TASK_BODY} Include the transaction reference.`;
  const rejected = await fixture((result) => ({
    ...result,
    findings: result.findings.map((finding) => ({ ...finding, priority: 0 })),
  }), { taskBody, round: ROUND + 1 });
  assert.equal((await rejected.publish(rejected.input)).ok, false);
  const corrected = await fixture(undefined, {
    head: SHA5,
    tree: SHA4,
    taskBody,
    round: ROUND + 2,
  });
  corrected.harness.store.reviews.set(pending.id, pending);
  corrected.harness.store.nextId = pending.id + 1;
  for (const row of [original.input.ready, rejected.input.ready]) {
    corrected.priorReady.set(await issueCandidateKey(row.binding), row);
  }
  corrected.remote.priorTrees.set(HEAD, SHA3);
  assert.equal(
    (await corrected.publish(corrected.input)).ok,
    false,
    "ancestry must be proved before changing a pending review",
  );
  assert.deepEqual(corrected.writes(), [0, 0, 0]);

  corrected.remote.ancestors.add(`${HEAD}:${SHA5}`);
  corrected.harness.store.lostUpdate = true;
  let correctedReads = 0;
  corrected.remote.onIssueRead = () => {
    if (correctedReads++ === 2) corrected.harness.clock.advance(1000);
  };
  const interrupted = await corrected.freshPublisher()({
    ...corrected.input,
    deadline: T0 + 1000,
  });
  assert.equal(
    !interrupted.ok && interrupted.error.detail,
    "candidate verdict publication deadline reached",
  );
  assert.deepEqual(corrected.writes(), [0, 1, 0]);
  assert.equal(pending.state, "pending");
  corrected.harness.store.lostSubmit = true;
  const published = await corrected.freshPublisher()(corrected.input);
  assert.equal(published.ok, true, JSON.stringify(published));
  if (!published.ok) return;
  assert.notEqual(published.value.reviewId, pending.id);
  assert.equal(published.value.receipt.pullRequest.head, SHA5);
  assert.equal(
    published.value.receipt.taskAcceptance?.taskDigest,
    corrected.input.task.digest,
  );
  assert.equal(pending.head, HEAD);
  assert.equal(pending.state, "commented");
  const retired = await parseReviewJournalBody(pending.body!);
  assert.equal(retired.phase, "ready");
  if (retired.phase !== "ready") return;
  assert.equal(retired.result.verdict, "unavailable");
  assert.equal(retired.result.taskAcceptance ?? null, null);
  assert.equal(retired.execution, null);
  assert.deepEqual(corrected.writes(), [1, 2, 2]);
});

Deno.test("candidate verdict binds a genuine replacement while retaining the retired PR binding", async () => {
  const old = await fixture();
  const original = await old.publish(old.input);
  assert.equal(original.ok, true);
  if (!original.ok) return;
  const ready = old.input.ready;
  const bound: IssueCandidateBoundV1 = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "bound",
    binding: ready.binding,
    reservationId: ready.reservationId,
    requestId: ready.requestId,
    round: ready.round,
    requestedAt: ready.requestedAt,
    readyDigest: await canonicalStringifySha256(ready),
    pullRequestNumber: PR,
    reviewId: original.value.reviewId,
    boundAt: T0,
  };
  const replacementPr = PR + 1;
  const updated = await fixture(undefined, {
    pr: replacementPr,
    retiredOwnPr: PR,
  });
  updated.sidecar.bound = bound;
  updated.remote.priorPulls.set(PR, { ...old.remote.pull });
  assert.equal(
    (await updated.publish(updated.input)).ok,
    false,
    "an open predecessor cannot retire",
  );
  assert.deepEqual(updated.writes(), [0, 0, 0]);

  updated.remote.priorPulls.set(PR, { ...old.remote.pull, state: "closed" });
  const published = await updated.freshPublisher()(updated.input);
  assert.equal(published.ok, true, JSON.stringify(published));
  if (!published.ok) return;
  assert.equal(published.value.receipt.pullRequest.number, replacementPr);
  assert.deepEqual(updated.sidecar.bound, bound);
  assert.deepEqual(updated.writes(), [1, 1, 1]);
});

Deno.test("current App signs the verdict on a previously numbered authenticated prior-publisher PR", async () => {
  const prior = "github-actions[bot]";
  const f = await fixture(undefined, { priorIssuePublicationIdentity: prior });
  f.remote.pull.user = { ...(f.remote.pull.user as object), login: prior };
  const result = await f.publish(f.input);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.equal(onlyReview(f.harness.store).author, REVIEWER);
  assert.equal(result.value.receipt.observedReviewer, REVIEWER);
});

Deno.test("candidate verdict publication coalesces overlapping attempts on one pull request", async () => {
  const f = await fixture();
  const pending = f.publish(f.input);
  const duplicate = await f.publish(f.input);
  assert.equal(duplicate.ok, false);
  const published = await pending;
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.deepEqual(f.writes(), [1, 1, 1]);
});

Deno.test("candidate verdict reuses an exact older candidate receipt in the current PR operation slot", async () => {
  const f = await fixture();
  const record = f.input.record;
  const operationKey = reviewOperationKey(PR, HEAD, ROUND + 1);
  const published = await f.publish({
    ...f.input,
    record: {
      ...record,
      counters: { ...record.counters, reviewRounds: ROUND + 1 },
    },
    operationKey,
  });
  assert.equal(published.ok, true, JSON.stringify(published));
  if (!published.ok) return;
  assert.equal(published.value.receipt.requestId, reviewRecordId(operationKey));
  assert.equal(
    published.value.receipt.resultId,
    f.input.ready.execution.resultId,
  );
  assert.equal(f.harness.sessions.length, 0);
});

Deno.test("candidate verdict preserves the bound journal across task A to B to A", async () => {
  const f = await fixture();
  const published = await f.publish(f.input);
  assert.equal(published.ok, true);
  if (!published.ok) return;
  const { ready, record } = f.input;
  f.sidecar.bound = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "bound",
    binding: ready.binding,
    reservationId: ready.reservationId,
    requestId: ready.requestId,
    round: ready.round,
    requestedAt: ready.requestedAt,
    readyDigest: await canonicalStringifySha256(ready),
    pullRequestNumber: PR,
    reviewId: published.value.reviewId,
    boundAt: T0,
  };
  const body = onlyReview(f.harness.store).body;
  const b = await fixture((result) => ({
    ...result,
    findings: result.findings.map((finding) => ({ ...finding, priority: 0 })),
  }), { taskBody: `${TASK_BODY} Also include a chart.`, round: ROUND + 1 });
  assert.equal((await b.publish(b.input)).ok, false);
  const operationKey = reviewOperationKey(PR, HEAD, ROUND + 1);
  const recovered = await f.freshPublisher()({
    ...f.input,
    operationKey,
    record: {
      ...record,
      counters: { ...record.counters, reviewRounds: ROUND + 1 },
    },
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  if (!recovered.ok) return;
  const { receipt, reviewId } = recovered.value;
  assert.equal(reviewId, published.value.reviewId);
  assert.equal(receipt.id, await reviewReceiptId(operationKey, HEAD));
  assert.equal(receipt.requestId, published.value.receipt.requestId);
  assert.equal(receipt.resultId, published.value.receipt.resultId);
  assert.equal(onlyReview(f.harness.store).body, body);
  const reread = await f.port.evidence(receipt);
  assert.ok(reread.ok && reread.normalized !== null);
  assert.equal(completedReviewMatchesReceipt(reread.normalized, receipt), true);
  assert.deepEqual(f.writes(), [1, 1, 1]);
  assert.equal(f.harness.sessions.length, 0);
});

Deno.test("candidate verdict refuses a changed pending body and a duplicate matching review", async () => {
  const changed = await fixture();
  changed.harness.store.tamperUpdates = true;
  assert.equal((await changed.publish(changed.input)).ok, false);
  assert.equal((await changed.freshPublisher()(changed.input)).ok, false);
  assert.deepEqual(changed.writes(), [1, 1, 0]);

  const duplicate = await fixture();
  assert.equal((await duplicate.publish(duplicate.input)).ok, true);
  const original = onlyReview(duplicate.harness.store);
  const journal = await parseReviewJournalBody(original.body!);
  assert.equal(journal.phase, "ready");
  if (journal.phase !== "ready") return;
  const id = original.id + 1;
  duplicate.harness.store.reviews.set(id, {
    ...original,
    id,
    state: "pending",
    submittedAt: null,
    body: renderReviewJournalBody({ ...journal, reviewId: id }),
  });
  assert.equal((await duplicate.freshPublisher()(duplicate.input)).ok, false);
  assert.deepEqual(duplicate.writes(), [1, 1, 1]);
});

Deno.test("candidate verdict attaches the reviewed base even after the configured PR base branch advances", async () => {
  const f = await fixture();
  f.remote.pull.base = { ...(f.remote.pull.base as object), sha: SHA5 };
  const result = await f.publish(f.input);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.equal(result.value.receipt.pullRequest.base, BASE);
  assert.notEqual(result.value.receipt.pullRequest.base, SHA5);
  const merge = await f.port.mergePullRequest({
    pullRequestNumber: PR,
    expectedHead: HEAD,
    expectedBase: BASE,
    review: result.value.receipt,
  });
  assert.deepEqual(
    merge,
    portOk({
      outcome: "blocked",
      reason: "base_mismatch",
      head: HEAD,
    }),
  );
  assert.deepEqual(f.writes(), [1, 1, 1]);
});

Deno.test("candidate verdict refuses stale or unowned live pull requests and source issues before writing", async () => {
  const failures: Array<
    (value: Awaited<ReturnType<typeof fixture>>["remote"]) => void
  > = [
    (remote) => {
      remote.pull.draft = true;
    },
    (remote) => {
      delete remote.pull.draft;
    },
    (remote) => {
      remote.pull.state = "closed";
    },
    (remote) => {
      remote.pull.user = { ...(remote.pull.user as object), type: "User" };
    },
    (remote) => {
      remote.pull.body = "Resolves #8";
    },
    (remote) => {
      remote.pull.head = { ...(remote.pull.head as object), sha: SHA5 };
    },
    (remote) => {
      remote.pull.base = { ...(remote.pull.base as object), ref: "other" };
    },
    (remote) => {
      remote.pull.head = {
        ...(remote.pull.head as object),
        repo: {
          node_id: "OTHER",
          name: REPO.name,
          owner: { login: REPO.owner },
        },
      };
    },
    (remote) => {
      remote.issue.body = "new task";
    },
    (remote) => {
      remote.tree = SHA5;
    },
    (remote) => {
      remote.refHead = SHA5;
    },
    (remote) => {
      remote.omitReady = true;
    },
  ];
  for (const change of failures) {
    const f = await fixture();
    change(f.remote);
    assert.equal((await f.publish(f.input)).ok, false, change.toString());
    assert.deepEqual(f.writes(), [0, 0, 0]);
  }
});

Deno.test("candidate verdict refuses open P0, absent acceptance and changed controller or execution", async () => {
  const p0 = await fixture((result) => ({
    ...result,
    findings: result.findings.map((finding) => ({ ...finding, priority: 0 })),
  }));
  const noAcceptance = await fixture(({ taskAcceptance: _, ...result }) =>
    result
  );
  const unfulfilled = await fixture((result) => ({
    ...result,
    taskAcceptance: { ...result.taskAcceptance!, verdict: "not_fulfilled" },
  }));
  for (const f of [p0, noAcceptance, unfulfilled]) {
    assert.equal((await f.publish(f.input)).ok, false);
    assert.deepEqual(f.writes(), [0, 0, 0]);
  }
  const f = await fixture();
  const ready = f.input.ready;
  assert.equal(
    (await f.publish({
      ...f.input,
      ready: {
        ...ready,
        binding: { ...ready.binding, controllerRevision: SHA5 },
      },
    })).ok,
    false,
  );
  assert.equal(
    (await f.publish({
      ...f.input,
      ready: {
        ...ready,
        execution: { ...ready.execution, ownerRunId: "other-owner" },
      },
    })).ok,
    false,
  );
  assert.deepEqual(f.writes(), [0, 0, 0]);
});
