/** Checks and gate receipt binding shared by repair and merge executors. */
import { isGitSha } from "../contracts/brands.ts";
import type { GitHubCheckV1 } from "../contracts/ports.ts";
import type {
  PrivateGateDecisionV1,
  PrivateGateDeliveryPortV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import { ACTIONS_APP_SLUG } from "../github/never-started-job.ts";
import {
  latestChecksByName,
  type RequiredChecksState,
  requiredChecksState,
} from "../github/port-merge-policy.ts";
import { trustedCheckName } from "./ci-correction-policy.ts";
import { isGreenConclusion, latestChecks } from "./ci-rejection.ts";
import { selectMergeGateChecksV1 } from "./merge-gate-checks.ts";

/** Pending checks retain their routing while an executed failure bars dispatch. */
type TargetChecks =
  | { kind: "ready"; blocksDispatch: false }
  | { kind: "waiting"; blocksDispatch: boolean }
  | {
    kind: "failed";
    blocksDispatch: true;
    failed: GitHubCheckV1[];
    detail: string;
  };

function supersededBySuccessfulAttempt(
  failed: GitHubCheckV1,
  checks: readonly GitHubCheckV1[],
): boolean {
  const run = failed.actionsJob;
  if (run?.kind !== "executed") return false;
  const siblings = checks.filter((check) =>
    check.app === ACTIONS_APP_SLUG && check.backup === undefined &&
    check.name === failed.name && check.head === failed.head
  );
  // An unresolved sibling could belong to either attempt. Count authenticated
  // Actions job identities even when the sibling skipped or never ran.
  if (
    siblings.some((check) =>
      check.actionsJob?.runId === undefined ||
      check.actionsJob.attempt === undefined
    )
  ) return false;
  const sameRun = siblings.filter((check) =>
    check.actionsJob?.runId === run.runId
  );
  const unique = (attempt: number) =>
    sameRun.filter((item) => item.actionsJob?.attempt === attempt).length === 1;
  return unique(run.attempt) && sameRun.some((check) => {
    const newer = check.actionsJob;
    return newer?.kind === "executed" && newer.attempt > run.attempt &&
      check.conclusion === "success" && unique(newer.attempt);
  });
}

/**
 * GitHub's current check-run listing can contain jobs of the same name from
 * different workflows, alongside commit statuses of that name. A newer
 * observation from another producer cannot replace a failed Actions job.
 */
export function privateGateTargetCheckState(
  repository: Pick<RepositoryIdentityV1, "owner" | "name">,
  checks: readonly GitHubCheckV1[],
): TargetChecks {
  const native = selectMergeGateChecksV1(repository, checks).checks
    .filter((check) =>
      check.backup === undefined && check.neverStarted !== true &&
      check.advisory !== true
    );
  const separate: GitHubCheckV1[] = [];
  const other = new Map<string, GitHubCheckV1[]>();
  for (const check of native) {
    if (check.app === ACTIONS_APP_SLUG || check.origin?.producer === null) {
      separate.push(check);
      continue;
    }
    const producer = check.origin === undefined
      ? `legacy:${check.app ?? ""}`
      : `${check.origin.kind}:${check.origin.producer}`;
    const group = other.get(producer) ?? [];
    group.push(check);
    other.set(producer, group);
  }
  const reported = [...separate, ...[...other.values()].flatMap(latestChecks)];
  const failed = reported.filter((check) =>
    check.status === "completed" && !isGreenConclusion(check.conclusion) &&
    !supersededBySuccessfulAttempt(check, checks)
  );
  if (
    reported.some((check) =>
      check.status !== "completed" ||
      (check.actionsJob?.kind === "unreadable" &&
        check.conclusion !== "skipped" && check.conclusion !== "neutral")
    )
  ) {
    return {
      kind: "waiting",
      blocksDispatch: failed.some((check) =>
        check.actionsJob?.kind === "executed" ||
        (check.actionsJob === undefined && check.app !== ACTIONS_APP_SLUG &&
          check.origin?.kind !== "commit_status" && check.startedAt !== null &&
          check.conclusion !== null)
      ),
    };
  }
  if (failed.length > 0) {
    const names = [
      ...new Set(
        failed.map((check) =>
          `${trustedCheckName(check.name)}(${check.conclusion ?? "unknown"})`
        ),
      ),
    ];
    return {
      kind: "failed",
      blocksDispatch: true,
      failed,
      detail: `CI checks failed: ${names.join(", ")}`,
    };
  }
  return { kind: "ready", blocksDispatch: false };
}

/** Apply configured requirements after the merge executor verifies the receipt. */
export function privateGateRequiredChecksState(
  names: string[],
  checks: GitHubCheckV1[],
  expectedJobs: readonly string[],
): RequiredChecksState {
  if (names.length === 0) return "pass";
  const latest = latestChecksByName(checks);
  const covered = new Set(expectedJobs);
  const required = names.filter((name) => {
    if (!covered.has(name)) return true;
    const check = latest.get(name);
    if (check === undefined) return false;
    if (
      check.status !== "completed" ||
      check.conclusion === null || isGreenConclusion(check.conclusion)
    ) return true;
    const neverStarted = check.neverStarted === true &&
      check.conclusion === "failure" && check.app === ACTIONS_APP_SLUG &&
      check.origin?.kind === "check_run" && check.backup === undefined;
    return !neverStarted && !supersededBySuccessfulAttempt(check, checks);
  });
  return requiredChecksState(required, checks);
}

/** The trusted journal must return evidence for precisely the subject supplied. */
export async function evaluatePrivateGate(
  gate: PrivateGateDeliveryPortV1,
  subject: PrivateGateSubjectV1,
  mode: "advance" | "verify" | "settle",
  target: Pick<RepositoryIdentityV1, "owner" | "name">,
): Promise<PrivateGateDecisionV1> {
  try {
    const decision = mode === "settle"
      ? await (gate.settleCandidate?.(subject) ??
        gate.evaluate(subject, "verify"))
      : await gate.evaluate(subject, mode);
    if (decision.kind === "changed_ci") {
      return decision.paths.length > 0
        ? decision
        : { kind: "waiting", reason: "CI change proof has no paths" };
    }
    if (
      (decision.kind === "waiting" || decision.kind === "parked") &&
      typeof decision.reason === "string"
    ) {
      return decision;
    }
    if (decision.kind !== "passed" && decision.kind !== "failed") {
      return { kind: "waiting", reason: "invalid gate result" };
    }
    const { binding } = decision.receipt.request;
    if (
      decision.receipt.outcome === decision.kind &&
      binding.target.fullName.toLowerCase() ===
        `${target.owner}/${target.name}`.toLowerCase() &&
      binding.workId === subject.workId &&
      binding.pullNumber === subject.pullNumber &&
      binding.issueNumber === subject.issueNumber &&
      binding.taskDigest === subject.taskDigest &&
      binding.base === subject.base && binding.head === subject.head &&
      binding.baseRef === subject.baseRef &&
      binding.headRef === subject.headRef &&
      isGitSha(binding.tree)
    ) return decision;
    return { kind: "waiting", reason: "receipt identity mismatch" };
  } catch {
    return { kind: "waiting", reason: "gate evidence unavailable" };
  }
}
