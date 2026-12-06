import type { ClosedCWaveRecoveryDepsV1 } from "../src/host/modern-matrix-recovery.ts";
import type { CiMinuteControllerV1 } from "../src/contracts/ci-minute-budget.ts";
import type { GitSha } from "../src/contracts/brands.ts";
import type { runMatrixUncertaintyMaintenance } from "../src/host/matrix-uncertainty-maintenance.ts";
import type { RepairStateSnapshotV1 } from "../src/contracts/state-snapshots.ts";
import type { ReviewTaskStatementV1 } from "../src/contracts/review-receipt.ts";
import type { HistoricalMatrixQuarantineDepsV1 } from "../src/host/matrix-actions.ts";
import type { ingestMatrixResults } from "../src/host/matrix.ts";
import type { RepositoryIdentityV1 } from "../src/contracts/shared.ts";
import type { MismatchDispositionObservationsV1 } from "./runtime-mismatch-recovery-disposition.ts";
import type { HostedPlanArtifactV1 } from "./hosted-autonomy-producer-requests.ts";
import type { HostedTreeChangesV1 } from "./hosted-autonomy-github-trees.ts";
import type { BaseReviewCommentV1 } from "../src/github/base-review-comments.ts";
import type {
  RepairStateWriter,
  StateReadView,
} from "../src/contracts/ports.ts";

/** Snapshot work record, as read from the durable repair state. */
export type HostedAutonomyRecordV1 = RepairStateSnapshotV1["work"][number];

export type HostedAutonomyReasonV1 =
  | "applied"
  | "no_change"
  | "retried"
  | "dispositioned"
  | "no_authorizing_review"
  | "base_moved"
  | "checks_pending"
  | "merge_refused"
  | "merge_not_observed"
  | "already_recorded"
  | "closed_issues"
  | "retired_records"
  | "foreign_author"
  | "release_not_terminal"
  | "clock_invalid"
  | "snapshot_invalid"
  | "write_conflict"
  | "write_ambiguous"
  | "write_unavailable"
  | "readback_unverified"
  | "identity_rejected"
  | "historical_quarantine_incomplete"
  | "deferred_matrix_history_budget"
  | "deferred_historical_quarantine"
  | "deferred_unexpected_error"
  | "unexpected_failure";

export interface HostedAutonomyResultV1 {
  kind: "hosted_autonomy";
  status: "applied" | "skipped" | "failed";
  reason: HostedAutonomyReasonV1;
  beforeHead: string | null;
  appliedHead: string | null;
  actions: readonly string[];
  revisions: readonly string[];
}

/** Remote merge facts this helper may not guess. */
export interface HostedAutonomyPullV1 {
  number: number;
  state: string;
  merged: boolean;
  mergeCommitSha: string | null;
  headSha: string | null;
  baseRef: string | null;
  baseSha: string | null;
  author: string | null;
  /** Required only when recovering a historical cleared publication. */
  mergedBy?: string | null;
  parents: readonly string[];
  /**
   * A single-parent (squash, #331) merge's own tree and the pull head's tree;
   * read only for that shape, absent or null when unread.
   */
  mergeTree?: string | null;
  headTree?: string | null;
  revisionOnBaseBranch: boolean;
  /** The pull's own base commit is an ancestor of the merge revision. */
  baseAncestorOfRevision: boolean;
  /**
   * GitHub's own `mergeable` answer from the same pull read: true or false
   * once computed, null while GitHub is still computing it. Absent on a
   * surface that does not report it, which never proves mergeability.
   */
  mergeable?: boolean | null;
}

/** Fresh pull status only; never a merged-delivery or ancestry proof. */
export interface HostedAutonomyPullStatusV1 {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
}

/**
 * One pull request whose head is EXACTLY a branch of the same repository (no
 * fork), as listed by head ref. Only the identity facts the base-refresh
 * credential-expiry re-admission rule verifies are carried.
 */
export interface HostedAutonomyHeadPullV1 {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  author: string | null;
}

