import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  type Clock,
  portError,
  portOk,
  type PortResultV1,
} from "../contracts/ports.ts";
import type {
  PrivateGateCommentStateV1,
  PrivateGateDecisionV1,
  PrivateGateDeliveryPortV1,
  PrivateGateEnrollmentV1,
  PrivateGateGitV1,
  PrivateGatePlanV1,
  PrivateGateReceiptV1,
  PrivateGateRemoteV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import {
  isGateNumber,
  isGateReceipt,
  isGateRequest,
  isGateRun,
  isGateTime,
  sameGateValue,
} from "../state/private-gate-store.ts";

type Mode = Parameters<PrivateGateDeliveryPortV1["evaluate"]>[1];
type GateResult = Extract<PrivateGateDecisionV1, { kind: "passed" | "failed" }>;

interface SavedRequest {
  revision: GitSha;
  value: PrivateGateStateV1;
}

export interface PrivateGateControllerDeps {
  enrollment: PrivateGateEnrollmentV1;
  store: PrivateGateStoreV1;
  git: PrivateGateGitV1;
  remote: PrivateGateRemoteV1;
  clock: Clock;
  pass: { id: string; startedAt: number };
  /** Read the open, authorized pull, live head/base and current admitted task. */
  validate(subject: PrivateGateSubjectV1): Promise<PortResultV1<void>>;
}

/** A pass admits at most one POST per request and never waits for a gate run. */
export function createPrivateGateController(
  deps: PrivateGateControllerDeps,
): PrivateGateDeliveryPortV1 {
  return new PrivateGateController(deps);
}

class PrivateGateController implements PrivateGateDeliveryPortV1 {
  constructor(private readonly deps: PrivateGateControllerDeps) {}

  async evaluate(
    subject: PrivateGateSubjectV1,
    mode: Mode,
  ): Promise<PrivateGateDecisionV1> {
    try {
      return await this.step(subject, mode);
    } catch {
      return waiting("private gate evidence unavailable");
    }
  }

  private async step(
    subject: PrivateGateSubjectV1,
    mode: Mode,
  ): Promise<PrivateGateDecisionV1> {
    const { enrollment, remote, git, store, pass, clock } = this.deps;
    if (!enrollment.dispatchCoversPullRequest) {
      return waiting("private gate dispatch coverage is unqualified");
    }
    if (!pass.id.trim() || !isGateTime(pass.startedAt)) {
      return waiting("private gate pass identity unavailable");
    }
    const checked = await remote.checkEnrollment(enrollment);
    if (!checked.ok) return waiting(checked.error.detail);
    const plan = await git.prepare(
      enrollment,
      subject,
      checked.value.workflowId,
    );
    if (!plan.ok) {
      return plan.error.kind === "invalid" &&
          plan.error.detail === "gate_changed_ci"
        ? { kind: "changed_ci" }
        : waiting(plan.error.detail);
    }
    const { request } = plan.value;
    if (
      !await isGateRequest(request) ||
      !matchesPlan(request, enrollment, subject, checked.value.workflowId)
    ) {
      return waiting(
        "private gate plan does not match the live delivery inputs",
      );
    }

    let saved: SavedRequest;
    const existing = await store.read(request.key);
    if (!existing.ok) return waiting(existing.error.detail);
    if (existing.value.value === null) {
      if (existing.value.revision !== null) {
        return waiting("private gate request state is malformed");
      }
      if (mode === "verify") return waiting("private gate request is absent");
      const requestedAt = clock.now();
      if (!isGateTime(requestedAt) || requestedAt < pass.startedAt) {
        return waiting("private gate clock precedes this pass");
      }
      const started = await this.save(null, {
        version: 1,
        request,
        requestedAt,
        sends: [],
        canonical: null,
        duplicates: [],
        receipt: null,
        commentId: null,
      });
      if (!started.ok) return waiting(started.error.detail);
      saved = started.value;
    } else {
      if (
        !isGitSha(existing.value.revision) ||
        !sameGateValue(existing.value.value.request, request)
      ) return waiting("private gate request does not match saved state");
      saved = {
        revision: existing.value.revision,
        value: existing.value.value,
      };
    }

    const listed = await remote.listRuns(request);
    if (!listed.ok) return waiting(listed.error.detail);
    const runs = orderRuns(listed.value, saved.value);
    if (runs === null) {
      return waiting("private gate run listing contradicts saved state");
    }
    if (runs.length === 0) {
      return mode === "advance"
        ? await this.send(subject, saved, plan.value)
        : waiting("private gate run is absent");
    }
    if (saved.value.sends.length === 0) {
      return waiting("private gate run has no dispatch intent");
    }
    return await this.observe(subject, mode, saved, runs);
  }

  private async send(
    subject: PrivateGateSubjectV1,
    saved: SavedRequest,
    plan: PrivateGatePlanV1,
  ): Promise<PrivateGateDecisionV1> {
    const { enrollment, git, remote, pass, clock, validate } = this.deps;
    const { value, revision } = saved;
    const last = value.sends.at(-1);
    if (
      value.sends.some((send) => send.passId === pass.id) ||
      (last !== undefined && pass.startedAt < last.at + REVIEW_BOUND_MS)
    ) return waiting("private gate dispatch is settling");

    const current = await validate(subject);
    if (!current.ok) return waiting(current.error.detail);
    const staged = await git.stage(
      enrollment,
      plan,
      () => validate(subject),
    );
    if (!staged.ok) return waiting(staged.error.detail);

    const at = clock.now();
    if (!isGateTime(at) || at < pass.startedAt || at < value.requestedAt) {
      return waiting("private gate clock precedes this request");
    }
    const intent = { passId: pass.id, at, runId: null };
    const admitted = await this.save(revision, {
      ...value,
      sends: [...value.sends, intent],
    });
    if (!admitted.ok) return waiting(admitted.error.detail);
    const dispatched = await remote.dispatch(value.request, async () => {
      const current = await this.deps.store.read(value.request.key);
      if (!current.ok) return current;
      if (
        current.value.revision !== admitted.value.revision ||
        current.value.value?.canonical !== null ||
        !sameGateValue(current.value.value, admitted.value.value)
      ) {
        return portError("conflict", "private gate dispatch intent changed");
      }
      const fresh = await validate(subject);
      if (!fresh.ok) return fresh;
      return clock.now() < at + REVIEW_BOUND_MS
        ? fresh
        : portError("unavailable", "private gate dispatch intent expired");
    }, plan.defaultTip);
    if (!dispatched.ok || !isGateNumber(dispatched.value)) {
      return waiting(
        dispatched.ok
          ? "private gate dispatch response is unconfirmed"
          : dispatched.error.detail,
      );
    }

    const recorded = await this.acknowledge(admitted.value, dispatched.value);
    return recorded.ok
      ? waiting("private gate run is pending")
      : waiting(recorded.error.detail);
  }

  private async acknowledge(
    admitted: SavedRequest,
    runId: number,
  ): Promise<PortResultV1<null>> {
    const { request, sends } = admitted.value;
    const intent = sends.at(-1)!;
    const next = {
      ...admitted.value,
      sends: [
        ...sends.slice(0, -1),
        { ...intent, runId },
      ],
    };
    const written = await this.save(admitted.revision, next);
    if (written.ok) return portOk(null);
    // An observation can land while GitHub returns the POST response. Recover
    // the acknowledgement on the exact recorded send without repeating POST.
    const read = await this.deps.store.read(request.key);
    if (!read.ok) return read;
    const current = read.value.value;
    if (
      current === null || read.value.revision === null ||
      !sameGateValue(current.request, request)
    ) return portError("conflict", "private gate dispatch intent changed");
    const matching = current.sends.find((send) =>
      send.passId === intent.passId
    );
    if (matching === undefined || matching.at !== intent.at) {
      return portError("conflict", "private gate dispatch intent changed");
    }
    if (matching.runId === runId) return portOk(null);
    if (matching.runId !== null) {
      return portError(
        "conflict",
        "private gate acknowledgement contradicts saved state",
      );
    }
    const recorded = await this.save(read.value.revision, {
      ...current,
      sends: current.sends.map((send) =>
        send === matching ? { ...send, runId } : send
      ),
    });
    return recorded.ok ? portOk(null) : recorded;
  }

  private async observe(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    saved: SavedRequest,
    runs: readonly PrivateGateRunV1[],
  ): Promise<PrivateGateDecisionV1> {
    const { validate, remote, store } = this.deps;
    const { value } = saved;
    const [canonical, ...otherRuns] = runs;
    const matchesRun = sameGateValue(canonical, value.canonical);
    const knownReceipt = matchesRun ? value.receipt : null;
    const result = await remote.verify(value.request, canonical);
    const terminal = terminalReceipt(result, value.request, canonical);
    if (terminal === "invalid") {
      return waiting("private gate result contradicts the canonical run");
    }
    if (
      knownReceipt !== null && terminal !== null &&
      !sameGateValue(knownReceipt, terminal)
    ) return waiting("private gate result changed for the same run attempt");

    if (mode === "verify") {
      if (result.kind !== "passed" && result.kind !== "failed") return result;
      if (knownReceipt === null) {
        return waiting("private gate result awaits durable settlement");
      }
      const comment = await store.readComment(value.request.binding);
      if (!comment.ok) return waiting(comment.error.detail);
      const row = comment.value.value;
      if (
        !row?.settled || value.commentId !== row.commentId ||
        !matchesComment(row, value.request, canonical)
      ) return commentPending();
      const fresh = await validate(subject);
      return fresh.ok ? result : waiting(fresh.error.detail);
    }

    const next: PrivateGateStateV1 = {
      ...value,
      canonical,
      duplicates: [
        ...new Set([
          ...value.duplicates,
          ...otherRuns.map((run) => run.id),
        ]),
      ].filter((id) => id !== canonical.id).sort((a, b) => a - b),
      receipt: terminal ?? knownReceipt,
      commentId: matchesRun ? value.commentId : null,
    };
    const observed = sameGateValue(value, next)
      ? portOk(saved)
      : await this.save(saved.revision, next);
    if (!observed.ok) return waiting(observed.error.detail);
    if (result.kind !== "passed" && result.kind !== "failed") return result;

    const fresh = await validate(subject);
    if (!fresh.ok) return waiting(fresh.error.detail);
    return await this.comment(subject, observed.value, result);
  }

  private async comment(
    subject: PrivateGateSubjectV1,
    saved: SavedRequest,
    result: GateResult,
  ): Promise<PrivateGateDecisionV1> {
    const { store, remote, pass, clock, validate } = this.deps;
    const { request, receipt, commentId } = saved.value;
    if (receipt === null) return commentPending();
    const { binding } = request;
    const read = await store.readComment(binding);
    if (!read.ok) return waiting(read.error.detail);
    let { revision, value: claim } = read.value;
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
          passId: pass.id,
          at,
          commentId: replacing ? null : knownId,
          ...(replaces === undefined ? {} : { replaces }),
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
      // A recovering process may adopt the exact visible comment at any time.
      // Only the CAS winner can create or edit it.
      const active = claim;
      const published = await remote.publishComment(
        request,
        receipt,
        active.commentId,
        async () => {
          const current = acquired ? await store.readComment(binding) : null;
          if (
            !current?.ok || current.value.revision !== revision ||
            !sameGateValue(current.value.value, active)
          ) {
            return portError("conflict", "private gate comment owner changed");
          }
          const fresh = await validate(subject);
          if (!fresh.ok) return fresh;
          return clock.now() < active.at + REVIEW_BOUND_MS
            ? fresh
            : portError("unavailable", "private gate comment intent expired");
        },
        active.commentId === null ? active.replaces : undefined,
      );
      if (!published.ok || !isGateNumber(published.value)) {
        return commentPending();
      }
      claim = { ...active, settled: true, commentId: published.value };
      const settled = await store.writeComment(binding, revision, claim);
      if (!settled.ok || settled.value !== "applied") return commentPending();
    }
    if (claim?.commentId == null) return commentPending();
    if (commentId !== claim.commentId) {
      const recorded = await this.save(saved.revision, {
        ...saved.value,
        commentId: claim.commentId,
      });
      if (!recorded.ok) return commentPending();
    }
    const fresh = await validate(subject);
    return fresh.ok ? result : waiting(fresh.error.detail);
  }

  private async save(
    expectedRevision: GitSha | null,
    value: PrivateGateStateV1,
  ): Promise<PortResultV1<SavedRequest>> {
    const { store } = this.deps;
    const written = await store.write(expectedRevision, value);
    if (!written.ok) return written;
    if (written.value !== "applied") {
      return portError(
        written.value === "conflict" ? "conflict" : "unavailable",
        "private gate state update is unconfirmed",
      );
    }
    const confirmed = await store.read(value.request.key);
    if (!confirmed.ok) return confirmed;
    if (
      confirmed.value.value === null || !isGitSha(confirmed.value.revision) ||
      !sameGateValue(confirmed.value.value, value)
    ) {
      return portError(
        "conflict",
        "private gate state changed during readback",
      );
    }
    return portOk({
      revision: confirmed.value.revision,
      value: confirmed.value.value,
    });
  }
}

