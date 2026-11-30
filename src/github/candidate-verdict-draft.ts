import {
  issueCandidateAttemptKey,
  type IssueCandidateReadyV1,
} from "../contracts/issue-candidate-review.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import { reviewTaskAcceptanceRefusal } from "../contracts/review-task-acceptance.ts";
import { sameRepositoryIdentity } from "../repair/loop-records.ts";
import {
  candidateReviewOperationRound,
  candidateVerdictIntentBody,
  candidateVerdictJournal,
  type PublicationOptions,
} from "./candidate-verdict-evidence.ts";
import { DEFAULT_HTTP_DEADLINE_MS } from "./http.ts";
import {
  renderReviewJournalBody,
  type ReviewJournalIntentV1,
  type ReviewJournalV1,
  reviewResultDigest,
  type ReviewResultV1,
} from "./review-journal.ts";
import type { GitHubReviewWireV1 } from "./wire.ts";

export type SupersededCandidateDraft =
  | { phase: "superseded" }
  | {
    phase: "retire";
    head: GitSha;
    pendingBody: string;
    retirementBody: string;
  };

const RETIRED_DRAFT_RESULT: ReviewResultV1 = {
  verdict: "unavailable",
  summary: "This draft was superseded before its verdict was published.",
  findings: [],
};

/** Authenticate the archived verdict and confirm which write the draft permits. */
export async function proveSupersededCandidateDraft(
  options: PublicationOptions,
  current: IssueCandidateReadyV1,
  currentIntent: ReviewJournalIntentV1,
  prRound: number,
  review: GitHubReviewWireV1,
  journal: ReviewJournalV1,
  deadline?: number,
): Promise<SupersededCandidateDraft | null> {
  const head = review.commitSha;
  if (
    review.author !== options.publisher || review.state !== "pending" ||
    review.submittedAt !== null || head === null ||
    journal.expectedHead !== head ||
    journal.phase === "running" ||
    journal.prNumber !== currentIntent.prNumber ||
    journal.operationKey === currentIntent.operationKey
  ) return null;
  const priorRound = candidateReviewOperationRound(
    journal.operationKey,
    journal.prNumber,
    head,
  );
  if (priorRound === null || priorRound >= prRound) return null;
  const requestId = journal.phase === "ready" && journal.execution !== null
    ? journal.execution.invocationId
    : journal.requestId;
  const key = /^issue-review:([0-9a-f]{64})$/.exec(requestId)?.[1];
  if (!key || requestId === current.requestId) return null;
  const read = await options.store.read(
    current.binding.repository,
    key,
    "ready",
  );
  if (!read.ok || read.value?.phase !== "ready") return null;
  const prior = read.value;
  const { binding } = prior;
  const expected = current.binding;
  const sameHead = head === expected.head;
  if (
    prior.requestId !== requestId || prior.round > priorRound ||
    key !== await issueCandidateAttemptKey(prior) ||
    !sameRepositoryIdentity(binding.repository, expected.repository) ||
    binding.taskId !== expected.taskId ||
    binding.issueNumber !== expected.issueNumber ||
    binding.base !== expected.base || binding.head !== head ||
    (sameHead && binding.tree !== expected.tree) ||
    prior.result.verdict === "unavailable" ||
    prior.result.findings.some((finding) => finding.priority === 0) ||
    reviewTaskAcceptanceRefusal({
        issueNumber: binding.issueNumber,
        task: { issueNumber: binding.issueNumber, digest: binding.taskDigest },
        acceptance: prior.result.taskAcceptance,
      }) !== null ||
    prior.resultDigest !== await reviewResultDigest(prior.result) ||
    (binding.taskDigest === expected.taskDigest &&
      binding.controllerRevision === expected.controllerRevision)
  ) return null;
  const previous = candidateVerdictJournal(
    prior,
    options.publisher,
    journal.prNumber,
    journal.operationKey,
  );
  let exactOriginal: string;
  try {
    exactOriginal = journal.phase === "intent"
      ? candidateVerdictIntentBody(prior, previous.intent)
      : previous.readyBody(review.id);
  } catch {
    return null;
  }
  if (sameHead) {
    return review.body === exactOriginal ? { phase: "superseded" } : null;
  }

  // A review's commit cannot be retargeted. Keep this disposition on the old
  // commit. The native key allows recovery after an interrupted retirement.
  const retirementBody = renderReviewJournalBody({
    ...previous.intent,
    requestId: prior.requestId,
    phase: "ready",
    reviewId: review.id,
    completedAt: prior.completedAt,
    result: RETIRED_DRAFT_RESULT,
    resultDigest: await reviewResultDigest(RETIRED_DRAFT_RESULT),
    execution: null,
  });
  const pendingBody = review.body;
  if (pendingBody !== exactOriginal && pendingBody !== retirementBody) {
    return null;
  }
  const now = options.clock.now();
  const until = Math.min(
    deadline ?? Number.MAX_SAFE_INTEGER,
    now + DEFAULT_HTTP_DEADLINE_MS,
  );
  if (!options.readCommitAncestry || now >= until) return null;
  const tree = await options.client.readCommitTree(head);
  if (!tree.ok || tree.value !== binding.tree || options.clock.now() >= until) {
    return null;
  }
  const ancestry = await options.readCommitAncestry(head, expected.head, until);
  return ancestry.ok && ancestry.value
    ? { phase: "retire", head, pendingBody, retirementBody }
    : null;
}
import type { GitSha } from "../contracts/brands.ts";