/**
 * One workflow run on an exact head, as the complete run listing reports it.
 * `runAttempt` is GitHub's own durable re-run counter for that run.
 * `createdAt` is the run's first-attempt creation time (GitHub's `created_at`,
 * epoch milliseconds), where GitHub's re-run window starts; null when GitHub
 * did not report it as a strict UTC timestamp (an unknown age).
 *
 * The optional fields serve only the CI resume pass
 * (`hosted-autonomy-ci-resume.ts`); absent or null is unknown, which never
 * re-runs anything: `updatedAt` (GitHub's `updated_at`, for a completed run
 * the completion of its latest attempt), `attemptStartedAt` (`run_started_at`,
 * the latest attempt's start) and `workflowId` (`workflow_id`).
 */
export interface HostedAutonomyHeadRunV1 {
  id: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  createdAt: number | null;
  updatedAt?: number | null;
  attemptStartedAt?: number | null;
  workflowId?: number | null;
}

/**
 * One post-merge delivery observation on an exact commit (sentinel #337): a
 * check run (`id` is its check-run id) or a commit status (`id` is its
 * status id), with GitHub's own name/context, status and conclusion. A commit
 * status maps `pending` to an incomplete status and `error`/`failure` to a
 * failed conclusion. `startedAt` is epoch milliseconds, null when unknown.
 */
export interface HostedDeliveryCheckV1 {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly id: number;
  readonly startedAt: number | null;
}

