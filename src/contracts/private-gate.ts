/** The protected controller stores gate evidence separately from V1 issue work. */
import type { GitSha } from "./brands.ts";
import { canonicalStringifySha256 } from "./canonical.ts";
import type { PortErrorV1, PortResultV1 } from "./ports.ts";

export interface PrivateGateRepositoryV1 {
  fullName: string;
  id: number;
}

export interface PrivateGateEnrollmentV1 {
  target: PrivateGateRepositoryV1;
  gate: PrivateGateRepositoryV1;
  workflowPath: string;
  workflowBlob: GitSha;
  event: "workflow_dispatch";
  dispatchCoversPullRequest: boolean;
  admission?: "open" | "drain";
  expectedJobs?: readonly string[];
  /** Additional target-owned CI control files/directories that must match the base. */
  ciPaths: readonly string[];
}

export interface PrivateGateSubjectV1 {
  workId: string;
  pullNumber: number;
  issueNumber: number;
  taskDigest: string;
  base: GitSha;
  head: GitSha;
  baseRef: string;
  headRef: string;
}

interface PrivateGateWorkflowBindingV1 {
  target: PrivateGateRepositoryV1;
  gate: PrivateGateRepositoryV1;
  workflowId: number;
  workflowPath: string;
  workflowBlob: GitSha;
  event: "workflow_dispatch";
  expectedJobs: readonly string[];
  tree: GitSha;
}

export interface PrivateGateBindingV1
  extends PrivateGateSubjectV1, PrivateGateWorkflowBindingV1 {
  kind?: "candidate";
}

/** The exact tested base tree, independent of any candidate or issue. */
export interface PrivateGateBaseBindingV1 extends PrivateGateWorkflowBindingV1 {
  kind: "base";
  base: GitSha;
  baseRef: string;
}

export type PrivateGateExecutionBindingV1 =
  | PrivateGateBindingV1
  | PrivateGateBaseBindingV1;

export interface PrivateGateRequestV1<
  Binding extends PrivateGateExecutionBindingV1 = PrivateGateBindingV1,
> {
  version: 1;
  binding: Binding;
  key: string;
  /** Short branch name, never a target or default branch. */
  ref: string;
  /** Deterministic parentless commit of binding.tree. */
  commit: GitSha;
  /** Absent on the first generation, preserving its deterministic Stage 2 ref. */
  generation?: number;
}

export function privateGateKey(
  binding: PrivateGateExecutionBindingV1,
  generation?: number,
): Promise<string> {
  return canonicalStringifySha256(
    generation === undefined ? binding : { binding, generation },
  );
}

export async function privateGateRequestForGeneration<
  Binding extends PrivateGateExecutionBindingV1,
>(
  first: PrivateGateRequestV1<Binding>,
  generation: number,
): Promise<PrivateGateRequestV1<Binding>> {
  if (generation === 0) return first;
  const key = await privateGateKey(first.binding, generation);
  return { ...first, generation, key, ref: privateGateRef(key) };
}

export function privateGateRef(key: string): string {
  return `sentinel-gates/${key}`;
}

export interface PrivateGateRunV1 {
  id: number;
  runNumber: number;
  attempt: number;
}

/** Runs on the unique ref with another commit contribute only to accounting. */
export interface PrivateGateListedRunV1 extends PrivateGateRunV1 {
  differentCommit?: true;
}

export function privateGateRunUrl(
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  run: PrivateGateRunV1,
): string {
  return `https://github.com/${request.binding.gate.fullName}/actions/runs/${run.id}/attempts/${run.attempt}`;
}

export interface PrivateGateJobV1 {
  id: number;
  name: string;
  runnerId: number;
  conclusion: string;
}

export interface PrivateGateReceiptV1<
  Binding extends PrivateGateExecutionBindingV1 = PrivateGateBindingV1,
> {
  version: 1;
  request: PrivateGateRequestV1<Binding>;
  run: PrivateGateRunV1;
  outcome: "passed" | "failed";
  /** Authenticated workflow conclusion when it differs from the verified jobs. */
  aggregateConclusion?: string | null;
  jobs: readonly PrivateGateJobV1[];
  /** GitHub HTML URL independently bound to the gate repository and run ID. */
  url: string;
  /** Untrusted, bounded private diagnostic text for corrective work only. */
  feedback?: string;
}

export type PrivateGateDecisionV1<
  Binding extends PrivateGateExecutionBindingV1 = PrivateGateBindingV1,
> =
  | { kind: "passed"; receipt: PrivateGateReceiptV1<Binding> }
  | { kind: "failed"; receipt: PrivateGateReceiptV1<Binding> }
  | { kind: "waiting"; reason: string }
  | { kind: "parked"; reason: string }
  | { kind: "changed_ci"; paths: readonly string[] };

const PRIVATE_GATE_ADOPTABLE_TERMINAL_REASONS = [
  "run_cancelled",
  "run_timed_out",
  "run_skipped",
  "run_startup_failure",
  "never_started",
] as const;

