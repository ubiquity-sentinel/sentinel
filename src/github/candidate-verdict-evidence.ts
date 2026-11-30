import type { GitSha } from "../contracts/brands.ts";
import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import {
  issueCandidateAttemptKey,
  type IssueCandidateBoundV1,
  type IssueCandidateReadyV1,
  type IssueCandidateReviewPortV1,
  type IssueCandidateReviewStoreV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import {
  type Clock,
  type GitHubPullRequestV1,
  portError,
  portOk,
  type PortResultV1,
} from "../contracts/ports.ts";
import {
  checkReviewTaskStatement,
  reviewTaskAcceptanceRefusal,
  reviewTaskStatementDigest,
} from "../contracts/review-task-acceptance.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import { tryParse } from "../contracts/validation.ts";
import { reviewOperationKey } from "../repair/keys.ts";
import { sameRepositoryIdentity } from "../repair/loop-records.ts";
import type { GitHubPrAssociationsClient } from "./client-pr-associations.ts";
import { DEFAULT_HTTP_DEADLINE_MS } from "./http.ts";
import {
  renderReviewJournalBody,
  type ReviewJournalIntentV1,
  reviewResultDigest,
} from "./review-journal.ts";
import { reviewRecordId } from "./review-normalize.ts";
import type { ReviewServiceTransportV1 } from "./review-service.ts";

export type Publish = IssueCandidateReviewPortV1["publish"];
export type PublishInput = Parameters<Publish>[0];
export type PublicationOptions = {
  client: Pick<
    GitHubPrAssociationsClient,
    | "readAssociationPull"
    | "readPullRequest"
    | "readIssue"
    | "readCommitTree"
    | "readRef"
    | "readReviews"
    | "readPullReview"
    | "readReviewComments"
    | "createPendingReview"
    | "updatePendingReview"
    | "submitReview"
  >;
  reviewService: Pick<ReviewServiceTransportV1, "readReview">;
  repository: RepositoryIdentityV1;
  controllerRevision: GitSha;
  baseBranch: string;
  trustedPrAuthor: string;
  priorIssuePublicationIdentity?: string;
  readCommitAncestry?: (
    ancestor: GitSha,
    descendant: GitSha,
    deadline: number,
  ) => Promise<PortResultV1<boolean>>;
  publisher: string;
  findingCap: number;
  clock: Clock;
  store: IssueCandidateReviewStoreV1;
};

export function candidateReviewOperationRound(
  operationKey: string,
  prNumber: number,
  head: GitSha,
): number | null {
  const first = reviewOperationKey(prNumber, head);
  if (operationKey === first) return 1;
  const prefix = `${first}:attempt-`;
  if (!operationKey.startsWith(prefix)) return null;
  const round = Number(operationKey.slice(prefix.length));
  return Number.isSafeInteger(round) && round >= 2 &&
      operationKey === reviewOperationKey(prNumber, head, round)
    ? round
    : null;
}

export function candidateVerdictJournal(
  ready: IssueCandidateReadyV1,
  publisher: string,
  prNumber: number,
  operationKey: string,
) {
  const { repository, head, base } = ready.binding;
  // The PR request ID locates the journal. The execution carries the original
  // native invocation ID derived from the candidate tuple.
  const intent: ReviewJournalIntentV1 = {
    version: "v1",
    phase: "intent",
    repository: { owner: repository.owner, name: repository.name },
    prNumber,
    expectedHead: head,
    expectedBase: base,
    operationKey,
    publisher,
    requestId: reviewRecordId(operationKey),
    requestedAt: ready.requestedAt,
  };
  return {
    intent,
    readyBody: (reviewId: number) =>
      renderReviewJournalBody({
        ...intent,
        phase: "ready",
        reviewId,
        execution: ready.execution,
        result: ready.result,
        resultDigest: ready.resultDigest,
        completedAt: ready.completedAt,
      }),
  };
}

export function candidateVerdictIntentBody(
  ready: IssueCandidateReadyV1,
  intent: ReviewJournalIntentV1,
): string {
  // A pending draft can identify its exact local native result even before
  // GitHub assigns a review ID. The submitted journal uses its PR request ID.
  return renderReviewJournalBody({ ...intent, requestId: ready.requestId });
}

/** Test the V1 byte bound before the candidate can cause any publication. */
export function checkCandidateVerdictCapacity(
  ready: IssueCandidateReadyV1,
  expectedReviewer: string,
): Promise<PortResultV1<void>> {
  // Size-only values cover all supported IDs and the widest current attempt,
  // which can exceed the native round when an earlier exact result is reused.
  const widest = Number.MAX_SAFE_INTEGER;
  const envelope = candidateVerdictJournal(
    ready,
    expectedReviewer,
    widest,
    reviewOperationKey(widest, ready.binding.head, widest),
  );
  try {
    envelope.readyBody(widest);
    return Promise.resolve(portOk(undefined));
  } catch {
    return Promise.resolve(portError(
      "unavailable",
      "candidate verdict exceeds the review journal bound",
    ));
  }
}

export async function readCandidateEvidence(
  options: PublicationOptions,
  { record, ready, task, operationKey }: PublishInput,
  prNumber: number,
): Promise<
  PortResultV1<{
    ready: IssueCandidateReadyV1;
    boundReviewId: number | null;
    retiredPullNumber: number | null;
  }>
> {
  const parsed = tryParse(parseIssueCandidateReviewRowV1, ready);
  const checkedTask = await checkReviewTaskStatement(task);
  if (!parsed.ok || parsed.value.phase !== "ready" || !checkedTask.ok) {
    return portError("invalid", "candidate verdict evidence is malformed");
  }
  const verified = parsed.value;
  const binding = verified.binding;
  const candidate = record.target.candidateState;
  if (
    !sameRepositoryIdentity(options.repository, binding.repository) ||
    !sameRepositoryIdentity(record.repository, binding.repository) ||
    binding.taskId !== record.id ||
    record.source.kind !== "issue" ||
    record.source.id !== String(binding.issueNumber) ||
    record.related.issueNumber !== binding.issueNumber ||
    record.related.incidentId !== null ||
    binding.taskDigest !== checkedTask.statement.digest ||
    binding.controllerRevision !== options.controllerRevision ||
    record.target.retiredOwnPr === prNumber ||
    record.target.head !== binding.head ||
    record.target.base !== binding.base ||
    candidate?.publishedHead !== binding.head ||
    candidate.preserved?.head !== binding.head ||
    candidate.preserved.base !== binding.base ||
    verified.round > record.counters.reviewRounds ||
    operationKey !==
      reviewOperationKey(
        prNumber,
        binding.head,
        record.counters.reviewRounds,
      ) ||
    options.clock.now() < verified.completedAt ||
    verified.resultDigest !== await reviewResultDigest(verified.result)
  ) {
    return portError("conflict", "candidate verdict identity mismatch");
  }
  const refusal = reviewTaskAcceptanceRefusal({
    issueNumber: binding.issueNumber,
    task: checkedTask.statement,
    acceptance: verified.result.taskAcceptance,
  });
  if (
    refusal !== null ||
    verified.result.findings.some((finding) => finding.priority === 0) ||
    verified.result.findings.length > options.findingCap
  ) {
    return portError(
      "conflict",
      "candidate verdict does not authorize publication",
    );
  }
  const key = await issueCandidateAttemptKey(verified);
  if (verified.requestId !== `issue-review:${key}`) {
    return portError(
      "conflict",
      "candidate native invocation does not bind its tuple",
    );
  }
  const durable = await options.store.read(binding.repository, key, "ready");
  if (!durable.ok) return durable;
  if (
    durable.value === null ||
    canonicalStringify(durable.value) !== canonicalStringify(verified)
  ) {
    return portError(
      "conflict",
      "candidate native verdict does not match durable evidence",
    );
  }
  const bindings = await readCandidateVerdictBindings(
    options.store,
    verified,
    prNumber,
    record.target.retiredOwnPr,
  );
  if (!bindings.ok) return bindings;
  return portOk({
    ready: verified,
    boundReviewId: bindings.value.current?.reviewId ?? null,
    retiredPullNumber: bindings.value.predecessor?.pullRequestNumber ?? null,
  });
}

export async function readCandidateVerdictBindings(
  store: IssueCandidateReviewStoreV1,
  ready: IssueCandidateReadyV1,
  prNumber: number,
  retiredOwnPr: number | undefined,
): Promise<
  PortResultV1<{
    current: IssueCandidateBoundV1 | null;
    predecessor: IssueCandidateBoundV1 | null;
  }>
> {
  const key = await issueCandidateAttemptKey(ready);
  const repository = ready.binding.repository;
  const history = store.readBindings
    ? await store.readBindings(repository, key)
    : await store.read(repository, key, "bound");
  if (!history.ok) return history;
  const rows = Array.isArray(history.value)
    ? history.value
    : history.value === null
    ? []
    : [history.value];
  const digest = await canonicalStringifySha256(ready);
  const byNumber = new Map<number, IssueCandidateBoundV1>();
  for (const row of rows) {
    if (
      row.phase !== "bound" || byNumber.has(row.pullRequestNumber) ||
      row.requestId !== ready.requestId ||
      row.reservationId !== ready.reservationId ||
      row.round !== ready.round || row.requestedAt !== ready.requestedAt ||
      row.boundAt < ready.completedAt || row.readyDigest !== digest ||
      canonicalStringify(row.binding) !== canonicalStringify(ready.binding) ||
      canonicalStringify(row.attempt ?? null) !==
        canonicalStringify(ready.attempt ?? null)
    ) {
      return portError(
        "conflict",
        "candidate verdict pull request binding is inconsistent",
      );
    }
    byNumber.set(row.pullRequestNumber, row);
  }
  const current = byNumber.get(prNumber) ?? null;
  if (retiredOwnPr === prNumber) {
    return portError(
      "conflict",
      "retired pull cannot receive a candidate verdict",
    );
  }
  if (current !== null) {
    const currentDigest = await canonicalStringifySha256(current);
    if (
      rows.some((row) =>
        row.phase === "bound" && row.previousBindingDigest === currentDigest
      )
    ) {
      return portError(
        "conflict",
        "candidate verdict already moved to a replacement",
      );
    }
    return portOk({ current, predecessor: null });
  }
  if (rows.length === 0) return portOk({ current: null, predecessor: null });
  const predecessor = retiredOwnPr === undefined
    ? undefined
    : byNumber.get(retiredOwnPr);
  if (!store.readBindings || predecessor === undefined) {
    return portError(
      "conflict",
      "candidate verdict replacement lacks verified predecessor binding",
    );
  }
  const previousDigest = await canonicalStringifySha256(predecessor);
  if (
    rows.some((row) =>
      row.phase === "bound" && row.previousBindingDigest === previousDigest
    )
  ) {
    return portError(
      "conflict",
      "candidate verdict predecessor already has a replacement",
    );
  }
  return portOk({ current: null, predecessor });
}

export function candidatePullAuthorMatches(
  author: string | null,
  trusted: string | undefined,
  prior: string | undefined,
  numbered: boolean,
): boolean {
  return trusted !== undefined &&
    (author === trusted ||
      (numbered && prior !== undefined && author === prior));
}

export async function readPublicationPull(
  options: PublicationOptions,
  ready: IssueCandidateReadyV1,
  number: number,
  branch: string,
  deadline?: number,
  state: "open" | "closed" = "open",
): Promise<PortResultV1<GitHubPullRequestV1>> {
  const { client, repository, trustedPrAuthor, baseBranch, clock } = options;
  const { issueNumber, taskDigest, head } = ready.binding;
  const native = await client.readAssociationPull(
    number,
    Math.min(
      deadline ?? Number.MAX_SAFE_INTEGER,
      clock.now() + DEFAULT_HTTP_DEADLINE_MS,
    ),
  );
  if (native.status !== "complete") {
    return portError(
      native.status === "invalid" ? "conflict" : "unavailable",
      "candidate pull request identity unavailable",
    );
  }
  const associated = native.value;
  if (
    associated.number !== number ||
    (state === "open" && associated.draft !== false) ||
    associated.state !== state || associated.author.type !== "Bot" ||
    !candidatePullAuthorMatches(
      associated.author.login,
      trustedPrAuthor,
      options.priorIssuePublicationIdentity,
      true,
    ) ||
    associated.headRef !== branch ||
    associated.baseRef !== baseBranch || associated.head !== head ||
    associated.baseRepository.owner !== repository.owner ||
    associated.baseRepository.name !== repository.name ||
    associated.headRepository?.nodeId !== associated.baseRepository.nodeId ||
    associated.headRepository.owner !== repository.owner ||
    associated.headRepository.name !== repository.name
  ) {
    return portError("conflict", "candidate pull request identity mismatch");
  }
  const pull = await client.readPullRequest(number);
  if (!pull.ok) return pull;
  if (
    pull.value === null || pull.value.number !== number ||
    pull.value.state !== state || pull.value.mergeSha !== null ||
    pull.value.head !== head || pull.value.headRef !== branch ||
    pull.value.baseRef !== baseBranch || pull.value.base !== associated.base ||
    pull.value.author !== associated.author.login ||
    pull.value.body !== `Resolves #${issueNumber}`
  ) {
    return portError(
      "conflict",
      "candidate pull request does not bind the reviewed issue and head",
    );
  }
  if (state === "closed") return portOk(pull.value);
  // The configured base branch may have advanced. The journal retains the
  // original reviewed base, which cannot authorize merge against the new base.
  const issue = await client.readIssue(issueNumber);
  if (!issue.ok) return issue;
  if (
    issue.value?.number !== issueNumber || issue.value.state !== "open" ||
    await reviewTaskStatementDigest({
        issueNumber,
        title: issue.value.title,
        body: issue.value.body,
      }) !== taskDigest
  ) {
    return portError(
      "conflict",
      "candidate source issue changed since native review",
    );
  }
  return portOk(pull.value);
}
