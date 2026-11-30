import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import { reviewReceiptId } from "../repair/keys.ts";
import {
  candidateReviewOperationRound,
  candidateVerdictIntentBody,
  candidateVerdictJournal,
  type PublicationOptions,
  type Publish,
  type PublishInput,
  readCandidateEvidence,
  readPublicationPull,
} from "./candidate-verdict-evidence.ts";
import {
  proveSupersededCandidateDraft,
  readExactCandidateReview,
  retireCandidateDraft,
  type SupersededCandidateDraft,
} from "./candidate-verdict-draft.ts";
import {
  parseReviewJournalBody,
  renderReviewJournalBody,
  type ReviewJournalIntentV1,
  type ReviewJournalV1,
} from "./review-journal.ts";
import {
  deriveReviewReceiptV1,
  normalizeReviewObservation,
} from "./review-normalize.ts";
import type { GitHubReviewWireV1 } from "./wire.ts";

/** Attach a durable native verdict to a real PR through the ordinary review journal. */
export function createIssueCandidateVerdictPublisher(
  options: PublicationOptions,
): Publish {
  const active = new Set<number>();
  return async (input) => {
    if (input.deadline !== undefined && !Number.isSafeInteger(input.deadline)) {
      return portError("invalid", "candidate verdict deadline is invalid");
    }
    const number = input.record.target.pr;
    const branch = input.record.target.branch;
    if (
      number === null || !Number.isSafeInteger(number) || number <= 0 || !branch
    ) {
      return portError(
        "invalid",
        "candidate verdict requires a real pull request",
      );
    }
    if (active.has(number)) {
      return portError("conflict", "candidate verdict publication is active");
    }
    active.add(number);
    try {
      return await publishVerdict(options, input, number, branch);
    } finally {
      active.delete(number);
    }
  };
}

type StandingReview =
  & { review: GitHubReviewWireV1 }
  & (
    | { phase: "intent" | "ready" }
    | SupersededCandidateDraft
  );

async function matchStandingReview(
  reviews: GitHubReviewWireV1[],
  intent: ReviewJournalIntentV1,
  intentBody: string,
  readyBody: (reviewId: number) => string,
  maySupersede: (
    review: GitHubReviewWireV1,
    journal: ReviewJournalV1,
  ) => Promise<SupersededCandidateDraft | null>,
): Promise<PortResultV1<StandingReview | null>> {
  let match: StandingReview | null = null;
  const legacyIntentBody = renderReviewJournalBody(intent);
  for (const review of reviews) {
    if (review.author !== intent.publisher) continue;
    const pending = review.state === "pending" && review.submittedAt === null;
    const commented = review.state === "commented" &&
      review.submittedAt !== null;
    const journal = await parseReviewJournalBody(review.body ?? "").catch(() =>
      null
    );
    if (
      journal === null ||
      (journal.operationKey !== intent.operationKey &&
        journal.requestId !== intent.requestId)
    ) {
      if (match === null && journal !== null && pending) {
        const superseded = await maySupersede(review, journal);
        if (superseded !== null) {
          match = { review, ...superseded };
          continue;
        }
      }
      // An unproved draft could be another operation or a damaged copy of
      // this verdict. The only safe overwrite has exact known provenance.
      if (
        review.state === "pending" ||
        (journal === null && review.commitSha === intent.expectedHead)
      ) {
        return portError(
          "conflict",
          "candidate verdict review history is ambiguous",
        );
      }
      continue;
    }
    if (match !== null || review.commitSha !== intent.expectedHead) {
      return portError(
        "conflict",
        "candidate verdict review history is ambiguous",
      );
    }
    if (
      journal.phase === "intent" && pending &&
      (review.body === intentBody || review.body === legacyIntentBody)
    ) {
      match = { review, phase: "intent" };
    } else if (
      journal.phase === "ready" && (pending || commented) &&
      review.body === readyBody(review.id)
    ) {
      match = { review, phase: "ready" };
    } else {
      return portError(
        "conflict",
        "candidate verdict review differs from durable evidence",
      );
    }
  }
  return portOk(match);
}

