import { type GitSha, isGitSha } from "../contracts/brands.ts";
import { portError, type PortResultV1 } from "../contracts/ports.ts";
import type {
  PrivateGateCommentStateV1,
  PrivateGateDecisionV1,
  PrivateGateExecutionBindingV1,
  PrivateGateReceiptV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { privateGateCommentDigests } from "../github/private-gate-comment.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import {
  isGateNumber,
  isGateTime,
  sameGateValue,
} from "../state/private-gate-store.ts";
import type { PrivateGateControllerDeps } from "./private-gate-controller.ts";

type GateDecision = PrivateGateDecisionV1<PrivateGateExecutionBindingV1>;
type GateResult = Extract<GateDecision, { kind: "passed" | "failed" }>;

export async function settlePrivateGateComment(
  deps: Pick<
    PrivateGateControllerDeps,
    "store" | "remote" | "pass" | "clock" | "validate"
  >,
  subject: PrivateGateSubjectV1,
  saved: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  result: GateResult,
  saveCommentId: (id: number) => Promise<PortResultV1<unknown>>,
): Promise<GateDecision> {
  const { store, remote, pass, clock, validate } = deps;
  const { request: planned, receipt, commentId } = saved;
  if (
    receipt === null || planned.binding.kind === "base" ||
    receipt.request.binding.kind === "base"
  ) return commentPending();
  const request = planned as PrivateGateRequestV1;
  const { binding } = request;
  const read = await store.readComment(binding);
  if (!read.ok) return { kind: "waiting", reason: read.error.detail };
  let { revision, value: claim } = read.value;

  async function stillOwns(
    active: PrivateGateCommentStateV1,
    expected: GitSha | null,
  ) {
    const current = await store.readComment(binding);
    if (
      !current.ok || current.value.revision !== expected ||
      !sameGateValue(current.value.value, active)
    ) return portError("conflict", "private gate comment owner changed");
    return await validate(subject);
  }
  let previousBodies = claim?.previousBodies;
  if (claim !== null && !matchesComment(claim, request, receipt.run)) {
    const earlier = await store.read(claim.key);
    if (!earlier.ok) return commentPending();
    const prior = earlier.value.value?.request;
    if (
      prior === undefined || prior.binding.kind === "base" ||
      !sameGateValue(prior.binding.target, binding.target) ||
      prior.binding.pullNumber !== binding.pullNumber ||
      prior.binding.head !== binding.head
    ) return commentPending();
    const priorRequest = prior as PrivateGateRequestV1;
    const earlierBodies = claim.settled ? [] : claim.previousBodies ?? [];
    if (!claim.settled && claim.commentId === null) {
      const active = claim;
      const recovered = await remote.recoverComment(
        priorRequest,
        active,
        () => stillOwns(active, revision),
      );
      if (!recovered.ok) return commentPending();
      if (recovered.value !== null) {
        claim = { ...active, settled: true, commentId: recovered.value };
        const settled = await store.writeComment(binding, revision, claim);
        if (!settled.ok || settled.value !== "applied") return commentPending();
        const readback = await store.readComment(binding);
        if (
          !readback.ok || !isGitSha(readback.value.revision) ||
          !sameGateValue(readback.value.value, claim)
        ) return commentPending();
        revision = readback.value.revision;
      }
    }
    // Even a complete list may omit a comment whose create already applied.
    // Preserve its exact proof for the next listing and any late readback.
    previousBodies = [
      ...new Set([
        ...earlierBodies,
        ...await privateGateCommentDigests(priorRequest, claim),
      ]),
    ];
  }
  const knownId = claim?.commentId ?? null;
  let replaces = claim?.replaces;
  if (knownId !== null) {
    const deleted = await remote.commentDeleted(request, knownId);
    if (!deleted.ok) return commentPending();
    if (deleted.value) replaces = knownId;
  }
  const replacing = knownId !== null && replaces === knownId;
  const matches = claim !== null &&
    matchesComment(claim, request, receipt.run);
  let acquired = false;
  if (replacing || !matches || !claim?.settled) {
    if (
      claim === null || claim.settled ||
      (claim.passId !== pass.id &&
        pass.startedAt >= claim.at + REVIEW_BOUND_MS)
    ) {
      const at = clock.now();
      if (!isGateTime(at) || at < pass.startedAt) return commentPending();
      claim = {
        version: 1,
        key: request.key,
        run: receipt.run,
        outcome: receipt.outcome,
        passId: pass.id,
        at,
        commentId: replacing ? null : knownId,
        ...(replaces === undefined ? {} : { replaces }),
        ...(previousBodies === undefined ? {} : { previousBodies }),
        settled: false,
      };
      const admitted = await store.writeComment(binding, revision, claim);
      if (!admitted.ok || admitted.value !== "applied") {
        return commentPending();
      }
      const readback = await store.readComment(binding);
      if (
        !readback.ok || !isGitSha(readback.value.revision) ||
        !sameGateValue(readback.value.value, claim)
      ) return commentPending();
      revision = readback.value.revision;
      acquired = true;
    } else if (!matches) return commentPending();
  }
  // Another pass may reconcile copies of an existing claim immediately. Only
  // the CAS winner may create another comment.
  const active = claim;
  const published = await remote.publishComment(
    request,
    receipt as PrivateGateReceiptV1,
    active.commentId,
    async () => {
      if (!acquired) {
        return portError("conflict", "private gate comment owner changed");
      }
      const fresh = await stillOwns(active, revision);
      if (!fresh.ok) return fresh;
      return clock.now() < active.at + REVIEW_BOUND_MS
        ? fresh
        : portError("unavailable", "private gate comment intent expired");
    },
    active.commentId === null ? active.replaces : undefined,
    () => stillOwns(active, revision),
    active.previousBodies,
  );
  if (!published.ok || !isGateNumber(published.value)) return commentPending();
  if (!active.settled || active.commentId !== published.value) {
    claim = { ...active, settled: true, commentId: published.value };
    const settled = await store.writeComment(binding, revision, claim);
    if (!settled.ok || settled.value !== "applied") return commentPending();
  }
  if (claim?.commentId == null) return commentPending();
  if (commentId !== claim.commentId) {
    const recorded = await saveCommentId(claim.commentId);
    if (!recorded.ok) return commentPending();
  }
  const fresh = await validate(subject);
  return fresh.ok ? result : { kind: "waiting", reason: fresh.error.detail };
}

export function matchesComment(
  comment: PrivateGateCommentStateV1,
  request: Pick<PrivateGateRequestV1, "key">,
  run: PrivateGateRunV1,
): boolean {
  return comment.key === request.key && sameGateValue(comment.run, run);
}

export function commentPending(): Extract<GateDecision, { kind: "waiting" }> {
  return {
    kind: "waiting",
    reason: "private gate result comment is unconfirmed",
  };
}
