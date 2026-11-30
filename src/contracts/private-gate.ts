/** The protected controller stores gate evidence separately from V1 issue work. */
import type { GitSha } from "./brands.ts";
import { canonicalStringifySha256 } from "./canonical.ts";
import type { PortResultV1 } from "./ports.ts";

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
  ciPaths?: readonly string[];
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
}

export function privateGateKey(binding: PrivateGateBindingV1): Promise<string> {
  return canonicalStringifySha256(binding);
}

export function privateGateRef(key: string): string {
  return `sentinel-gates/${key}`;
}

export interface PrivateGateRunV1 {
  id: number;
  runNumber: number;
  attempt: number;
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
  | { kind: "changed_ci" };

export interface PrivateGateDeliveryPortV1 {
  /** Only advance may stage, dispatch or publish a comment. Verify is read-only. */
  evaluate(
    subject: PrivateGateSubjectV1,
    mode: "advance" | "verify",
  ): Promise<PrivateGateDecisionV1>;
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
  commentId: number | null;
}

export interface PrivateGateStoreV1 {
  read(key: string): Promise<
    PortResultV1<{
      revision: GitSha | null;
      value: PrivateGateStateV1 | null;
    }>
  >;
  write(
    expectedRevision: GitSha | null,
    next: PrivateGateStateV1,
  ): Promise<PortResultV1<"applied" | "conflict" | "ambiguous">>;
}

export interface PrivateGateGitV1 {
  /** Read-only planning and identity/CI policy checks. */
  prepare(
    enrollment: PrivateGateEnrollmentV1,
    subject: PrivateGateSubjectV1,
    workflowId: number,
  ): Promise<PortResultV1<PrivateGateRequestV1>>;
  stage(
    enrollment: PrivateGateEnrollmentV1,
    request: PrivateGateRequestV1,
  ): Promise<PortResultV1<void>>;
}

export interface PrivateGateRemoteV1 {
  checkEnrollment(
    enrollment: PrivateGateEnrollmentV1,
  ): Promise<PortResultV1<{ workflowId: number }>>;
  dispatch(request: PrivateGateRequestV1): Promise<PortResultV1<number>>;
  listRuns(
    request: PrivateGateRequestV1,
  ): Promise<PortResultV1<readonly PrivateGateRunV1[]>>;
  verify(
    request: PrivateGateRequestV1,
    run: PrivateGateRunV1,
  ): Promise<PrivateGateDecisionV1>;
  publishComment(
    request: PrivateGateRequestV1,
    receipt: PrivateGateReceiptV1,
    knownId: number | null,
  ): Promise<PortResultV1<number>>;
}