async function publishVerdict(
  options: PublicationOptions,
  input: PublishInput,
  number: number,
  branch: string,
): ReturnType<Publish> {
  const { operationKey: lookupOperationKey, deadline } = input;
  const expired = () =>
    deadline !== undefined && options.clock.now() >= deadline;
  const deadlineError = () =>
    portError("unavailable", "candidate verdict publication deadline reached");
  if (expired()) return deadlineError();
  const evidence = await readCandidateEvidence(options, input, number);
  if (!evidence.ok) return evidence;
  const { ready, boundReviewId, retiredPullNumber } = evidence.value;
  const { repository, head, base, tree } = ready.binding;
  const { client, publisher } = options;
  // Keep the request identity of a standing bound COMMENT when the repair
  // counter advances. The local receipt still uses the current lookup slot.
  let operationKey = lookupOperationKey;
  let boundBody: string | null = null;
  if (boundReviewId !== null) {
    const bound = await client.readPullReview(number, boundReviewId);
    if (!bound.ok) return bound;
    const standing = bound.value;
    const journal = await parseReviewJournalBody(standing?.body ?? "").catch(
      () => null,
    );
    const round = journal === null
      ? null
      : candidateReviewOperationRound(journal.operationKey, number, head);
    if (
      standing === null || standing.id !== boundReviewId ||
      standing.author !== publisher ||
      standing.commitSha !== head || standing.state !== "commented" ||
      standing.submittedAt === null ||
      journal?.phase !== "ready" || round === null || round < ready.round ||
      round > input.record.counters.reviewRounds
    ) {
      return portError(
        "conflict",
        "bound candidate verdict review does not authenticate its original operation",
      );
    }
    operationKey = journal.operationKey;
    boundBody = standing.body;
  }
  const { intent, readyBody } = candidateVerdictJournal(
    ready,
    publisher,
    number,
    operationKey,
  );
  const { requestId } = intent;
  const intentBody = candidateVerdictIntentBody(ready, intent);
  // GitHub supplies the id on create. Prove the bounded journal fits for any
  // possible id before creating the pending review.
  try {
    readyBody(Number.MAX_SAFE_INTEGER);
    if (boundReviewId !== null && boundBody !== readyBody(boundReviewId)) {
      return portError(
        "conflict",
        "bound candidate verdict body differs from durable evidence",
      );
    }
  } catch {
    return portError(
      "unavailable",
      "candidate verdict exceeds the review journal bound",
    );
  }
  const live = () =>
    readPublicationPull(options, ready, number, branch, deadline);
  if (retiredPullNumber !== null) {
    const retired = await readPublicationPull(
      options,
      ready,
      retiredPullNumber,
      branch,
      deadline,
      "closed",
    );
    if (!retired.ok) return retired;
  }
  const treeRead = await client.readCommitTree(head);
  if (!treeRead.ok) return treeRead;
  const ref = await client.readRef(`refs/heads/${branch}`);
  if (!ref.ok) return ref;
  if (treeRead.value !== tree || ref.value?.sha !== head) {
    return portError("conflict", "published candidate tree or branch changed");
  }
  const list = async () => {
    const reviews = await client.readReviews(number);
    if (!reviews.ok) return reviews;
    const matching = await matchStandingReview(
      reviews.value,
      intent,
      intentBody,
      readyBody,
      (review, journal) =>
        proveSupersededCandidateDraft(
          options,
          ready,
          intent,
          input.record.counters.reviewRounds,
          review,
          journal,
          deadline,
        ),
    );
    if (!matching.ok) return matching;
    return portOk({ matching: matching.value, reviews: reviews.value });
  };
  let found = await list();
  if (!found.ok) return found;
  const guard = await live();
  if (!guard.ok) return guard;
  if (boundReviewId !== null) {
    const standing = found.value.matching?.review;
    if (standing?.id !== boundReviewId || standing.state !== "commented") {
      return portError(
        "conflict",
        "bound candidate verdict review no longer stands",
      );
    }
  }
  if (found.value.matching?.phase === "retire") {
    const superseded = found.value.matching;
    const retired = await retireCandidateDraft(
      options,
      number,
      superseded.review.id,
      superseded,
      async () => {
        const current = await live();
        if (!current.ok) return current;
        return expired() ? deadlineError() : portOk(undefined);
      },
    );
    if (!retired.ok) return retired;
    found = await list();
    if (!found.ok) return found;
    const current = await live();
    if (!current.ok) return current;
  }
  if (found.value.matching === null) {
    if (expired()) return deadlineError();
    const created = await client.createPendingReview(number, head, intentBody);
    found = await list();
    if (!found.ok) return found;
    if (found.value.matching === null) {
      return created.ok
        ? portError("unavailable", "candidate verdict create was not confirmed")
        : created;
    }
    if (
      created.ok && created.value.status === "applied" &&
      created.value.review.id !== found.value.matching.review.id
    ) {
      return portError(
        "conflict",
        "candidate verdict create returned a different review id",
      );
    }
  }
  const { review, phase } = found.value.matching;
  if (phase === "retire") {
    return portError(
      "unavailable",
      "superseded draft retirement is not standing",
    );
  }
  const reviewId = review.id;
  const body = readyBody(reviewId);
  const readExact = (expectedBody: string) =>
    readExactCandidateReview(
      client,
      number,
      reviewId,
      publisher,
      head,
      expectedBody,
    );
  let standing = await readExact(phase === "ready" ? body : review.body!);
  if (!standing.ok) return standing;
  if (phase !== "ready") {
    if (standing.value.state !== "pending") {
      return portError(
        "conflict",
        "candidate verdict intent is no longer pending",
      );
    }
    const current = await live();
    if (!current.ok) return current;
    if (expired()) return deadlineError();
    const updated = await client.updatePendingReview(number, reviewId, body);
    standing = await readExact(body);
    if (!standing.ok) return updated.ok ? standing : updated;
  }
  if (standing.value.state === "pending") {
    const current = await live();
    if (!current.ok) return current;
    if (expired()) return deadlineError();
    const submitted = await client.submitReview(number, reviewId, body);
    standing = await readExact(body);
    if (!standing.ok) return submitted.ok ? standing : submitted;
    if (standing.value.state !== "commented") {
      return submitted.ok
        ? portError(
          "unavailable",
          "candidate verdict COMMENT was not confirmed",
        )
        : submitted;
    }
  }
  const pull = await live();
  if (!pull.ok) return pull;
  const final = await list();
  if (!final.ok) return final;
  if (
    final.value.matching?.review.id !== reviewId ||
    final.value.matching.review.state !== "commented"
  ) {
    return portError(
      "unavailable",
      "candidate verdict COMMENT does not stand on the pull request",
    );
  }
  const service = await options.reviewService.readReview({
    operationKey,
    requestId,
    prNumber: number,
  });
  if (!service.ok) return service;
  if (
    service.value.githubReviewId !== reviewId ||
    service.value.requestId !== requestId
  ) {
    return portError(
      "conflict",
      "candidate verdict service read a different review",
    );
  }
  const comments = await client.readReviewComments(number);
  if (!comments.ok) return comments;
  const observed = await normalizeReviewObservation({
    request: { operationKey, prNumber: number, head },
    service: service.value,
    repository,
    expectedOperationKey: operationKey,
    pullRequest: pull.value,
    reviews: final.value.reviews,
    comments: comments.value,
    expectedReviewer: publisher,
    findingCap: options.findingCap,
    receivedAt: options.clock.now(),
  });
  if (!observed.ok) return observed;
  if (observed.value.status !== "completed") {
    return portError(
      "unavailable",
      "candidate verdict lacks completed review evidence",
    );
  }
  const receipt = deriveReviewReceiptV1(observed.value, {
    operationKey,
    submittedAt: ready.requestedAt,
    prNumber: number,
    expectedHead: head,
    expectedBase: base,
    expectedReviewer: publisher,
  }, repository);
  return portOk({
    reviewId,
    receipt: {
      ...receipt,
      id: await reviewReceiptId(lookupOperationKey, head),
    },
  });
}