export interface HostedAutonomyGitHubV1 {
  /** Trusted capabilities installed only on an enrolled private target. */
  privateGate?:
    import("../src/contracts/private-gate.ts").PrivateGateDeliveryPortV1;
  privateGateChecks?(
    head: GitSha,
  ): Promise<
    readonly import("../src/contracts/ports.ts").GitHubCheckV1[] | null
  >;
  /**
   * Post-merge delivery read (sentinel #337): every check run and commit
   * status on exactly `commit`, read from complete listings bound to that
   * commit, or null when either cannot be proven complete. Optional: a surface
   * without it never satisfies a non-empty `requiredForDelivery` policy, so
   * such a record waits and never closes on merge alone.
   */
  readDeliveryChecks?(
    commit: string,
  ): Promise<readonly HostedDeliveryCheckV1[] | null>;
  /**
   * One trusted progress comment on the source issue; true when GitHub
   * created it. Optional: a surface without it parks without a comment.
   */
  commentIssue?(number: number, body: string): Promise<boolean>;
  /**
   * The source issue's state and the commit its LATEST `closed` event names
   * (GitHub's own closing reference: a merge through `Resolves #N` names the
   * merge commit; a person's close names none). Null when the issue or its
   * complete event listing cannot be read. Optional: without it a delivery
   * park never reopens an issue.
   */
  readIssueClosingCommit?(
    number: number,
  ): Promise<{ open: boolean; closingCommit: string | null } | null>;
  /**
   * Trusted issue write (sentinel #337): reopen one issue with
   * `state_reason: "reopened"`; true when GitHub reports it open.
   */
  reopenIssue?(number: number): Promise<boolean>;
  /**
   * Close one pull request without merging it (its branch is kept); true
   * only when GitHub reports it closed and unmerged. Optional: a surface
   * without it never closes a retired record's pull request.
   */
  closePull?(number: number): Promise<boolean>;
  /**
   * The repository's own default branch, or null when it cannot be read. Only
   * a foreign repository consults this; the self scope keeps its recorded
   * `development` constant.
   */
  readDefaultBranch(): Promise<string | null>;
  /**
   * GitHub's answer about the repository's visibility, from the same
   * repository read as `readDefaultBranch` (one read per surface and run).
   * The private-target gate (`hosted-autonomy-private-targets.ts`) works a
   * repository only when this says public; absent or unreadable is not.
   */
  readVisibility?(): Promise<
    import("../src/repair/target-visibility.ts").TargetVisibilityV1
  >;
  /**
   * Current tip of one repository branch — the repository's configured base
   * branch or a managed candidate branch — or null when it cannot be read. The
   * response must name exactly `refs/heads/<branch>`: a ref that names any
   * other branch is not evidence for the requested branch and reads as null.
   */
  readBaseTip(branch: string): Promise<string | null>;
  /**
   * Self gate: true when the exact head carries a completed successful
   * check-run named `test-local`. The whole check-run listing is read and must
   * be proven complete and consistent; an unreadable, incomplete, drifted,
   * duplicated or malformed read is never green, and a later page may not hide
   * the named check or a failure.
   */
  hasSuccessfulCheck(head: string): Promise<boolean>;
  /**
   * Foreign gate, tri-state (sentinel issue #154). True when the exact head
   * carries at least one check-run, every one of them is completed with
   * conclusion `success` and, when `base` names the commit the head is tested
   * against, the head reports every check name of each `base` check suite it
   * shares a name with (`missingExpectedChecks`: a `needs:` job GitHub has not
   * created yet is not green). False for a readable listing that fails any of
   * that (pending, queued, failed or a missing expected check). Null when it
   * is unreadable: a head or base listing that cannot be proven complete
   * across every page or is malformed, or a head with no check-run at all.
   * Only true is green; null is no evidence either way, never red.
   */
  hasAllChecksGreen(head: string, base?: string): Promise<boolean | null>;
  /**
   * Base-repair read: the names of the check runs on the exact commit whose
   * latest run of that name completed with one of `conclusions`, leaving out
   * a GitHub Actions run whose job never started (no step, no runner: a
   * billing or spending-limit stop; bounded job reads, an unreadable job
   * keeps its failure). Empty when none did, null when the complete listing
   * cannot be read. `strict` (the base-repair filing read) is null too when
   * any failed Actions job went unjudged (past the job-read bound, or its
   * read refused or mismatched), so a check that may never have started is
   * never named red; when one lay past the bound (more failed Actions jobs
   * than the read judges, a condition of the commit rather than a read
   * fault), `onOverBound` is called first. Optional: a surface without it
   * files no base-repair issue.
   */
  failedChecks?(
    commit: string,
    conclusions: readonly string[],
    options?: { strict?: boolean; onOverBound?: () => void },
  ): Promise<string[] | null>;
  /**
   * CI resume read: true when the latest attempt of completed workflow run
   * `id` on `head` failed only through jobs that never started (at least one
   * failed job, each with no step and no runner), false when a failed job
   * ran, null when its job listing cannot be read completely and bound to
   * that run and head. Optional: a surface without it resumes nothing.
   */
  runNeverStarted?(id: number, head: string): Promise<boolean | null>;
  /**
   * `baseBranch` is the branch the merge must be integrated into; a merged
   * pull whose integration cannot be verified without it reads as null.
   */
  readPull(
    number: number,
    baseBranch: string | null,
  ): Promise<HostedAutonomyPullV1 | null>;
  /**
   * Exact current pull status for retirement only. No ancestry is read or
   * authorized. Malformed or unavailable evidence cannot retire. A surface
   * without this capability retains its existing full-reader path.
   */
  readPullStatus?(
    number: number,
  ): Promise<HostedAutonomyPullStatusV1 | null>;
  /**
   * Every pull request (any state) whose head is exactly `branch` of THIS
   * repository, or null when that listing cannot be read and proven complete.
   * Optional: a surface without it re-admits no base-refresh terminal block,
   * because the owned PR on the exact branch could not be verified.
   */
  listPullsByHeadRef?(
    branch: string,
  ): Promise<readonly HostedAutonomyHeadPullV1[] | null>;
  /**
   * Every path pull request `number` changes, a rename's previous path
   * included, or null when the listing cannot be read and proven complete
   * (GitHub lists at most 3000 files). Optional: a fixture surface without
   * it skips the merge gate's protected-path check (issue #158).
   */
  listPullFiles?(number: number): Promise<readonly string[] | null>;
  /**
   * The job names GitHub Actions ran to `success` on the exact commit (the
   * latest run of each name; never a commit status, a backup-CI stand-in or
   * another app's check), sorted; null when the complete listing cannot be
   * read. The 2026-11-17 rule for a pull request that changes a
   * CI-executable path compares its head with its base; absent, that rule
   * fails closed.
   */
  targetCiSuccessNames?(sha: string): Promise<readonly string[] | null>;
  /**
   * The heads of the most recently merged pull requests into `baseBranch`
   * (the repository's default branch when absent), newest merge first: the
   * reference of the 2026-11-18 CI rule (`src/github/merged-pull-heads.ts`,
   * the runtime's exact query and parse); null when unreadable. Absent, the
   * rule refuses.
   */
  mergedPullHeads?(
    baseBranch?: string,
  ): Promise<{ heads: readonly string[]; complete: boolean } | null>;
  /**
   * True when the source issue is open, false when it is closed or missing,
   * null when that cannot be read. Only a definitive false stops a retry.
   */
  readIssueOpen(number: number): Promise<boolean | null>;
  /**
   * Trusted, independent read of the exact source-issue task statement this
   * delivery must fulfill: the issue's own number, title and body with the
   * canonical digest of that text, read over THIS repository's authenticated
   * surface immediately before a merge, release request or closure. Null means
   * the statement could not be read or bounded, which never authorizes
   * issue-backed delivery. Absent means the surface cannot supply it, which
   * also fails closed for issue-backed records.
   */
  readIssueTask?(number: number): Promise<ReviewTaskStatementV1 | null>;
  /**
   * The issue's number, text, state and author (login and numeric id), as the
   * runtime's issue read parses them; null when unreadable or absent. Read by
   * the launcher's admission gate (`hosted-autonomy-pull-file-gates.ts`).
   */
  readIssueFacts?(
    number: number,
    requireLabels?: boolean,
  ): Promise<
    import("./hosted-autonomy-issue-facts.ts").HostedIssueFactsV1 | null
  >;
  /** Exact current source opt-out projection; null/absent cannot authorize gateway closure. */
  readIssueOptedOut?(number: number): Promise<boolean | null>;
  /**
   * True only when `base` is a strict ancestor of `tip` on THIS repository,
   * proven by the compare `base...tip` (status `ahead`, base and merge base
   * both exactly `base`). Optional: a surface without it proves nothing, so
   * no moved-base merge is ever made over it.
   */
  baseAdvanced?(base: string, tip: string): Promise<boolean>;
  /**
   * The exact text of the regular file at `path` in THIS repository at the
   * exact commit `revision` (the contents API with that commit as the ref),
   * or null when either is malformed (a full commit SHA, a plain path) or
   * the file cannot be read whole and proven: GitHub's answer must be a
   * regular file at exactly that path, its decoded bytes must have its size
   * (at most `READ_FILE_AT_MAX_BYTES`) and hash to its blob id, and they
   * must be UTF-8. Optional: a surface without it proves nothing (the
   * base-repair installed-runtime gate reads the cap's source with it on the
   * Sentinel repository).
   */
  readFileAt?(path: string, revision: string): Promise<string | null>;
  /**
   * SHA-256 (lowercase hex) of the exact bytes of GitHub's merge-base diff of
   * `head` against `base` in THIS repository (compare `base...head`, diff
   * media type), or null when it cannot be read whole within its bound. The
   * carried merge's evidence only: a rendered diff abbreviates blob ids and
   * folds binary changes, so it proves no exact patch.
   */
  comparePatchDigest?(base: string, head: string): Promise<string | null>;
  /**
   * The exact merge-base patch of `head` against `base` in THIS repository:
   * every changed path as (path, old mode, old blob id, new mode, new blob
   * id) between the merge base's and the head's recursive trees, or null when
   * any read fails or GitHub truncates a tree. Optional: a surface without it
   * proves no carried patch, so it never makes a carried merge.
   */
  mergeBaseTreeChanges?(
    base: string,
    head: string,
  ): Promise<HostedTreeChangesV1 | null>;
  /**
   * The exact bytes of one blob of THIS repository by its full object id, or
   * null when it cannot be read whole within the carried drift bound
   * (`CARRIED_DRIFT_MAX_BLOB_BYTES`). The carried patch proof checks every
   * blob against its id. Optional: a surface without it carries no base
   * drift, so a drifted carried patch reads as changed.
   */
  readBlob?(sha: string): Promise<Uint8Array | null>;
  /**
   * One exact comment of one issue of THIS repository (id, body, author), or
   * null when it cannot be read or belongs to another issue. Optional: a
   * surface without it recovers no historical base-review verdict
   * (`hosted-autonomy-base-review-verdicts.ts`).
   */
  readIssueComment?(
    issue: number,
    id: number,
  ): Promise<BaseReviewCommentV1 | null>;
  /**
   * Expected-head merge; null on any refusal. `message`, when given, is the
   * merge commit's plain evidence text (the carried merge's proof).
   */
  merge(
    number: number,
    head: string,
    message?: string,
  ): Promise<{ merged: boolean; sha: string | null } | null>;
  /**
   * The tree of one exact commit of THIS repository, or null when it cannot
   * be read. Optional: a surface without it verifies no delivery-train
   * landing (sentinel #330), so no train merges over it.
   */
  readCommitTree?(sha: string): Promise<string | null>;
  /** Idempotent issue closure: true when the issue ends closed. */
  closeIssue(number: number): Promise<boolean>;
  /**
   * Workflow-run ids parked for approval on exactly this commit, read from the
   * complete listing (a parked run on a later page is still found). A listing
   * that cannot be proven complete approves nothing.
   */
  listParkedRuns(head: string): Promise<number[]>;
  /** Approve one parked workflow run; true when the approval was accepted. */
  approveRun(id: number): Promise<boolean>;
  /**
   * Every workflow run on exactly this commit, read from the complete listing
   * and bound to that head, or null when it cannot be proven complete and
   * well formed. Optional: a surface without it re-runs nothing.
   */
  listHeadRuns?(
    head: string,
  ): Promise<readonly HostedAutonomyHeadRunV1[] | null>;
  /**
   * Re-run the failed jobs of one workflow run; true when GitHub accepted the
   * request (any 2xx, whatever the body). Optional, like `listHeadRuns`.
   */
  rerunFailedJobs?(id: number): Promise<boolean>;

