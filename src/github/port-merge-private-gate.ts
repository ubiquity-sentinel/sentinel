/** Native merge backstop for an enrolled target. */
import type { GitSha } from "../contracts/brands.ts";
import type {
  GitHubChecksV1,
  GitHubIssueV1,
  GitHubPullRequestV1,
  MergeRequestV1,
  PortResultV1,
} from "../contracts/ports.ts";
import type { PrivateGateDeliveryPortV1 } from "../contracts/private-gate.ts";
import {
  reviewTaskStatementDigest,
  type ReviewTaskStatementV1,
} from "../contracts/review-receipt.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import {
  evaluatePrivateGate,
  privateGateRequiredChecksState,
  privateGateTargetCheckState,
} from "../repair/private-gate-target-checks.ts";
import type { PrivateGateMergeProofV1 } from "../contracts/private-gate.ts";
import {
  isLocalRepairIssue,
  issueAuthorAdmitted,
} from "../repair/issue-admission.ts";

export async function verifyPrivateGateForNativeMerge(
  repository: RepositoryIdentityV1,
  gate: PrivateGateDeliveryPortV1,
  proof: PrivateGateMergeProofV1 | undefined,
  request: MergeRequestV1,
  pull: GitHubPullRequestV1,
  task: ReviewTaskStatementV1 | null | "unavailable",
  requiredCheckNames: string[],
  reads: {
    checks(sha: GitSha): Promise<PortResultV1<GitHubChecksV1>>;
    tree(sha: GitSha): Promise<PortResultV1<GitSha | null>>;
    pull(number: number): Promise<PortResultV1<GitHubPullRequestV1 | null>>;
    issue(number: number): Promise<PortResultV1<GitHubIssueV1 | null>>;
  },
): Promise<
  "checks_pending" | "checks_failed" | "review_required" | "conflict" | {
    tree: GitSha;
  }
> {
  if (
    proof?.reference === undefined || task === null || task === "unavailable"
  ) {
    return "checks_pending";
  }
  const evaluated = await evaluatePrivateGate(
    gate,
    {
      workId: proof.workId,
      pullNumber: pull.number,
      issueNumber: task.issueNumber,
      taskDigest: task.digest,
      base: request.expectedBase,
      head: request.expectedHead,
      baseRef: pull.baseRef,
      headRef: pull.headRef,
    },
    "verify",
    repository,
  );
  if (evaluated.kind !== "passed") {
    return evaluated.kind === "failed" ? "checks_failed" : "checks_pending";
  }
  const { tree, expectedJobs } = evaluated.receipt.request.binding;
  if (tree !== proof.tree) return "checks_pending";
  const authorization = proof.reference;
  if (
    evaluated.receipt.request.key !== authorization.requestKey ||
    evaluated.receipt.run.id !== authorization.runId ||
    evaluated.receipt.run.attempt !== authorization.attempt
  ) return "checks_pending";
  // The native merge has already proved base ancestry, so the exact target
  // merge tree must equal the current candidate commit's immutable tree.
  const expected = await reads.tree(request.expectedHead);
  if (!expected.ok || expected.value !== tree) return "checks_pending";
  const checks = await reads.checks(request.expectedHead);
  if (!checks.ok || checks.value.head !== request.expectedHead) {
    return "checks_pending";
  }
  const state = privateGateTargetCheckState(repository, checks.value.checks);
  if (state.kind !== "ready") {
    return state.kind === "failed" ? "checks_failed" : "checks_pending";
  }
  const required = privateGateRequiredChecksState(
    requiredCheckNames,
    checks.value.checks,
    expectedJobs,
  );
  if (required !== "pass") {
    return required === "failed" ? "checks_failed" : "checks_pending";
  }
  const [freshPull, freshIssue] = await Promise.all([
    reads.pull(pull.number),
    reads.issue(task.issueNumber),
  ]);
  if (!freshPull.ok || !freshIssue.ok) return "checks_pending";
  const live = freshPull.value;
  if (
    live === null || live.state !== "open" || live.number !== pull.number ||
    live.base !== request.expectedBase || live.head !== request.expectedHead ||
    live.author !== pull.author || live.baseRef !== pull.baseRef ||
    live.headRef !== pull.headRef || live.body !== pull.body
  ) return "conflict";
  const issue = freshIssue.value;
  if (
    issue === null || issue.state !== "open" ||
    issue.number !== task.issueNumber ||
    !issueAuthorAdmitted(issue) || !isLocalRepairIssue(issue) ||
    await reviewTaskStatementDigest({
        issueNumber: issue.number,
        title: issue.title,
        body: issue.body,
      }) !== task.digest
  ) return "review_required";
  return { tree };
}
