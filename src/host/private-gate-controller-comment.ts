import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateLandedCommentV1,
  PrivateGateReceiptV1,
  PrivateGateRepositoryV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
} from "../contracts/private-gate.ts";
import { PRIVATE_GATE_COMMENT_FAILURE_KIND } from "../repair/private-gate-comment-line.ts";
import { sameGateValue } from "../state/private-gate-store.ts";
import type { HttpTransportV1 } from "../github/http.ts";
import {
  type PrivateGateCommentAuthor,
  publishPrivateGateComment,
} from "../github/private-gate-comment.ts";
import {
  gatePath,
  PRIVATE_GATE_API,
  PrivateGateHttpNotSent,
  privateGateRead,
} from "../github/private-gate-read.ts";

/** An ordinary landing can record a verdict without consuming gate authority. */
export async function savedPrivateGateLandedVerdict(
  journal: PrivateGateStoreV1,
  targetId: number,
  subject: PrivateGateLandedCommentV1,
): Promise<PrivateGateReceiptV1 | null> {
  const { reference } = subject;
  let rows: readonly PrivateGateStateV1[];
  if (reference !== undefined) {
    const read = await journal.read(reference.requestKey);
    if (
      !read.ok || !read.value.value ||
      read.value.value.request.binding.kind === "base"
    ) return null;
    rows = [read.value.value as PrivateGateStateV1];
  } else {
    const read = await journal.listForRepair?.(targetId, subject.workId);
    if (!read?.ok) return null;
    rows = read.value;
  }
  const matches = rows.filter(({ request: { binding }, receipt }) =>
    binding.target.id === targetId && binding.workId === subject.workId &&
    binding.pullNumber === subject.pullNumber &&
    binding.head === subject.head &&
    binding.base === subject.base && receipt !== null &&
    (reference === undefined ||
      (receipt.run.id === reference.runId &&
        receipt.run.attempt === reference.attempt))
  );
  const [first] = matches.sort((a, b) =>
    (a.request.generation ?? 0) - (b.request.generation ?? 0)
  );
  if (
    first === undefined || first.landing !== undefined ||
    matches.some((row) =>
      !sameGateValue(row.request.binding, first.request.binding)
    )
  ) return null;
  return first.receipt;
}

/** Best effort, once per head and phase in this controller pass. */
export function createPrivateGateCommentPublisher(
  publish: (
    receipt: PrivateGateReceiptV1,
    phase: "open" | "landed",
  ) => Promise<PortResultV1<void>>,
  reportFailure: (pullNumber: number) => void = (pullNumber) =>
    console.log(JSON.stringify({
      kind: PRIVATE_GATE_COMMENT_FAILURE_KIND,
      pullNumber,
    })),
) {
  const attempted = new Set<string>();
  const reported = new Set<string>();
  return async (
    receipt: PrivateGateReceiptV1,
    phase: "open" | "landed",
  ): Promise<void> => {
    const { binding } = receipt.request;
    const head = binding.target.id + ":" + binding.pullNumber + ":" +
      binding.head;
    const key = head + ":" + phase;
    if (attempted.has(key)) return;
    attempted.add(key);
    try {
      if ((await publish(receipt, phase)).ok) return;
    } catch {
      // The work was already verified. A provider failure is advisory.
    }
    if (reported.has(head)) return;
    reported.add(head);
    try {
      reportFailure(binding.pullNumber);
    } catch {
      // Reporting is also best effort.
    }
  };
}

/** The maintenance pass can post only this candidate receipt on its target. */
export async function publishPrivateGateTargetComment(
  receipt: PrivateGateReceiptV1,
  enrolled: PrivateGateRepositoryV1,
  author: PrivateGateCommentAuthor,
  token: string,
  scopedHttp: HttpTransportV1,
): Promise<PortResultV1<void>> {
  const { target, pullNumber } = receipt.request.binding;
  if (target.id !== enrolled.id || target.fullName !== enrolled.fullName) {
    return portError("conflict", "private gate comment target changed");
  }
  const root = "/repos/" + gatePath(target.fullName);
  const list = root + "/issues/" + pullNumber + "/comments";
  const comments = root + "/issues/comments/";
  const { open } = privateGateRead({
    tokenFor: () => token,
    http: (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      const allowed = (request.method === "GET" && path === root) ||
        (path === list &&
          (request.method === "GET" || request.method === "POST")) ||
        (request.method === "PATCH" && path.startsWith(comments) &&
          /^[1-9]\d*$/.test(path.slice(comments.length)));
      if (
        !allowed || url.origin !== PRIVATE_GATE_API ||
        request.headers.get("authorization") !== "Bearer " + token
      ) {
        throw new PrivateGateHttpNotSent(
          "private gate verify transport is read-only",
        );
      }
      return scopedHttp(request);
    },
  });
  await publishPrivateGateComment(await open(target), receipt, author);
  return portOk(undefined);
}