  /** Optional trusted effect evidence; absent means no disposition reads or writes. */
  mismatchDisposition?: MismatchDispositionObservationsV1;

  /**
   * Optional self-observation capability. Present only where the deployment
   * may read its own Actions history and file defects into its own tracker.
   */
  selfObservation?: HostedSelfObservationV1;

  /**
   * Optional trusted launcher capability: list and create issues in THIS
   * repository for review follow-ups. Absent means no follow-up is filed.
   */
  followUpIssues?: HostedFollowUpIssuesV1;

  /**
   * Optional trusted launcher capability: list the App's issues and file a
   * base-repair issue in THIS repository. Absent means none is filed.
   */
  baseRepairIssues?: HostedBaseRepairIssuesV1;
  /**
   * Optional trusted launcher capability: the owner-action capability issue
   * of THIS repository (`ops/hosted-autonomy-target-capability.ts`).
   */
  capabilityIssues?:
    import("../src/repair/target-capability.ts").TargetCapabilityIssuesV1;
  /**
   * The target tree facts at exactly this commit
   * (`src/host/target-tree-facts.ts`), or null when unreadable.
   */
  readTreeFacts?(
    commit: string,
  ): Promise<
    import("../src/host/target-policy-generic.ts").TargetTreeFactsV1 | null
  >;