export function isPrivateGateAdoptableTerminalReason(reason: unknown): boolean {
  return PRIVATE_GATE_ADOPTABLE_TERMINAL_REASONS.some((known) =>
    known === reason
  );
}

export const PRIVATE_GATE_UNPROVEN_REASONS = [
  ...PRIVATE_GATE_ADOPTABLE_TERMINAL_REASONS,
  "run_unproven",
  "job_unproven",
  "dispatch_unobservable",
] as const;

export type PrivateGateUnprovenReasonV1 =
  typeof PRIVATE_GATE_UNPROVEN_REASONS[number];

export type PrivateGateVerificationV1<
  Binding extends PrivateGateExecutionBindingV1 = PrivateGateBindingV1,
> =
  | Exclude<PrivateGateDecisionV1<Binding>, { kind: "changed_ci" | "parked" }>
  | { kind: "unproven"; reason: PrivateGateUnprovenReasonV1 };

export type PrivateGateBaseDecisionV1 =
  | { kind: "passed" | "failed" }
  | { kind: "waiting" | "parked"; reason: string };

export interface PrivateGateMergeReceiptReferenceV1 {
  requestKey: string;
  runId: number;
  attempt: number;
}

export interface PrivateGateLandingV1 {
  reference: PrivateGateMergeReceiptReferenceV1;
  workId: string;
  pullNumber: number;
  base: GitSha;
  head: GitSha;
  mergeSha: GitSha;
  tree: GitSha;
}

export interface PrivateGateMergeProofV1 {
  workId: string;
  tree: GitSha;
  reference?: PrivateGateMergeReceiptReferenceV1;
}

export const PRIVATE_GATE_CANDIDATE_ABSENT = "private gate request is absent";
export const PRIVATE_GATE_RUN_PENDING = "run_pending";

export interface PrivateGateSettlementInputV1 {
  deadline: number;
  recoverySubject(
    state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  ): Promise<PrivateGateSubjectV1 | null>;
}

export interface PrivateGateDeliveryPortV1 {
  /** Trusted pass start. Returns the journal keys still awaiting observation. */
  settleTarget?(
    input: PrivateGateSettlementInputV1,
  ): Promise<PortResultV1<readonly string[]>>;
  candidateOwner?(
    baseRef: string,
  ): Promise<PortResultV1<PrivateGateSubjectV1 | null>>;
  /** Only advance may stage, dispatch or publish a comment. Verify is read-only. */
  evaluate(
    subject: PrivateGateSubjectV1,
    mode: "advance" | "verify",
  ): Promise<PrivateGateDecisionV1>;
  /** Observes and settles an existing candidate without opening or sending a request. */
  settleCandidate?(
    subject: PrivateGateSubjectV1,
  ): Promise<PrivateGateDecisionV1>;
  /** Attributes a candidate failure against the independently tested base tree. */
  evaluateBase?(
    subject: PrivateGateSubjectV1,
    mode: "advance" | "verify",
  ): Promise<PrivateGateBaseDecisionV1>;
  /** Records a landing after its immutable parents and tree were observed. */
  recordLanding?(
    landing: PrivateGateLandingV1,
    observation: { baseRef: string; parents: readonly GitSha[] },
  ): Promise<PortResultV1<void | "other_destination" | "off_tip">>;
}

export const PRIVATE_GATE_SENDS_PER_GENERATION = 2;

export interface PrivateGateSendV1 {
  passId: string;
  at: number;
  runId: number | null;
}

export interface PrivateGateStateV1<
  Binding extends PrivateGateExecutionBindingV1 = PrivateGateBindingV1,
> {
  version: 1;
  request: PrivateGateRequestV1<Binding>;
  requestedAt: number;
  sends: readonly PrivateGateSendV1[];
  /** Last intent the transport confirmed never reached the dispatch POST. */
  lastUnsent?: Pick<PrivateGateSendV1, "passId" | "at">;
  canonical: PrivateGateRunV1 | null;
  duplicates: readonly number[];
  receipt: PrivateGateReceiptV1<Binding> | null;
  landing?: PrivateGateLandingV1;
  /** The first repair that requested this base attribution, for accounting. */
  attributionWorkId?: string;
  commentId: number | null;
  /** A fully verified run whose deterministic ref survived its journal. */
  adopted?: true;
  /** A completed generation that supplied neither a pass nor an executed failure. */
  unproven?: { at: number; reason: PrivateGateUnprovenReasonV1 };
  /** This generation issued no dispatch and cannot be retried. */
  abandoned?: { passId: string };
}

export function privateGateRequestPending(
  state: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
): boolean {
  return state.receipt === null && state.unproven === undefined &&
    state.abandoned === undefined;
}

/** One comment across all tested bases and run attempts of a published head. */
export interface PrivateGateCommentStateV1 {
  version: 1;
  key: string;
  run: PrivateGateRunV1;
  passId: string;
  at: number;
  commentId: number | null;
  /** The exact comment body is bound before publication. */
  outcome?: PrivateGateReceiptV1["outcome"];
  /** Exact bodies a superseded claim may already have published. */
  previousBodies?: readonly string[];
  /** Known comment confirmed deleted before reserving a replacement. */
  replaces?: number;
  settled: boolean;
}

