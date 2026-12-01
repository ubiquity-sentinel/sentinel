import { canonicalStringifySha256 } from "../contracts/canonical.ts";
import {
  type PrivateGateCommentStateV1,
  type PrivateGateReceiptV1,
  type PrivateGateRequestV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
} from "../contracts/private-gate.ts";
import {
  requireGateOpenPull,
  requirePrivateGateRequest,
} from "./private-gate-native.ts";
import {
  gateFailure,
  gateObject,
  gatePositiveId,
  PRIVATE_GATE_API,
  type PrivateGateRepoRead,
} from "./private-gate-read.ts";
import { requireCurrentGateRun } from "./private-gate-verification.ts";

export interface PrivateGateCommentAuthor {
  /** Native numeric Bot user ID, distinct from the GitHub App ID. */
  id: number;
  login: string;
  appId?: number;
}

type GateComment = { id: number; body: string };

function commentScope(
  target: PrivateGateRepoRead,
  request: PrivateGateRequestV1,
  author: PrivateGateCommentAuthor,
) {
  if (
    !gatePositiveId(author.id) || !author.login.endsWith("[bot]") ||
    (author.appId !== undefined && !gatePositiveId(author.appId))
  ) gateFailure("comment_mismatch");
  const { binding } = request;
  const issue = `/issues/${binding.pullNumber}`;
  const issueUrl = PRIVATE_GATE_API + target.root + issue;
  const marker = commentMarker(request);

  function owned(value: unknown): GateComment | null {
    const row = gateObject(value);
    const user = gateObject(row.user);
    if (
      typeof row.body !== "string" ||
      row.body.split("\n", 1)[0] !== marker ||
      (user.id !== author.id && user.login !== author.login)
    ) return null;
    if (
      !gatePositiveId(row.id) || user.id !== author.id ||
      user.login !== author.login || user.type !== "Bot" ||
      typeof row.issue_url !== "string" ||
      row.issue_url.toLowerCase() !== issueUrl.toLowerCase() ||
      (author.appId !== undefined && row.performed_via_github_app != null &&
        gateObject(row.performed_via_github_app).id !== author.appId)
    ) gateFailure("comment_mismatch");
    return { id: row.id, body: row.body };
  }
  return { issue, marker, owned };
}

function commentPath(id: number): string {
  return `/issues/comments/${id}`;
}

export async function privateGateCommentDeleted(
  target: PrivateGateRepoRead,
  request: PrivateGateRequestV1,
  id: number,
  author: PrivateGateCommentAuthor,
): Promise<boolean> {
  if (!gatePositiveId(id)) gateFailure("comment_mismatch");
  const { owned } = commentScope(target, request, author);
  const response = await target.request("GET", commentPath(id));
  if (response.status === 200) {
    if (owned(target.responseJson(response))?.id !== id) {
      gateFailure("comment_mismatch");
    }
    return false;
  }
  if (response.status !== 404) gateFailure("github_unavailable");
  return true;
}

function commentMarker({ binding }: PrivateGateRequestV1): string {
  return `<!-- sentinel-private-gate:v1:${binding.target.id}:${binding.pullNumber}:${binding.head} -->`;
}

function privateGateCommentBody(
  request: PrivateGateRequestV1,
  run: PrivateGateRunV1,
  outcome: PrivateGateReceiptV1["outcome"],
  marker: string,
): string {
  const { base, tree } = request.binding;
  return [
    marker,
    "",
    `Sentinel private CI gate ${outcome}.`,
    "",
    `Tested base \`${base}\``,
    `Tree \`${tree.slice(0, 12)}\``,
    `[Gate run](${privateGateRunUrl(request, run)})`,
  ].join("\n");
}

export function privateGateCommentDigests(
  request: PrivateGateRequestV1,
  claim: PrivateGateCommentStateV1,
): Promise<string[]> {
  // Legacy claims omitted the verdict. Either exact body proves identity
  // before adoption, while the authenticated run alone decides merge credit.
  const outcomes = claim.outcome === undefined
    ? (["passed", "failed"] as const)
    : [claim.outcome];
  return Promise.all(outcomes.map((outcome) =>
    canonicalStringifySha256(
      privateGateCommentBody(
        request,
        claim.run,
        outcome,
        commentMarker(request),
      ),
    )
  ));
}

async function standingGateComments(
  target: PrivateGateRepoRead,
  issue: string,
  owned: (value: unknown) => GateComment | null,
  bodies: readonly string[],
  replaces?: number,
): Promise<GateComment[]> {
  const standing = (await target.pages(issue + "/comments"))
    .map(owned).filter((comment) => comment !== null)
    .sort((left, right) => left.id - right.id);
  if (
    standing.some((comment, index) => comment.id === standing[index - 1]?.id)
  ) {
    gateFailure("incomplete_listing");
  }
  const digests = new Set(bodies);
  for (const row of standing) {
    if (
      row.id === replaces ||
      !digests.has(await canonicalStringifySha256(row.body))
    ) {
      gateFailure("comment_mismatch");
    }
  }
  return await Promise.all(
    standing.map((row) => readBackGateComment(target, owned, row)),
  );
}