  /**
   * Optional trusted launcher capability: the owner's `sentinel:retry` label
   * on THIS repository's issues (`ops/hosted-autonomy-retry-label.ts`).
   * Absent means no label exit is read or taken.
   */
  retryLabel?: HostedRetryLabelV1;
  /** Sentinel's own CI-outage tracker (used on the self scope only). */
  ciOutageTracker?:
    import("./hosted-autonomy-outage-observation.ts").OutageTrackerV1;
  /**
   * The start class of one target tip's complete check listing (never
   * started, started, undetermined), or null when it cannot be read.
   */
  classifyTipStart?(
    tip: string,
  ): Promise<
    import("./hosted-autonomy-outage-observation.ts").OutageTipStartV1 | null
  >;
}

/** The owner's one-label re-admission handle (redesign 2026-10-25, C6). */
export interface HostedRetryLabelV1 {
  /**
   * Numbers of THIS repository's OPEN issues (never pull requests) that carry
   * the `sentinel:retry` label, from one complete bounded listing; null when
   * the listing cannot be proven complete and well formed.
   */
  listOpenRetryLabeled(): Promise<ReadonlySet<number> | null>;
  /**
   * Remove `sentinel:retry` from one issue: true only when GitHub accepted
   * the removal and its answer (the remaining labels) no longer carries it.
   */
  removeRetryLabel(number: number): Promise<boolean>;
}

