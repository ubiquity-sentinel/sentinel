import type { PrivateGateReceiptV1 } from "../contracts/private-gate.ts";
import { privateGateRunUrl } from "../contracts/private-gate.ts";
import { requirePrivateGateRequest } from "./private-gate-native.ts";
import {
  gateFailure,
  gateObject,
  gatePositiveId,
  PRIVATE_GATE_API,
  type PrivateGateRepoRead,
} from "./private-gate-read.ts";

export interface PrivateGateCommentAuthor {
  /** Native numeric Bot user ID, distinct from the GitHub App ID. */
  id: number;
  login: string;
  appId?: number;
}

type GateComment = { id: number; body: string };

/** Record the saved verdict on the App's lowest-numbered comment for this head. */
export async function publishPrivateGateComment(
  target: PrivateGateRepoRead,
  receipt: PrivateGateReceiptV1,
  author: PrivateGateCommentAuthor,
): Promise<void> {
  const { request, run, outcome } = receipt;
  await requirePrivateGateRequest(request);
  const { binding } = request;
  if (
    !gatePositiveId(binding.pullNumber) || receipt.version !== 1 ||
    ![run.id, run.runNumber, run.attempt].every(gatePositiveId) ||
    (outcome !== "passed" && outcome !== "failed") ||
    receipt.url !== privateGateRunUrl(request, run) ||
    !gatePositiveId(author.id) || !author.login.endsWith("[bot]") ||
    (author.appId !== undefined && !gatePositiveId(author.appId))
  ) gateFailure("comment_mismatch");

  const issue = "/issues/" + binding.pullNumber;
  const issueUrl = (PRIVATE_GATE_API + target.root + issue).toLowerCase();
  const marker = "<!-- sentinel-private-gate:v1:" + binding.target.id +
    ":" + binding.pullNumber + ":" + binding.head + " -->";
  const body = [
    marker,
    "",
    "Sentinel private CI gate " + outcome + ".",
    "",
    `Tested base \`${binding.base}\``,
    `Tree \`${binding.tree.slice(0, 12)}\``,
    "[Gate run](" + receipt.url + ")",
  ].join("\n");

  const owned = (value: unknown): GateComment | null => {
    const row = gateObject(value);
    const user = gateObject(row.user);
    if (
      !gatePositiveId(row.id) || user.id !== author.id ||
      user.login !== author.login || user.type !== "Bot" ||
      typeof row.issue_url !== "string" ||
      row.issue_url.toLowerCase() !== issueUrl ||
      (author.appId !== undefined && row.performed_via_github_app != null &&
        gateObject(row.performed_via_github_app).id !== author.appId) ||
      typeof row.body !== "string" || row.body.split("\n", 1)[0] !== marker
    ) return null;
    return { id: row.id, body: row.body };
  };

  const [comment] = (await target.pages(issue + "/comments"))
    .map(owned).filter((row) => row !== null)
    .sort((left, right) => left.id - right.id);
  if (comment?.body === body) return;

  const response = owned(
    comment === undefined
      ? await target.json(issue + "/comments", "POST", { body })
      : await target.json("/issues/comments/" + comment.id, "PATCH", { body }),
  );
  if (
    response?.body !== body ||
    (comment !== undefined && response.id !== comment.id)
  ) gateFailure("comment_mismatch");
}
