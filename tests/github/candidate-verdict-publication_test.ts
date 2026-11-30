import assert from "node:assert/strict";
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
) {
  const harness = makeHarness();
  const { store, clock } = harness;
  const taskText = { issueNumber: ISSUE, title: TASK_TITLE, body: TASK_BODY };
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
      pr: PR,
      branch,
      base: BASE,
      head: HEAD,
      checkpoint: null,
      candidateState: {
        preserved: {
          operationKey: `impl:${"f".repeat(64)}`,
          head: HEAD,
          base: BASE,
          ref: `refs/heads/sentinel-candidates/${"e".repeat(64)}`,
        },
        publishedHead: HEAD,
      },
    },
    counters: { attempts: 2, retries: 1, reviewRounds: ROUND },
  });
  const binding = {
    repository: REPO,
    taskId: record.id,
    issueNumber: ISSUE,
    taskDigest: task.digest,
    base: BASE,
    head: HEAD,
    tree: SHA3,
    controllerRevision: SHA4,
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
    round: ROUND,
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
    number: PR,
    body: `Resolves #${ISSUE}`,
    node_id: "TEST_PULL",
    draft: false,
    merged: false,
    head: { ref: branch, sha: HEAD, repo: identity },
    base: { ref: BASE_BRANCH, sha: BASE, repo: identity },
    user: { login: REVIEWER, type: "Bot", node_id: "TEST_BOT" },
  });
  const issue = issueWire({
    number: ISSUE,
    title: TASK_TITLE,
    body: TASK_BODY,
  });
  const remote = {
    pull,
    issue,
    tree: SHA3,
    refHead: HEAD,
    omitReady: false,
    onIssueRead: undefined as (() => void) | undefined,
  };
  const repoPath = `/repos/${REPO.owner}/${REPO.name}`;
  const writes = () => [store.creates, store.updates, store.submits];
  const http: HttpTransportV1 = (request) => {
    switch (new URL(request.url).pathname) {
      case `${repoPath}/pulls/${PR}`:
        return Promise.resolve(jsonResponse(200, remote.pull));
      case `${repoPath}/issues/${ISSUE}`:
        remote.onIssueRead?.();
        return Promise.resolve(jsonResponse(200, remote.issue));
      case `${repoPath}/git/commits/${HEAD}`:
        return Promise.resolve(
          jsonResponse(200, { sha: HEAD, tree: { sha: remote.tree } }),
        );
      case `${repoPath}/git/ref/heads/${branch}`:
        return Promise.resolve(jsonResponse(200, {
          ref: `refs/heads/${branch}`,
          object: { sha: remote.refHead },
        }));
      case `${repoPath}/pulls/${PR}/comments`:
        return Promise.resolve(jsonResponse(200, []));
      default:
        return store.handle(request);
    }
  };
  const sidecar: { bound: IssueCandidateBoundV1 | null } = { bound: null };
  const durable: IssueCandidateReviewStoreV1 = {
    read(repository, address, phase) {
      assert.deepEqual(repository, REPO);
      assert.equal(address, key);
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
      controllerRevision: SHA4,
      baseBranch: BASE_BRANCH,
      trustedPrAuthor: REVIEWER,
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
    operationKey: reviewOperationKey(PR, HEAD, ROUND),
  };
  const publish = freshPublisher();
  return {
    harness,
    sidecar,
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
