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
  const marker =
    `<!-- sentinel-private-gate:v1:${binding.target.id}:${binding.pullNumber}:${binding.head} -->`;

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
  const { issue, owned } = commentScope(target, request, author);
  const response = await target.request("GET", commentPath(id));
  if (response.status === 200) {
    if (owned(target.responseJson(response))?.id !== id) {
      gateFailure("comment_mismatch");
    }
    return false;
  }
  if (response.status !== 404) gateFailure("github_unavailable");
  if ((await target.pages(issue + "/comments")).some((row) => owned(row))) {
    gateFailure("comment_mismatch");
  }
  return true;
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

async function standingGateComment(
  target: PrivateGateRepoRead,
  issue: string,
  owned: (value: unknown) => GateComment | null,
  knownId: number | null,
): Promise<GateComment | undefined> {
  const standing = (await target.pages(issue + "/comments"))
    .map(owned).filter((comment) => comment !== null);
  if (
    standing.length > 1 || (knownId !== null && standing[0]?.id !== knownId)
  ) {
    gateFailure("comment_mismatch");
  }
  return standing[0];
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

/** Recover the exact prior effect without requiring its run to still be active. */
export async function recoverPrivateGateComment(
  target: PrivateGateRepoRead,
  request: PrivateGateRequestV1,
  claim: PrivateGateCommentStateV1,
  author: PrivateGateCommentAuthor,
): Promise<number | null> {
  if (claim.key !== request.key || claim.settled || claim.commentId !== null) {
    gateFailure("comment_mismatch");
  }
  const { issue, marker, owned } = commentScope(target, request, author);
  const comment = await standingGateComment(target, issue, owned, null);
  if (comment === undefined) return null;
  // Legacy claims predate the saved outcome. Either exact body for the old
  // binding proves the App comment's identity, without giving it gate credit.
  const outcomes = claim.outcome === undefined
    ? (["passed", "failed"] as const)
    : [claim.outcome];
  if (
    comment.id === claim.replaces ||
    !outcomes.some((outcome) =>
      comment.body ===
        privateGateCommentBody(request, claim.run, outcome, marker)
    )
  ) gateFailure("comment_mismatch");
  return (await readBackGateComment(target, owned, comment)).id;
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

  let comment = await standingGateComment(target, issue, owned, knownId);
  if (comment !== undefined) {
    if (
      replaces !== undefined &&
      (comment.id === replaces || comment.body !== body)
    ) gateFailure("comment_mismatch");
    comment = await readBackGateComment(target, owned, comment);
  }
  await live();

  if (comment?.body === body) return comment.id;
  await beforeWrite();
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
  return ack.id;
}