/** One issue or pull request of a created-since listing. */
export interface HostedIssueListingItemV1 {
  number: number;
  /** The creator's login, exactly as GitHub reports it. */
  author: string;
  /** GitHub's `created_at`, epoch milliseconds. */
  createdAt: number;
  /** True for a pull request (the issues listing returns both). */
  pullRequest: boolean;
  /** The body's first line (LF or CRLF), empty for an empty body. */
  firstLine: string;
  /** The title, when GitHub reports one as a string. */
  title?: string;
  /**
   * The creator's relation to the repository (`author_association`:
   * `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`, ...), when
   * GitHub reports one as a non-empty string.
   */
  authorAssociation?: string;
  /** Open or closed, when GitHub reports either. */
  state?: "open" | "closed";
}

/** One issue or pull request the sentinel App created. */
export interface HostedAppIssueV1 {
  number: number;
  state: "open" | "closed";
  /** True for a pull request (the issues listing returns both). */
  pullRequest: boolean;
  /** The body's first line (LF or CRLF), empty for an empty body. */
  firstLine: string;
  /** The title, exactly as GitHub reports it. */
  title: string;
  /** GitHub's `created_at`, epoch milliseconds. */
  createdAt: number;
}

/** Launcher-only base-repair issues of ONE repository (the App token). */
export interface HostedBaseRepairIssuesV1 {
  /**
   * Every issue and pull request of this repository the sentinel App
   * created, open or closed, from one complete bounded listing; null when it
   * cannot be proven complete, App-created and bound to this repository, and
   * `"over_bound"` when the App holds more items than the bound reads (a
   * full last page at the bound: a condition of the target, not a fault).
   */
  listAppAuthored(): Promise<readonly HostedAppIssueV1[] | "over_bound" | null>;
  /**
   * The base-repair daily brake's read, independent of the `creator`
   * filter: every issue and pull request of this repository, any author,
   * created at or after `sinceMs`, newest first (the follow-up pass's
   * listing, `HostedFollowUpIssuesV1.listCreatedSince`). Null when it cannot
   * be read and validated.
   */
  listCreatedSince(input: {
    sinceMs: number;
    maxPages: number;
  }): Promise<readonly HostedIssueListingItemV1[] | null>;
  /**
   * Create one issue with exactly this title and body and no label: its
   * number only when GitHub's answer is this repository's App-created issue
   * echoing the exact text; otherwise null (the create may still have
   * happened).
   */
  create(input: { title: string; body: string }): Promise<number | null>;
}

/** The creator and first body line of one existing issue (never a PR). */
export interface HostedIssueOriginV1 {
  number: number;
  author: string;
  firstLine: string;
}

/**
 * Launcher-only issue capability for review follow-ups in ONE repository,
 * over the sentinel App token. Every answer is bound to the exact repository
 * identity; anything unproven is null.
 */
export interface HostedFollowUpIssuesV1 {
  /**
   * Every issue and pull request created at or after `sinceMs`, newest first.
   * A short last page proves completeness; when the page bound is reached the
   * returned prefix is still proven down to its oldest item. Null means the
   * prefix itself could not be read and validated.
   */
  listCreatedSince(input: {
    sinceMs: number;
    maxPages: number;
  }): Promise<readonly HostedIssueListingItemV1[] | null>;
  /** One existing issue's creator and first body line, or null. */
  readIssueOrigin(number: number): Promise<HostedIssueOriginV1 | null>;
  /**
   * Create one issue with exactly this title and body, optionally adding the
   * named labels. The new number only when GitHub's answer is an issue of this
   * repository created by the sentinel App that echoes the exact text;
   * otherwise null (the create may still have happened).
   */
  create(input: {
    title: string;
    body: string;
    labels?: readonly string[];
  }): Promise<number | null>;
}

export interface HostedSelfRunV1 {
  id: number;
  name: string;
  conclusion: string | null;
  createdAt: string;
}