export async function readExactCandidateReview(
  client: PublicationOptions["client"],
  number: number,
  reviewId: number,
  publisher: string,
  head: GitSha,
  body: string,
): Promise<PortResultV1<GitHubReviewWireV1>> {
  const standing = await client.readPullReview(number, reviewId);
  if (!standing.ok) return standing;
  const review = standing.value;
  if (
    review === null || review.id !== reviewId || review.author !== publisher ||
    review.commitSha !== head || review.body !== body ||
    (review.state === "pending"
      ? review.submittedAt !== null
      : review.state !== "commented" || review.submittedAt === null)
  ) {
    return portError(
      "unavailable",
      "candidate verdict review readback did not match",
    );
  }
  return portOk(review);
}

/** Finish the verified old draft on its original commit, even after a lost reply. */
export async function retireCandidateDraft(
  options: PublicationOptions,
  number: number,
  reviewId: number,
  draft: Extract<SupersededCandidateDraft, { phase: "retire" }>,
  beforeEffect: () => Promise<PortResultV1<void>>,
): Promise<PortResultV1<void>> {
  const { client, publisher } = options;
  const readExact = (body: string) =>
    readExactCandidateReview(
      client,
      number,
      reviewId,
      publisher,
      draft.head,
      body,
    );
  let standing = await readExact(draft.pendingBody);
  if (!standing.ok) return standing;
  if (draft.pendingBody !== draft.retirementBody) {
    if (standing.value.state !== "pending") {
      return portError("conflict", "superseded draft is no longer pending");
    }
    const allowed = await beforeEffect();
    if (!allowed.ok) return allowed;
    const updated = await client.updatePendingReview(
      number,
      reviewId,
      draft.retirementBody,
    );
    standing = await readExact(draft.retirementBody);
    if (!standing.ok) return updated.ok ? standing : updated;
  }
  if (standing.value.state === "commented") return portOk(undefined);
  const allowed = await beforeEffect();
  if (!allowed.ok) return allowed;
  const submitted = await client.submitReview(
    number,
    reviewId,
    draft.retirementBody,
  );
  standing = await readExact(draft.retirementBody);
  if (!standing.ok) return submitted.ok ? standing : submitted;
  if (standing.value.state !== "commented") {
    return submitted.ok
      ? portError(
        "unavailable",
        "superseded draft retirement was not confirmed",
      )
      : submitted;
  }
  return portOk(undefined);
}