function matchesPlan(
  request: PrivateGateRequestV1,
  enrollment: PrivateGateEnrollmentV1,
  subject: PrivateGateSubjectV1,
  workflow: number,
): boolean {
  const {
    target,
    gate,
    workflowId,
    workflowPath,
    workflowBlob,
    event,
    expectedJobs,
    tree: _tree,
    ...plannedSubject
  } = request.binding;
  return sameGateValue(plannedSubject, subject) &&
    sameGateValue(target, enrollment.target) &&
    sameGateValue(gate, enrollment.gate) &&
    workflowId === workflow && workflowPath === enrollment.workflowPath &&
    workflowBlob === enrollment.workflowBlob && event === enrollment.event &&
    (enrollment.expectedJobs === undefined ||
      sameGateValue(
        [...expectedJobs].sort(),
        [...enrollment.expectedJobs].sort(),
      ));
}

/** GitHub's workflow run number advances on creation and is stable on rerun. */
function orderRuns(
  listed: readonly PrivateGateRunV1[],
  state: PrivateGateStateV1,
): PrivateGateRunV1[] | null {
  if (!Array.isArray(listed) || !listed.every(isGateRun)) return null;
  const known = new Map(listed.map((run) => [run.id, run]));
  if (
    known.size !== listed.length ||
    new Set(listed.map((run) => run.runNumber)).size !== listed.length
  ) return null;
  // A dispatch acknowledgement records cost attribution. Only an observed
  // canonical run can make absence from a complete listing contradictory.
  if (state.canonical !== null) {
    const prior = known.get(state.canonical.id);
    if (
      prior === undefined || prior.runNumber !== state.canonical.runNumber ||
      prior.attempt < state.canonical.attempt
    ) return null;
  }
  return [...listed].sort((a, b) => a.runNumber - b.runNumber);
}