export interface HostedSelfJobV1 {
  id: number;
  name: string;
  conclusion: string | null;
}

/**
 * Optional self-observation surface: this deployment's own recent workflow
 * runs, the failed job logs (bounded read) and the issue write used to report
 * a defect class. Absent means the pass is skipped entirely — no reads, no
 * writes — so a host without the capability behaves exactly as before.
 */
export interface HostedSelfObservationV1 {
  listRuns(input: {
    sinceIso: string;
    limit: number;
  }): Promise<HostedSelfRunV1[] | null>;
  listJobs(runId: number): Promise<HostedSelfJobV1[] | null>;
  readJobLog(
    input: { jobId: number; maxBytes: number },
  ): Promise<string | null>;
  listOpenIssueBodies(): Promise<string[] | null>;
  fileIssue(
    input: { title: string; body: string; labels?: string[] },
  ): Promise<number | null>;
}

/**
 * The protected maintenance matrix slice. `readPlanArtifact` is the
 * launcher-only native listing of one producer run's exact plan artifact (null
 * when unlisted); when absent, the authenticated transport alone decides.
 */
export type HostedClosedMatrixDepsV1 = ClosedCWaveRecoveryDepsV1 & {
  readPlanArtifact?(
    run: { runId: number; runAttempt: number },
    deadline: number,
  ): Promise<HostedPlanArtifactV1 | null>;
  /**
   * A producer pass's matrix consumer. Production never sets it and uses
   * ingestMatrixResults; a test substitutes the consumer's exact report.
   */
  ingest?: typeof ingestMatrixResults;
};