export type PrivateGateCommentAddressV1 = Pick<
  PrivateGateBindingV1,
  "target" | "pullNumber" | "head"
>;

export interface PrivateGateRevisionV1<T> {
  revision: GitSha | null;
  value: T | null;
}

type PrivateGateWriteV1 = "applied" | "conflict" | "ambiguous";

export interface PrivateGateStoreV1 {
  listPending?(
    targetId: number,
  ): Promise<PortResultV1<{ keys: readonly string[]; cursor: string | null }>>;
  markSettlementVisit?(
    targetId: number,
    key: string,
  ): Promise<PortResultV1<PrivateGateWriteV1>>;
  readCandidate(
    targetId: number,
    baseRef: string,
  ): Promise<
    PortResultV1<
      PrivateGateRevisionV1<PrivateGateStateV1<PrivateGateExecutionBindingV1>>
    >
  >;
  read(key: string): Promise<
    PortResultV1<
      PrivateGateRevisionV1<PrivateGateStateV1<PrivateGateExecutionBindingV1>>
    >
  >;
  write(
    expectedRevision: GitSha | null,
    next: PrivateGateStateV1<PrivateGateExecutionBindingV1>,
  ): Promise<PortResultV1<PrivateGateWriteV1>>;
  listForTree(
    targetId: number,
    workflowBlob: GitSha,
    tree: GitSha,
  ): Promise<
    PortResultV1<readonly PrivateGateStateV1<PrivateGateExecutionBindingV1>[]>
  >;
  readComment(address: PrivateGateCommentAddressV1): Promise<
    PortResultV1<PrivateGateRevisionV1<PrivateGateCommentStateV1>>
  >;
  writeComment(
    address: PrivateGateCommentAddressV1,
    expectedRevision: GitSha | null,
    next: PrivateGateCommentStateV1,
  ): Promise<PortResultV1<PrivateGateWriteV1>>;
}

export interface PrivateGateDefaultTipV1 {
  branch: string;
  commit: GitSha;
}

/** Transient gate preflight. A moved default branch does not change the request. */
export interface PrivateGatePlanV1 {
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>;
  defaultTip: PrivateGateDefaultTipV1;
  /** A base request reuses this pass's candidate admission at its write boundary. */
  subject?: PrivateGateSubjectV1;
}

export type PrivateGateGitResultV1<T> =
  | { ok: true; value: T }
  | { ok: false; error: PortErrorV1 & { changedPaths?: readonly string[] } };

export interface PrivateGateGitV1 {
  /** Read-only planning and identity/CI policy checks. */
  prepare(
    enrollment: PrivateGateEnrollmentV1,
    subject: PrivateGateSubjectV1,
    workflowId: number,
    kind?: "candidate" | "base",
  ): Promise<PrivateGateGitResultV1<PrivateGatePlanV1>>;
  stage(
    enrollment: PrivateGateEnrollmentV1,
    plan: PrivateGatePlanV1,
    beforeWrite: PrivateGateWriteGuardV1,
  ): Promise<PortResultV1<void>>;
}

export type PrivateGateWriteGuardV1 = () => Promise<PortResultV1<void>>;

export type PrivateGateDispatchResultV1 =
  | { ok: true; value: number }
  | { ok: false; error: PortErrorV1; notSent?: true };

export interface PrivateGateRemoteV1 {
  checkEnrollment(
    enrollment: PrivateGateEnrollmentV1,
  ): Promise<PortResultV1<{ workflowId: number }>>;
  dispatch(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
    beforeWrite: PrivateGateWriteGuardV1,
    defaultTip: PrivateGateDefaultTipV1,
  ): Promise<PrivateGateDispatchResultV1>;
  listRuns(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  ): Promise<PortResultV1<readonly PrivateGateListedRunV1[]>>;
  stageState(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  ): Promise<PortResultV1<"absent" | "exact">>;
  readRun(
    request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
    id: number,
  ): Promise<PortResultV1<PrivateGateRunV1>>;
  verify<Binding extends PrivateGateExecutionBindingV1>(
    request: PrivateGateRequestV1<Binding>,
    run: PrivateGateRunV1,
  ): Promise<PrivateGateVerificationV1<Binding>>;
  commentDeleted(
    request: PrivateGateRequestV1,
    id: number,
  ): Promise<PortResultV1<boolean>>;
  recoverComment(
    request: PrivateGateRequestV1,
    claim: PrivateGateCommentStateV1,
    beforeCleanup: PrivateGateWriteGuardV1,
  ): Promise<PortResultV1<number | null>>;
  publishComment(
    request: PrivateGateRequestV1,
    receipt: PrivateGateReceiptV1,
    knownId: number | null,
    beforeWrite: PrivateGateWriteGuardV1,
    replaces?: number,
    beforeCleanup?: PrivateGateWriteGuardV1,
    previousBodies?: readonly string[],
  ): Promise<PortResultV1<number>>;
}
