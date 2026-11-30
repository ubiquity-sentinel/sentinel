import {
  type PrivateGateReceiptV1,
  type PrivateGateRequestV1,
  privateGateRunUrl,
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
  const body = [
    marker,
    "",
    `Sentinel private CI gate ${receipt.outcome}.`,
    "",
    `Tested base \`${binding.base}\``,
    `Tree \`${binding.tree.slice(0, 12)}\``,
    `[Gate run](${receipt.url})`,
  ].join("\n");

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

  const standing = (await target.pages(issue + "/comments"))
    .map(owned).filter((comment) => comment !== null);
  if (
    standing.length > 1 || (knownId !== null && standing[0]?.id !== knownId)
  ) {
    gateFailure("comment_mismatch");
  }
  let comment = standing[0];
  if (comment !== undefined) {
    if (
      replaces !== undefined &&
      (comment.id === replaces || comment.body !== body)
    ) gateFailure("comment_mismatch");
    const observed = owned(await target.json(commentPath(comment.id)));
    if (observed?.id !== comment.id || observed.body !== comment.body) {
      gateFailure("comment_mismatch");
    }
    comment = observed;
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
  const readback = owned(await target.json(commentPath(ack.id)));
  if (readback?.id !== ack.id || readback.body !== body) {
    gateFailure("comment_mismatch");
  }
  await live();
  return ack.id;
}