function terminalReceipt(
  result: PrivateGateDecisionV1,
  request: PrivateGateRequestV1,
  run: PrivateGateRunV1,
): PrivateGateReceiptV1 | "invalid" | null {
  if (result.kind === "waiting") return null;
  if (
    result.kind === "changed_ci" || result.receipt.outcome !== result.kind ||
    !isGateReceipt(result.receipt, request, run)
  ) return "invalid";
  // The verifier can supply fresh private diagnostics to the correction, but
  // logs never enter the durable sidecar or any publication.
  const { version, outcome, jobs, url } = result.receipt;
  return {
    version,
    request,
    run,
    outcome,
    jobs: jobs.map(({ id, name, runnerId, conclusion }) => ({
      id,
      name,
      runnerId,
      conclusion,
    })).sort((a, b) => a.id - b.id),
    url,
  };
}

function waiting(reason: string): PrivateGateDecisionV1 {
  return { kind: "waiting", reason };
}

function matchesComment(
  comment: PrivateGateCommentStateV1,
  request: PrivateGateRequestV1,
  run: PrivateGateRunV1,
): boolean {
  return comment.key === request.key && sameGateValue(comment.run, run);
}

function commentPending(): PrivateGateDecisionV1 {
  return waiting("private gate result comment is unconfirmed");
}