async function readBackGateComment(
  target: PrivateGateRepoRead,
  owned: (value: unknown) => GateComment | null,
  expected: GateComment,
): Promise<GateComment> {
  const observed = owned(await target.json(commentPath(expected.id)));
  if (observed?.id !== expected.id || observed.body !== expected.body) {
    gateFailure("comment_mismatch");
  }
  return observed;
}

async function removeDuplicateGateComments(
  target: PrivateGateRepoRead,
  comments: readonly GateComment[],
  beforeCleanup: () => Promise<void>,
): Promise<void> {
  for (const comment of comments) {
    await beforeCleanup();
    const path = commentPath(comment.id);
    const removed = await target.request("DELETE", path);
    if (removed.status !== 204 && removed.status !== 404) {
      gateFailure("github_unavailable");
    }
    if ((await target.request("GET", path)).status !== 404) {
      gateFailure("comment_mismatch");
    }
  }
}

/** Recover the exact prior effect without requiring its run to still be active. */
export async function recoverPrivateGateComment(
  target: PrivateGateRepoRead,
  request: PrivateGateRequestV1,
  claim: PrivateGateCommentStateV1,
  author: PrivateGateCommentAuthor,
  beforeCleanup: () => Promise<void>,
): Promise<number | null> {
  if (claim.key !== request.key || claim.settled || claim.commentId !== null) {
    gateFailure("comment_mismatch");
  }
  const { issue, owned } = commentScope(target, request, author);
  const [comment, ...duplicates] = await standingGateComments(
    target,
    issue,
    owned,
    [
      ...await privateGateCommentDigests(request, claim),
      ...(claim.previousBodies ?? []),
    ],
    claim.replaces,
  );
  if (comment === undefined) return null;
  await removeDuplicateGateComments(target, duplicates, beforeCleanup);
  return comment.id;
}

export async function publishPrivateGateComment(
  target: PrivateGateRepoRead,
  gate: PrivateGateRepoRead,
  request: PrivateGateRequestV1,
  receipt: PrivateGateReceiptV1,
  knownId: number | null,
  author: PrivateGateCommentAuthor,
  beforeWrite: () => Promise<void>,
  replaces?: number,
  beforeCleanup = beforeWrite,
  previousBodies: readonly string[] = [],
): Promise<number> {
  await requirePrivateGateRequest(receipt.request);
  if (
    (knownId !== null && !gatePositiveId(knownId)) ||
    (replaces !== undefined &&
      (!gatePositiveId(replaces) || knownId !== null)) ||
    receipt.version !== 1 || receipt.request.key !== request.key ||
    receipt.request.commit !== request.commit ||
    (receipt.outcome !== "passed" && receipt.outcome !== "failed") ||
    receipt.url !== privateGateRunUrl(request, receipt.run)
  ) gateFailure("comment_mismatch");

  const { binding } = request;
  const { issue, marker, owned } = commentScope(target, request, author);
  const body = privateGateCommentBody(
    request,
    receipt.run,
    receipt.outcome,
    marker,
  );

  async function live() {
    await Promise.all([
      requireGateOpenPull(target, binding),
      requireCurrentGateRun(
        gate,
        request,
        receipt.run,
        receipt.aggregateConclusion === undefined
          ? (receipt.outcome === "passed" ? "success" : "failure")
          : receipt.aggregateConclusion,
      ),
    ]);
  }

  const comments = await standingGateComments(
    target,
    issue,
    owned,
    [await canonicalStringifySha256(body), ...previousBodies],
    replaces,
  );
  if (knownId !== null && !comments.some(({ id }) => id === knownId)) {
    gateFailure("comment_mismatch");
  }
  const [comment, ...duplicates] = comments;
  await live();

  if (comment?.body === body) {
    await removeDuplicateGateComments(target, duplicates, beforeCleanup);
    return comment.id;
  }
  await (comment === undefined ? beforeWrite : beforeCleanup)();
  const written = comment === undefined
    ? await target.json(issue + "/comments", "POST", { body })
    : await target.json(commentPath(comment.id), "PATCH", { body });
  const ack = owned(written);
  if (
    ack === null || ack.body !== body ||
    (comment !== undefined && ack.id !== comment.id)
  ) {
    gateFailure("comment_mismatch");
  }
  await readBackGateComment(target, owned, ack);
  await live();
  await removeDuplicateGateComments(target, duplicates, beforeCleanup);
  return ack.id;
}