export interface HostedAutonomyDepsV1 {
  /** Trusted shared CI capability; production installs the explicit inactive instance. */
  ciMinutes: CiMinuteControllerV1;
  /** Trusted queue composition. Production gateway maintenance refuses when missing. */
  queue?:
    import("./hosted-autonomy-queue-contracts.ts").HostedQueueCoordinatorDeps;
  /** Shared custody for every prephase, retry, delivery and follow-up consumer. */
  queueCustody?:
    import("./hosted-autonomy-queue-context.ts").HostedQueueCustodyContext;
  onQueueCustodyReady?(ready: boolean): void | Promise<void>;
  state: StateReadView & RepairStateWriter;
  /**
   * Trusted hot/cold repair-tier step (#324). Absent: the pass never moves a
   * record between tiers. The store is the same trusted repair writer.
   */
  repairTiers?: {
    store: import("../src/state/state-repair-tier-store.ts").RepairTierStore;
    /** Committed targets, including repositories with no hot rows. */
    configuredRepositories?: readonly RepositoryIdentityV1[];
    /** Complete open-issue numbers of one repository, or a typed failure. */
    listOpenIssueNumbers(
      repository: RepositoryIdentityV1,
    ): Promise<
      import("../src/contracts/ports.ts").PortResultV1<readonly number[]>
    >;
    /** Rows one pass may demote (default HOSTED_REPAIR_TIER_BUDGET). */
    demotionBudget?: number;
  };
  /** Trusted derived discovery only, never work/charge/settlement authority. */
  currentMatrixIndex?:
    import("../src/contracts/maintenance-index.ts").CurrentMatrixIndexPortV1;
  /**
   * Resolve the GitHub surface for one exact repository identity. A null (or
   * throwing) resolver is an unreadable surface: the affected record is
   * skipped with an explicit action and nothing changes. No repository ever
   * borrows another repository's surface.
   */
  githubFor(repository: RepositoryIdentityV1): HostedAutonomyGitHubV1 | null;
  /**
   * The private-target gate (owner decision 2026-11-18): `runHostedAutonomy`
   * reads and writes state, and resolves surfaces, only through it, so no
   * pass touches a foreign repository outside the verified target class. The
   * production maintenance composition (`hosted-autonomy-main.ts`) always
   * sets it; a test composition without it runs ungated.
   */
  privateTargets?:
    import("./hosted-autonomy-private-targets.ts").PrivateTargetGateV1;
  /**
   * `owner/name` of every committed backup CI target
   * (`sentinel.backup-ci-targets.json`); absent means none.
   */
  backupCiTargets?: readonly string[];
  clock: { now(): number };
  /**
   * Trusted post-merge delivery-check names for one repository (sentinel
   * #337), for tests. Production never sets it and uses the host-authored
   * `targetDeliveryCheckPolicyV1`.
   */
  requiredForDelivery?(repository: RepositoryIdentityV1): readonly string[];
  /** Present on protected maintenance; rejection-only, before retry/delivery. */
  historicalMatrix?: HistoricalMatrixQuarantineDepsV1;
  closedMatrix?: (
    state?: StateReadView & RepairStateWriter,
  ) => Promise<HostedClosedMatrixDepsV1>;
  /** Charged uncertainty only; no producer, artifact, health or release authority. */
  uncertainMatrix?: (
    state?: StateReadView & RepairStateWriter,
    protectedRecordIds?: ReadonlySet<string>,
  ) => ReturnType<typeof runMatrixUncertaintyMaintenance>;
  /**
   * Exact corrected runtime revisions for the refresh re-arm, each with its
   * pinned activation bound. Production never sets it and uses
   * HOSTED_AUTONOMY_REFRESH_REARM_RUNTIMES.
   */
  refreshRearmRuntimes?: readonly HostedRefreshRearmRuntimeV1[];
  /**
   * Exact conflict-resolution runtime revisions for the conflict
   * re-admission, each with its pinned activation bound. Production never
   * sets it and uses HOSTED_AUTONOMY_CONFLICT_RESOLUTION_RUNTIMES.
   */
  conflictResolutionRuntimes?: readonly HostedRefreshRearmRuntimeV1[];
  /**
   * Delivery trains (sentinel #330): the durable train ledger and each
   * repository's deterministic composer. Absent: no train is built and the
   * delivery pass merges one exact-tip record at a time, as before.
   */
  deliveryTrain?:
    import("./hosted-autonomy-train-types.ts").HostedDeliveryTrainDepsV1;
  /**
   * The cycle's throughput collector (#338); the delivery pass adds
   * `trainsBuilt`, `targetCiRunsTriggered` and `mergesCompleted` to it.
   */
  metrics?:
    import("../src/contracts/throughput-metrics-collector.ts").MetricsCollectorV1;
  /**
   * The moved-base spent merge (decision D3) for tests of its gate.
   * Production never sets it and uses HOSTED_AUTONOMY_SPENT_MOVED_BASE_MERGE.
   */
  spentMovedBaseMerge?: boolean;
  /**
   * The legacy review cutoff for tests of the legacy class. Production never
   * sets it and uses the one pinned cutoff under a proven CI-first runtime
   * (`launcherLegacyCutoff`).
   */
  legacyReviewCutoff?: number | null;
  /**
   * Exact acceptance-correction runtime revisions for the B6a re-admission,
   * for tests. Production never sets it and uses
   * HOSTED_AUTONOMY_ACCEPTANCE_CORRECTION_RUNTIMES.
   */
  acceptanceCorrectionRuntimes?: ReadonlySet<string>;
  /** Clean native-verified executing source; stamped only by protected main. */
  acceptanceCorrectionSourceRevision?: GitSha;
  /**
   * `repeatFailureRouteIdentity` of the non-secret model-route selector this
   * maintenance job was handed; a change re-arms a repeat-failure park.
   * Absent means the unset selector (`REPEAT_FAILURE_DEFAULT_ROUTE`).
   */
  modelRoute?: string;
}

/** One corrected runtime the refresh re-arm trusts, pinned in launcher source. */
export interface HostedRefreshRearmRuntimeV1 {
  /** The exact runtime revision; never a generation number. */
  revision: string;
  /**
   * Epoch milliseconds no later than the revision's first activation: the
   * instant of the launcher commit that pins this entry, which precedes the
   * owner install that commit performs.
   */
  activatedNotBefore: number;
}

/** Fixed safe categories for maintenance failure logging; never raw text. */
export type MaintenanceFailureCategoryV1 =
  | "historical_quarantine_incomplete"
  | "historical_matrix_recovery"
  | "current_matrix_ingestion"
  | "closed_c_maintenance"
  | "unexpected_error";
