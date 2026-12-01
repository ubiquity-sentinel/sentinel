import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  type Clock,
  portError,
  portOk,
  type PortResultV1,
} from "../contracts/ports.ts";
import type {
  PrivateGateBaseDecisionV1,
  PrivateGateDecisionV1,
  PrivateGateDeliveryPortV1,
  PrivateGateEnrollmentV1,
  PrivateGateExecutionBindingV1,
  PrivateGateGitV1,
  PrivateGatePlanV1,
  PrivateGateReceiptV1,
  PrivateGateRemoteV1,
  PrivateGateRequestV1,
  PrivateGateRunV1,
  PrivateGateStateV1,
  PrivateGateStoreV1,
  PrivateGateSubjectV1,
  PrivateGateVerificationV1,
} from "../contracts/private-gate.ts";
import {
  isPrivateGateAdoptableTerminalReason,
  PRIVATE_GATE_CANDIDATE_ABSENT,
  PRIVATE_GATE_SENDS_PER_GENERATION,
  privateGateRequestForGeneration,
} from "../contracts/private-gate.ts";
import { REVIEW_BOUND_MS } from "../repair/loop-bounds.ts";
import { withoutUnsentPrivateGateSend } from "../state/private-gate-send-transition.ts";
import {
  isGateNumber,
  isGateReceipt,
  isGateRequest,
  isGateTime,
  sameGateValue,
} from "../state/private-gate-store.ts";

import {
  type ObservedRuns,
  privateGateDispatchSettling,
  privateGateUnprovenDecision,
  readEarlierGateVerdict,
  readPrivateGateRuns,
} from "./private-gate-generations.ts";

import { createPrivateGateCandidateLane } from "./private-gate-candidate-lane.ts";
import {
  commentPending,
  matchesComment,
  settlePrivateGateComment,
} from "./private-gate-controller-comment.ts";

const PRIVATE_GATE_DRAINING = "private gate is draining";
const PRIVATE_GATE_ABANDONED = "private gate request was abandoned";

type Mode = Parameters<PrivateGateDeliveryPortV1["evaluate"]>[1] | "settle";
type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type GateDecision = PrivateGateDecisionV1<PrivateGateExecutionBindingV1>;
type GateRequest = PrivateGateRequestV1<PrivateGateExecutionBindingV1>;
type GateResult = Extract<GateDecision, { kind: "passed" | "failed" }>;

interface SavedRequest {
  revision: GitSha;
  value: GateState;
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
) {
  return new PrivateGateController(deps);
}

class PrivateGateController implements PrivateGateDeliveryPortV1 {
  private readonly candidates: ReturnType<
    typeof createPrivateGateCandidateLane
  >;
  constructor(private readonly deps: PrivateGateControllerDeps) {
    this.candidates = createPrivateGateCandidateLane(deps);
  }

  candidateOwner(baseRef: string) {
    return this.candidates.owner(baseRef);
  }

  retireCandidate(subject: PrivateGateSubjectV1) {
    return this.candidates.retire(subject);
  }

  async evaluate(
    subject: PrivateGateSubjectV1,
    mode: Mode,
  ): Promise<PrivateGateDecisionV1> {
    const result = await this.evaluateKind(subject, mode, "candidate");
    if (
      (result.kind === "passed" || result.kind === "failed") &&
      result.receipt.request.binding.kind === "base"
    ) return waiting("private gate result does not bind the candidate");
    return result as PrivateGateDecisionV1;
  }

  settleCandidate(
    subject: PrivateGateSubjectV1,
  ): Promise<PrivateGateDecisionV1> {
    return this.evaluate(subject, "settle");
  }

  async evaluateBase(
    subject: PrivateGateSubjectV1,
    mode: Mode,
  ): Promise<PrivateGateBaseDecisionV1> {
    const result = await this.evaluateKind(subject, mode, "base");
    if (result.kind === "passed" || result.kind === "failed") {
      return { kind: result.kind };
    }
    return result.kind === "changed_ci"
      ? waiting("private gate base workflow is unqualified")
      : result;
  }

