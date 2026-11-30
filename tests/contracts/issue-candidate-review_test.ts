import assert from "node:assert/strict";
import { asGitSha, asWorkItemId } from "../../src/contracts/brands.ts";
import {
  issueCandidateKey,
  parseIssueCandidateReviewRowV1,
} from "../../src/contracts/issue-candidate-review.ts";

Deno.test("unpublished issue review owns the complete input and has no PR identity", async () => {
  const binding = {
    repository: { owner: "example", name: "target", installationId: 1 },
    taskId: asWorkItemId("issue-9"),
    issueNumber: 9,
    taskDigest: "a".repeat(64),
    base: asGitSha("1".repeat(40)),
    head: asGitSha("2".repeat(40)),
    tree: asGitSha("3".repeat(40)),
    controllerRevision: asGitSha("4".repeat(40)),
  };
  const key = await issueCandidateKey(binding);
  const row = {
    version: "v1",
    kind: "issue_candidate_review",
    phase: "intent",
    binding,
    reservationId: "b".repeat(64),
    requestId: `issue-review:${key}`,
    round: 1,
    requestedAt: 10,
  };
  assert.deepEqual(parseIssueCandidateReviewRowV1(row), row);
  for (
    const change of [
      { base: asGitSha("5".repeat(40)) },
      { head: asGitSha("6".repeat(40)) },
      { tree: asGitSha("7".repeat(40)) },
      { taskDigest: "c".repeat(64) },
      { controllerRevision: asGitSha("8".repeat(40)) },
    ]
  ) {
    assert.notEqual(await issueCandidateKey({ ...binding, ...change }), key);
  }
  assert.throws(() =>
    parseIssueCandidateReviewRowV1({ ...row, pullRequestNumber: 0 })
  );
  assert.throws(() =>
    parseIssueCandidateReviewRowV1({ ...row, version: "v2" })
  );
});
