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

export interface PrivateGateBindingV1 extends PrivateGateSubjectV1 {
  target: PrivateGateRepositoryV1;
  gate: PrivateGateRepositoryV1;
  workflowId: number;
  workflowPath: string;
  workflowBlob: GitSha;
  event: "workflow_dispatch";
  expectedJobs: readonly string[];
  tree: GitSha;
}

export interface PrivateGateRequestV1 {
  version: 1;
  binding: PrivateGateBindingV1;
  key: string;
  /** Short branch name, never a target or default branch. */
  ref: string;
  /** Deterministic parentless commit of binding.tree. */
  commit: GitSha;
  /** Absent on the first generation, preserving its deterministic Stage 2 ref. */
  generation?: number;
}

export function privateGateKey(
  binding: PrivateGateBindingV1,
  generation?: number,
): Promise<string> {
  return canonicalStringifySha256(
    generation === undefined ? binding : { binding, generation },
  );
}

export async function privateGateRequestForGeneration(
  first: PrivateGateRequestV1,
  generation: number,
): Promise<PrivateGateRequestV1> {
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
  request: PrivateGateRequestV1,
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

export interface PrivateGateReceiptV1 {
  version: 1;
  request: PrivateGateRequestV1;
  run: PrivateGateRunV1;
  outcome: "passed" | "failed";
  jobs: readonly PrivateGateJobV1[];
  /** GitHub HTML URL independently bound to the gate repository and run ID. */
  url: string;
  /** Untrusted, bounded private diagnostic text for corrective work only. */
  feedback?: string;
}

export type PrivateGateDecisionV1 =
  | { kind: "passed"; receipt: PrivateGateReceiptV1 }
  | { kind: "failed"; receipt: PrivateGateReceiptV1 }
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
] as const;

export type PrivateGateUnprovenReasonV1 =
  typeof PRIVATE_GATE_UNPROVEN_REASONS[number];

export type PrivateGateVerificationV1 =
  | Exclude<PrivateGateDecisionV1, { kind: "changed_ci" | "parked" }>
  | { kind: "unproven"; reason: PrivateGateUnprovenReasonV1 };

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

export interface PrivateGateDeliveryPortV1 {
  /** Only advance may stage, dispatch or publish a comment. Verify is read-only. */
  evaluate(
    subject: PrivateGateSubjectV1,
    mode: "advance" | "verify",
  ): Promise<PrivateGateDecisionV1>;
  /** Records a landing after its immutable parents and tree were observed. */
  recordLanding?(landing: PrivateGateLandingV1): Promise<PortResultV1<void>>;
}

export interface PrivateGateSendV1 {
  passId: string;
  at: number;
  runId: number | null;
}

export interface PrivateGateStateV1 {
  version: 1;
  request: PrivateGateRequestV1;
  requestedAt: number;
  sends: readonly PrivateGateSendV1[];
  canonical: PrivateGateRunV1 | null;
  duplicates: readonly number[];
  receipt: PrivateGateReceiptV1 | null;
  landing?: PrivateGateLandingV1;
  commentId: number | null;
  /** A fully verified run whose deterministic ref survived its journal. */
  adopted?: true;
  /** A completed generation that supplied neither a pass nor an executed failure. */
  unproven?: { at: number; reason: PrivateGateUnprovenReasonV1 };
}

/** One comment across all tested bases and run attempts of a published head. */
export interface PrivateGateCommentStateV1 {
  version: 1;
  key: string;
  run: PrivateGateRunV1;
  passId: string;
  at: number;
  commentId: number | null;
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
  read(key: string): Promise<
    PortResultV1<PrivateGateRevisionV1<PrivateGateStateV1>>
  >;
  write(
    expectedRevision: GitSha | null,
    next: PrivateGateStateV1,
  ): Promise<PortResultV1<PrivateGateWriteV1>>;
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
  request: PrivateGateRequestV1;
  defaultTip: PrivateGateDefaultTipV1;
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
  ): Promise<PrivateGateGitResultV1<PrivateGatePlanV1>>;
  stage(
    enrollment: PrivateGateEnrollmentV1,
    plan: PrivateGatePlanV1,
    beforeWrite: PrivateGateWriteGuardV1,
  ): Promise<PortResultV1<void>>;
}

export type PrivateGateWriteGuardV1 = () => Promise<PortResultV1<void>>;

export interface PrivateGateRemoteV1 {
  checkEnrollment(
    enrollment: PrivateGateEnrollmentV1,
  ): Promise<PortResultV1<{ workflowId: number }>>;
  dispatch(
    request: PrivateGateRequestV1,
    beforeWrite: PrivateGateWriteGuardV1,
    defaultTip: PrivateGateDefaultTipV1,
  ): Promise<PortResultV1<number>>;
  listRuns(
    request: PrivateGateRequestV1,
  ): Promise<PortResultV1<readonly PrivateGateListedRunV1[]>>;
  stageState(
    request: PrivateGateRequestV1,
  ): Promise<PortResultV1<"absent" | "exact">>;
  readRun(
    request: PrivateGateRequestV1,
    id: number,
  ): Promise<PortResultV1<PrivateGateRunV1>>;
  verify(
    request: PrivateGateRequestV1,
    run: PrivateGateRunV1,
  ): Promise<PrivateGateVerificationV1>;
  commentDeleted(
    request: PrivateGateRequestV1,
    id: number,
  ): Promise<PortResultV1<boolean>>;
  publishComment(
    request: PrivateGateRequestV1,
    receipt: PrivateGateReceiptV1,
    knownId: number | null,
    beforeWrite: PrivateGateWriteGuardV1,
    replaces?: number,
  ): Promise<PortResultV1<number>>;
}