  private async evaluateKind(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    kind: "candidate" | "base",
  ): Promise<GateDecision> {
    try {
      return await this.step(subject, mode, kind);
    } catch {
      return waiting("private gate evidence unavailable");
    }
  }

  private async step(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    kind: "candidate" | "base",
  ): Promise<GateDecision> {
    const { enrollment, remote, git, pass } = this.deps;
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
      kind,
    );
    if (!plan.ok) {
      const { kind, detail, changedPaths } = plan.error;
      return kind === "invalid" && detail === "gate_changed_ci" &&
          changedPaths !== undefined
        ? { kind: "changed_ci", paths: changedPaths }
        : waiting(detail);
    }
    const { request } = plan.value;
    if (
      !await isGateRequest(request) ||
      !matchesPlan(request, enrollment, subject, checked.value.workflowId, kind)
    ) {
      return waiting(
        "private gate plan does not match the live delivery inputs",
      );
    }

    return this.processRequests(subject, mode, plan.value);
  }

  private async reuseBaseReceipt(
    request: GateRequest,
  ): Promise<PortResultV1<GateResult | null>> {
    const { store, remote } = this.deps;
    const binding = request.binding;
    const states = await store.listForTree(
      binding.target.id,
      binding.workflowBlob,
      binding.tree,
    );
    if (!states.ok) return states;
    let reused: GateResult | null = null;
    for (const state of states.value) {
      const { receipt, canonical } = state;
      const tested = state.request.binding;
      if (
        receipt === null || canonical === null ||
        !sameGateWorkflow(binding, tested) || binding.tree !== tested.tree
      ) continue;
      // A durably saved result can be superseded by an earlier run becoming
      // visible or by a new attempt. A separate base request can establish the
      // verdict when the saved run no longer owns it.
      const current = await readPrivateGateRuns(this.deps.remote, state);
      if (!current.ok) return current;
      if (!sameGateValue(current.value.canonical, canonical)) {
        return portOk(null);
      }
      const observed = await remote.verify(state.request, canonical);
      if (observed.kind === "waiting") {
        return portError("unavailable", observed.reason);
      }
      if (observed.kind === "unproven") return portOk(null);
      if (
        !sameGateValue(
          terminalReceipt(observed, state.request, canonical),
          receipt,
        )
      ) {
        return portOk(null);
      }
      const earlier = await readEarlierGateVerdict(
        store,
        remote,
        state.request,
      );
      if (!earlier.ok) return earlier;
      const prior = earlier.value;
      if (prior !== null) {
        const verified = terminalReceipt(
          prior.result,
          prior.state.request,
          prior.run,
        );
        if (
          verified === "invalid" || (prior.state.receipt !== null &&
            sameGateValue(prior.run, prior.state.canonical) &&
            !sameGateValue(verified, prior.state.receipt))
        ) {
          return portError(
            "conflict",
            "private gate earlier receipt contradicts current proof",
          );
        }
      }
      const verdict = prior?.result ?? observed;
      if (reused !== null && reused.kind !== verdict.kind) {
        return portError(
          "conflict",
          "private gate base tree has contradictory verdicts",
        );
      }
      reused ??= verdict;
    }
    return portOk(reused);
  }

  private async reconcileClosed(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    saved: SavedRequest,
    closed: readonly SavedRequest[],
  ): Promise<GateDecision | undefined> {
    const { remote } = this.deps;
    const runs = await readPrivateGateRuns(remote, saved.value);
    if (!runs.ok) return waiting(runs.error.detail);
    const { canonical, duplicates } = runs.value;
    if (canonical === null) return;
    const result = await remote.verify(saved.value.request, canonical);
    if (result.kind === "unproven") return;
    if (result.kind === "waiting") return result;
    return await this.observe(
      subject,
      mode,
      saved,
      canonical,
      duplicates,
      closed,
      result,
    );
  }

  private async recheckClosed(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    closed: readonly SavedRequest[],
  ): Promise<GateDecision | undefined> {
    for (const [index, earlier] of closed.entries()) {
      const current = await this.deps.store.read(earlier.value.request.key);
      if (!current.ok) return waiting(current.error.detail);
      if (current.value.revision !== earlier.revision) {
        return waiting("private gate earlier generation changed");
      }
      // Any newly proved pass must recheck its own strictly earlier prefix.
      const reconciled = await this.reconcileClosed(
        subject,
        mode,
        earlier,
        closed.slice(0, index),
      );
      if (reconciled !== undefined) return reconciled;
    }
  }

  private async processRequests(
    subject: PrivateGateSubjectV1,
    mode: Mode,
    firstPlan: PrivateGatePlanV1,
  ): Promise<GateDecision> {
    const { store, pass, enrollment, validate } = this.deps;
    const draining = enrollment.admission === "drain";
    const maySend = mode === "advance" && !draining;
    const closed: SavedRequest[] = [];
    for (let generation = 0;; generation++) {
      const request = await privateGateRequestForGeneration(
        firstPlan.request,
        generation,
      );
      const plan = { ...firstPlan, request };
      const existing = await store.read(request.key);
      if (!existing.ok) return waiting(existing.error.detail);
      const { value, revision } = existing.value;
      if (value === null) {
        if (revision !== null) {
          return waiting("private gate request state is malformed");
        }
        const mayReuse = closed.length === 0 && request.binding.kind === "base";
        if (maySend || (mayReuse && (mode === "verify" || draining))) {
          return await this.openRequest(
            subject,
            plan,
            maySend ? "advance" : "verify",
            mayReuse,
            closed,
          );
        }
        if (draining && mode !== "settle") {
          return waiting(PRIVATE_GATE_DRAINING);
        }
        if (mode === "verify" && request.binding.kind !== "base") {
          const live = await validate(subject);
          if (!live.ok) return waiting(live.error.detail);
        }
        return waiting(
          mode === "settle" && closed.length > 0
            ? "private gate earlier generation finished without a verdict"
            : PRIVATE_GATE_CANDIDATE_ABSENT,
        );
      }
      if (!isGitSha(revision) || !sameGateValue(value.request, request)) {
        return waiting("private gate request does not match saved state");
      }
      if (value.abandoned !== undefined) {
        if (mode !== "settle" && value.abandoned.passId === pass.id) {
          return waiting(PRIVATE_GATE_ABANDONED);
        }
        continue;
      }
      const saved = { revision, value };
      if (value.unproven !== undefined) {
        const reconciled = await this.reconcileClosed(
          subject,
          mode,
          saved,
          closed,
        );
        if (reconciled !== undefined) return reconciled;
        const decision = privateGateUnprovenDecision(
          value.unproven.reason,
          closed.length + 1,
        );
        if (
          decision.kind === "parked" ||
          pass.startedAt < value.unproven.at + REVIEW_BOUND_MS
        ) return decision;
        closed.push(saved);
        continue;
      }
      if (value.sends.length === 0 && value.adopted !== true) {
        if (mode === "verify") {
          return waiting("private gate request awaits durable settlement");
        }
        return await this.abandon(
          saved,
          mode === "settle"
            ? PRIVATE_GATE_CANDIDATE_ABSENT
            : draining
            ? PRIVATE_GATE_DRAINING
            : PRIVATE_GATE_ABANDONED,
        );
      }
      const runs = await readPrivateGateRuns(this.deps.remote, value);
      if (!runs.ok) return waiting(runs.error.detail);
      const { canonical, duplicates } = runs.value;
      if (canonical === null) {
        if (mode !== "verify" && duplicates.length === 0) {
          if (value.sends.length >= PRIVATE_GATE_SENDS_PER_GENERATION) {
            return await this.closeUnobservable(saved, closed.length + 1);
          }
          if (maySend) {
            return await this.send(subject, saved, plan, closed);
          }
        }
        return waiting(
          draining ? PRIVATE_GATE_DRAINING : "private gate exact run is absent",
        );
      }
      return await this.observe(
        subject,
        mode,
        saved,
        canonical,
        duplicates,
        closed,
      );
    }
  }

  private async openRequest(
    subject: PrivateGateSubjectV1,
    plan: PrivateGatePlanV1,
    mode: Mode,
    mayReuse: boolean,
    closed: readonly SavedRequest[],
  ): Promise<GateDecision> {
    const { clock, pass, remote, store, validate } = this.deps;
    const { request } = plan;
    const requestedAt = clock.now();
    if (!isGateTime(requestedAt) || requestedAt < pass.startedAt) {
      return waiting("private gate clock precedes this pass");
    }
    const initial: GateState = {
      version: 1,
      request,
      requestedAt,
      sends: [],
      canonical: null,
      duplicates: [],
      receipt: null,
      commentId: null,
      ...(request.binding.kind === "base"
        ? { attributionWorkId: subject.workId }
        : {}),
    };
    const [staged, runs] = await Promise.all([
      remote.stageState(request),
      readPrivateGateRuns(this.deps.remote, initial),
    ]);
    if (!staged.ok) return waiting(staged.error.detail);
    if (!runs.ok) return waiting(runs.error.detail);
    const { canonical, duplicates } = runs.value;
    if (
      staged.value === "absent" && canonical === null && duplicates.length === 0
    ) {
      if (mayReuse) {
        const previous = await this.reuseBaseReceipt(request);
        if (!previous.ok) return waiting(previous.error.detail);
        if (previous.value !== null) {
          const live = await validate(subject);
          if (!live.ok) return waiting(live.error.detail);
          const current = await store.read(request.key);
          if (!current.ok) return waiting(current.error.detail);
          if (current.value.value !== null || current.value.revision !== null) {
            return waiting(
              "private gate base request appeared during receipt reuse",
            );
          }
          return previous.value;
        }
      }
      if (mode === "verify") {
        return waiting(
          this.deps.enrollment.admission === "drain"
            ? PRIVATE_GATE_DRAINING
            : PRIVATE_GATE_CANDIDATE_ABSENT,
        );
      }
      const reconciled = await this.recheckClosed(subject, mode, closed);
      if (reconciled !== undefined) return reconciled;
      const started = await this.save(null, initial, true);
      return started.ok
        ? await this.send(subject, started.value, plan, closed)
        : waiting(started.error.detail);
    }
    if (
      staged.value !== "exact" || canonical === null || duplicates.length > 0
    ) {
      return waiting(
        "private gate request journal is missing and adoption is unproven",
      );
    }
    if (mode === "verify") {
      return waiting("private gate orphan run awaits durable settlement");
    }
    const result = await remote.verify(request, canonical);
    if (
      result.kind === "waiting" ||
      (result.kind === "unproven" &&
        !isPrivateGateAdoptableTerminalReason(result.reason))
    ) return waiting("private gate orphan run verification is incomplete");
    const receipt = terminalReceipt(result, request, canonical);
    if (receipt === "invalid") {
      return waiting("private gate orphan run contradicts its binding");
    }
    const live = await validate(subject);
    if (!live.ok) return waiting(live.error.detail);
    const unproven = result.kind === "unproven"
      ? { at: clock.now(), reason: result.reason }
      : undefined;
    if (
      unproven !== undefined &&
      (!isGateTime(unproven.at) || unproven.at < requestedAt)
    ) {
      return waiting("private gate clock precedes this request");
    }
    const reconciled = await this.recheckClosed(subject, mode, closed);
    if (reconciled !== undefined) return reconciled;
    const adopted = await this.save(null, {
      ...initial,
      adopted: true,
      canonical,
      receipt,
      ...(unproven === undefined ? {} : { unproven }),
    }, true);
    if (!adopted.ok) return waiting(adopted.error.detail);
    if (result.kind === "unproven") {
      return privateGateUnprovenDecision(result.reason, closed.length + 1);
    }
    return request.binding.kind === "base"
      ? result
      : await this.comment(subject, adopted.value, result);
  }

  private async closeUnobservable(
    saved: SavedRequest,
    failures: number,
  ): Promise<GateDecision> {
    const { pass, clock } = this.deps;
    if (privateGateDispatchSettling(saved.value, pass)) {
      return waiting("private gate dispatch is settling");
    }
    const at = clock.now();
    if (!isGateTime(at) || at < pass.startedAt) {
      return waiting("private gate clock precedes this pass");
    }
    const reason = "dispatch_unobservable";
    const settled = await this.save(saved.revision, {
      ...saved.value,
      unproven: { at, reason },
    });
    return settled.ok
      ? privateGateUnprovenDecision(reason, failures)
      : waiting(settled.error.detail);
  }

  private async abandon(
    saved: SavedRequest,
    reason: string,
  ): Promise<GateDecision> {
    if (saved.value.sends.length > 0) return waiting(reason);
    const closed = await this.save(saved.revision, {
      ...saved.value,
      abandoned: { passId: this.deps.pass.id },
    });
    return waiting(closed.ok ? reason : closed.error.detail);
  }

  private async send(
    subject: PrivateGateSubjectV1,
    saved: SavedRequest,
    plan: PrivateGatePlanV1,
    closed: readonly SavedRequest[],
  ): Promise<GateDecision> {
    const { enrollment, git, remote, pass, clock, validate } = this.deps;
    const { value, revision } = saved;
    const last = value.sends.at(-1);
    if (privateGateDispatchSettling(value, pass)) {
      return waiting("private gate dispatch is settling");
    }

    const refusal: { reason?: string } = {};
    const checkAdmission = async () => {
      const result = await validate(subject);
      if (!result.ok) refusal.reason = result.error.detail;
      return result;
    };
    const releaseRejected = async (reason: string) => {
      if (value.sends.length === 0) return await this.abandon(saved, reason);
      if (value.request.binding.kind === "base") return waiting(reason);
      const released = await this.candidates.retire(subject, value.request.key);
      return waiting(released.ok ? reason : released.error.detail);
    };
    const staged = await (async () => {
      const current = await checkAdmission();
      if (!current.ok) return current;
      const ownership = await this.candidates.beforeStage(value.request);
      return ownership.ok
        ? git.stage(enrollment, plan, checkAdmission)
        : ownership;
    })().catch(() =>
      portError("unavailable", "private gate staging unavailable")
    );
    if (!staged.ok) {
      return refusal.reason === undefined
        ? await this.abandon(saved, staged.error.detail)
        : await releaseRejected(refusal.reason);
    }

    const at = clock.now();
    if (!isGateTime(at) || at < pass.startedAt || at < value.requestedAt) {
      return await this.abandon(
        saved,
        "private gate clock precedes this request",
      );
    }
    const intent = { passId: pass.id, at, runId: null };
    const { candidateRetired: _retired, ...active } = value;
    const admitted = await this.save(revision, {
      ...active,
      sends: [...value.sends, intent],
    }, true);
    if (!admitted.ok) return await this.abandon(saved, admitted.error.detail);
    const discovered: { runs?: ObservedRuns } = {};
    const ownsIntent = async () => {
      const current = await this.deps.store.read(value.request.key);
      if (!current.ok) return current;
      if (
        current.value.revision !== admitted.value.revision ||
        current.value.value?.canonical !== null ||
        !sameGateValue(current.value.value, admitted.value.value)
      ) {
        return portError("conflict", "private gate dispatch intent changed");
      }
      return portOk(undefined);
    };
    const dispatched = await remote.dispatch(value.request, async () => {
      const owner = await ownsIntent();
      if (!owner.ok) return owner;
      if (last !== undefined) {
        const latest = await readPrivateGateRuns(
          this.deps.remote,
          admitted.value.value,
        );
        if (!latest.ok) return latest;
        // A response to an earlier POST may settle while the list is in flight.
        const current = await ownsIntent();
        if (!current.ok) return current;
        if (
          latest.value.canonical !== null || latest.value.duplicates.length > 0
        ) {
          discovered.runs = latest.value;
          return portError(
            "conflict",
            "private gate run appeared before retry",
          );
        }
      }
      const fresh = await checkAdmission();
      if (!fresh.ok) return fresh;
      return clock.now() < at + REVIEW_BOUND_MS
        ? fresh
        : portError("unavailable", "private gate dispatch intent expired");
    }, plan.defaultTip);
    let observed = admitted.value;
    if (!dispatched.ok && dispatched.notSent === true) {
      const reverted = await this.discardUnsent(admitted.value);
      if (!reverted.ok) return waiting(reverted.error.detail);
      if (refusal.reason !== undefined && value.sends.length > 0) {
        return await releaseRejected(refusal.reason);
      }
      observed = reverted.value;
    }
    if (discovered.runs?.canonical != null) {
      const { canonical, duplicates } = discovered.runs;
      return this.observe(
        subject,
        "advance",
        observed,
        canonical,
        duplicates,
        closed,
      );
    }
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

  private async discardUnsent(
    admitted: SavedRequest,
  ): Promise<PortResultV1<SavedRequest>> {
    const intent = admitted.value.sends.at(-1)!;
    const discard = (saved: SavedRequest) => {
      const next = withoutUnsentPrivateGateSend(saved.value, intent);
      return next === null
        ? Promise.resolve(
          portError("conflict", "private gate dispatch intent changed"),
        )
        : this.save(saved.revision, next);
    };
    const written = await discard(admitted);
    if (written.ok) return written;
    const current = await this.deps.store.read(admitted.value.request.key);
    if (!current.ok) return current;
    const { value, revision } = current.value;
    if (value === null || !isGitSha(revision)) return written;
    const refused = value.lastUnsent;
    return refused?.passId === intent.passId && refused.at === intent.at
      ? portOk({ value, revision })
      : await discard({ value, revision });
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
    canonical: PrivateGateRunV1,
    duplicates: readonly number[],
    closed: readonly SavedRequest[],
    proved?: PrivateGateVerificationV1<PrivateGateExecutionBindingV1>,
  ): Promise<GateDecision> {
    const { validate, remote, store, clock } = this.deps;
    const { value } = saved;
    const matchesRun = sameGateValue(canonical, value.canonical);
    const knownReceipt = matchesRun ? value.receipt : null;
    const result = proved ?? await remote.verify(value.request, canonical);
    if (result.kind === "passed") {
      const reconciled = await this.recheckClosed(subject, mode, closed);
      if (reconciled !== undefined) return reconciled;
    }
    const terminal = terminalReceipt(result, value.request, canonical);
    if (terminal === "invalid") {
      return waiting("private gate result contradicts the canonical run");
    }
    if (
      knownReceipt !== null &&
      (result.kind === "unproven" ||
        (terminal !== null && !sameGateValue(knownReceipt, terminal)))
    ) return waiting("private gate result changed for the same run attempt");

    if (mode === "verify") {
      if (result.kind === "unproven") return waiting(result.reason);
      if (result.kind === "waiting") return result;
      if (knownReceipt === null) {
        return waiting("private gate result awaits durable settlement");
      }
      if (value.request.binding.kind !== "base") {
        const comment = await store.readComment(value.request.binding);
        if (!comment.ok) return waiting(comment.error.detail);
        const row = comment.value.value;
        if (
          !row?.settled || value.commentId !== row.commentId ||
          !matchesComment(row, value.request, canonical)
        ) return commentPending();
      }
      const fresh = await validate(subject);
      return fresh.ok ? result : waiting(fresh.error.detail);
    }

    const unproven = result.kind === "unproven"
      ? { at: clock.now(), reason: result.reason }
      : undefined;
    if (
      unproven !== undefined &&
      (!isGateTime(unproven.at) || unproven.at < value.requestedAt)
    ) {
      return waiting("private gate clock precedes this request");
    }
    const { unproven: _closed, ...open } = value;
    const next: GateState = {
      ...open,
      ...(unproven === undefined ? {} : { unproven }),
      canonical,
      duplicates: [
        ...new Set([
          ...value.duplicates,
          ...duplicates,
        ]),
      ].filter((id) => id !== canonical.id).sort((a, b) => a - b),
      receipt: terminal ?? knownReceipt,
      commentId: matchesRun ? value.commentId : null,
    };
    const observed = sameGateValue(value, next)
      ? portOk(saved)
      : await this.save(saved.revision, next);
    if (!observed.ok) return waiting(observed.error.detail);
    if (result.kind === "unproven") {
      return privateGateUnprovenDecision(result.reason, closed.length + 1);
    }
    if (result.kind === "waiting") return result;

    const fresh = await validate(subject);
    if (!fresh.ok) return waiting(fresh.error.detail);
    return value.request.binding.kind === "base"
      ? result
      : await this.comment(subject, observed.value, result);
  }

  private comment(
    subject: PrivateGateSubjectV1,
    saved: SavedRequest,
    result: GateResult,
  ): Promise<GateDecision> {
    return settlePrivateGateComment(
      this.deps,
      subject,
      saved.value,
      result,
      (commentId) => this.save(saved.revision, { ...saved.value, commentId }),
    );
  }

  private async save(
    expectedRevision: GitSha | null,
    value: GateState,
    claimCandidate = false,
  ): Promise<PortResultV1<SavedRequest>> {
    const { store } = this.deps;
    if (claimCandidate && expectedRevision === null) {
      const prior = await this.candidates.retireSuperseded(
        value.request,
        this.observe.bind(this),
      );
      if (!prior.ok) return prior;
      if (value.request.binding.kind !== "base") {
        const live = await this.deps.validate(value.request.binding);
        if (!live.ok) return live;
      }
    }
    const written = await store.write(expectedRevision, value, claimCandidate);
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
  request: GateRequest,
  enrollment: PrivateGateEnrollmentV1,
  subject: PrivateGateSubjectV1,
  workflow: number,
  purpose: "candidate" | "base",
): boolean {
  const {
    kind,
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
  const expectedSubject = purpose === "base"
    ? { base: subject.base, baseRef: subject.baseRef }
    : subject;
  return (kind ?? "candidate") === purpose &&
    sameGateValue(plannedSubject, expectedSubject) &&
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

function sameGateWorkflow(
  left: PrivateGateExecutionBindingV1,
  right: PrivateGateExecutionBindingV1,
): boolean {
  return sameGateValue(left.target, right.target) &&
    sameGateValue(left.gate, right.gate) &&
    left.workflowId === right.workflowId &&
    left.workflowPath === right.workflowPath &&
    left.workflowBlob === right.workflowBlob && left.event === right.event &&
    sameGateValue(
      [...left.expectedJobs].sort(),
      [...right.expectedJobs].sort(),
    );
}

function terminalReceipt(
  result: PrivateGateVerificationV1<PrivateGateExecutionBindingV1>,
  request: GateRequest,
  run: PrivateGateRunV1,
): PrivateGateReceiptV1<PrivateGateExecutionBindingV1> | "invalid" | null {
  if (result.kind === "waiting" || result.kind === "unproven") return null;
  if (
    result.receipt.outcome !== result.kind ||
    !isGateReceipt(result.receipt, request, run)
  ) return "invalid";
  // The verifier can supply fresh private diagnostics to the correction, but
  // logs never enter the durable sidecar or any publication.
  const { version, outcome, aggregateConclusion, jobs, url } = result.receipt;
  return {
    version,
    request,
    run,
    outcome,
    ...(aggregateConclusion === undefined ? {} : { aggregateConclusion }),
    jobs: jobs.map(({ id, name, runnerId, conclusion }) => ({
      id,
      name,
      runnerId,
      conclusion,
    })).sort((a, b) => a.id - b.id),
    url,
  };
}

function waiting(reason: string): Extract<GateDecision, { kind: "waiting" }> {
  return { kind: "waiting", reason };
}
