import assert from "node:assert/strict";
import { asGitSha, asWorkItemId } from "../../src/contracts/brands.ts";
import {
  issueCandidateKey,
  parseIssueCandidateReviewRowV1,
} from "../../src/contracts/issue-candidate-review.ts";

Deno.test("a review attempt records the submission and settlement deadlines before it can expire", async () => {
  const binding = {
    repository: { owner: "example", name: "library", installationId: 2 },
    taskId: asWorkItemId("issue-2"),
    issueNumber: 2,
    taskDigest: "a".repeat(64),
    base: asGitSha("1".repeat(40)),
    head: asGitSha("2".repeat(40)),
    tree: asGitSha("3".repeat(40)),
    controllerRevision: asGitSha("4".repeat(40)),
  };
  const key = await issueCandidateKey(binding);
  const intent = {
    version: "v2",
    kind: "issue_candidate_review",
    phase: "intent",
    binding,
    reservationId: "c".repeat(64),
    requestId: "issue-review:" + key,
    round: 1,
    requestedAt: 100,
    attempt: { key, previousKey: null, latestStartAt: 110, settleBy: 130 },
  };
  assert.deepEqual(parseIssueCandidateReviewRowV1(intent), intent);
  const dead = {
    ...intent,
    phase: "dead",
    reason: "settle_deadline_expired",
    deadAt: 130,
    runningDigest: "d".repeat(64),
  };
  assert.deepEqual(parseIssueCandidateReviewRowV1(dead), dead);
  assert.deepEqual(
    parseIssueCandidateReviewRowV1({ ...dead, runningDigest: null }),
    { ...dead, runningDigest: null },
  );
  assert.throws(() => parseIssueCandidateReviewRowV1({ ...dead, deadAt: 129 }));
  assert.throws(() =>
    parseIssueCandidateReviewRowV1({
      ...intent,
      attempt: { ...intent.attempt, settleBy: 109 },
    })
  );
  assert.throws(() =>
    parseIssueCandidateReviewRowV1({
      ...intent,
      requestId: "issue-review:" + "0".repeat(64),
    })
  );
});
