import {
  type BackupCiGitV1,
  createBackupCiGit,
} from "../../ops/backup-ci-materialize.ts";
import { BACKUP_CI_WORKFLOW_PATH_RE } from "../../ops/backup-ci-workflow-map.ts";
import {
  type GitSha,
  isGitSha,
  isSha256Hex,
  isWorkItemId,
} from "../contracts/brands.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import { isProvenPrivateRepositoryV1 } from "../contracts/hosted-controller-deployment.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  type PrivateGateEnrollmentV1,
  type PrivateGateExecutionBindingV1,
  type PrivateGateGitResultV1,
  type PrivateGateGitV1,
  privateGateKey,
  type PrivateGatePlanV1,
  privateGateRef,
  type PrivateGateRepositoryV1,
  privateGateRequestForGeneration,
  type PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { MaxItems, MaxText } from "../contracts/validation.ts";
import { normalizePathPrefix } from "../repair/loop-records.ts";
import {
  ciExecutablePath,
  unsafeChangedPath,
} from "../repair/workflow-trust.ts";
import { PrivateGateGitObjects } from "./private-gate-git-objects.ts";
import {
  privateGateDefaultTriggersV1,
  privateGateWorkflowSafetyV1,
} from "./private-gate-git-workflows.ts";

const PREVIEW_REF = "refs/private-gate/source/merge";
const BASE_REF = "refs/private-gate/source/base";
const HEAD_REF = "refs/private-gate/source/head";
const DEFAULT_REF = "refs/private-gate/gate/default";
const STAGE_NAMESPACE = privateGateRef("");

type Side = "target" | "gate";

export interface PrivateGateGitOptionsV1 {
  /** Protected API read on the credential dedicated to this repository. */
  readRepository(
    repository: PrivateGateRepositoryV1,
    side: Side,
    token: string,
  ): Promise<unknown>;
  targetToken(repository: PrivateGateRepositoryV1): Promise<string | null>;
  gateToken(repository: PrivateGateRepositoryV1): Promise<string | null>;
  /** Protected scratch, normally created on the ephemeral controller runner. */
  tempRoot?: string;
  path?: string;
  git?: BackupCiGitV1;
  remainingMs?: () => number;
}

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validRepository(repository: PrivateGateRepositoryV1): boolean {
  const parts = repository.fullName.split("/");
  return parts.length === 2 && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(parts[0]) &&
    /^[A-Za-z0-9._-]+$/.test(parts[1]) && parts[1] !== "." &&
    parts[1] !== ".." &&
    positive(repository.id);
}

function validToken(token: string | null): token is string {
  return token !== null && /^[A-Za-z0-9_.-]+$/.test(token);
}

function githubRemote(repository: PrivateGateRepositoryV1): string {
  return `https://github.com/${repository.fullName}.git`;
}

async function authenticatedDefaultBranch(
  options: PrivateGateGitOptionsV1,
  repository: PrivateGateRepositoryV1,
  side: Side,
  token: string,
): Promise<string | null> {
  const metadata = await options.readRepository(repository, side, token);
  if (typeof metadata !== "object" || metadata === null) return null;
  const row = metadata as Record<string, unknown>;
  return row.id === repository.id && typeof row.full_name === "string" &&
      row.full_name.toLowerCase() === repository.fullName.toLowerCase() &&
      isProvenPrivateRepositoryV1(row) &&
      typeof row.default_branch === "string" && row.default_branch !== ""
    ? row.default_branch
    : null;
}

function changedCiPrefixes(
  paths: readonly string[],
  configured: readonly string[],
): string[] {
  const matched = new Set<string>();
  for (const path of paths) {
    if (unsafeChangedPath(path)) return ["."];
    const normalized = normalizePathPrefix(path).toLowerCase();
    const prefix = ciExecutablePath(path)
      ? ".github"
      : configured.find((part) =>
        normalized === part || normalized.startsWith(`${part}/`)
      );
    if (prefix === undefined) continue;
    const bounded = prefix.length <= MaxText.path
      ? prefix
      : prefix.slice(0, Math.max(0, prefix.lastIndexOf("/", MaxText.path)));
    if (!bounded || bounded.length > MaxText.path) return ["."];
    matched.add(bounded);
  }
  if (matched.size <= MaxItems.protectedPaths) return [...matched].sort();
  const roots = new Set([...matched].map((prefix) => prefix.split("/")[0]));
  return roots.size <= MaxItems.protectedPaths ? [...roots].sort() : ["."];
}

async function qualifiedDefaultCommit(
  git: PrivateGateGitObjects,
  enrollment: PrivateGateEnrollmentV1,
  token: string,
  defaultBranch: string,
): Promise<GitSha | null> {
  if (
    defaultBranch.startsWith(STAGE_NAMESPACE) ||
    !await git.validBranch(defaultBranch) ||
    !await git.readRefs(githubRemote(enrollment.gate), token, [
      `refs/heads/${defaultBranch}:${DEFAULT_REF}`,
    ])
  ) return null;
  const commit = await git.ref(DEFAULT_REF);
  if (commit === null) return null;
  const workflows = await git.workflows(commit);
  return workflows !== null &&
      privateGateDefaultTriggersV1(
        workflows,
        enrollment.workflowPath,
        STAGE_NAMESPACE,
        defaultBranch,
      )
    ? commit
    : null;
}

interface Prepared extends PrivateGatePlanV1 {
  source: PrivateGateGitObjects;
  gate: PrivateGateGitObjects;
  outbound: PrivateGateGitObjects;
  gateToken: string;
}

/**
 * Protected mechanics. The controller must assert enrollment eligibility and
 * persist the request before stage. A private lab can prove these mechanics
 * without certifying coverage for production.
 */
export function createPrivateGateGitV1(
  options: PrivateGateGitOptionsV1,
): PrivateGateGitV1 {
  const withPrepared = async <T>(
    enrollment: PrivateGateEnrollmentV1,
    subject: PrivateGateSubjectV1,
    workflowId: number,
    kind: "candidate" | "base",
    use: (plan: Prepared) => Promise<PortResultV1<T>>,
  ): Promise<PrivateGateGitResultV1<T>> => {
    let root: string | undefined;
    try {
      if (
        !validRepository(enrollment.target) ||
        !validRepository(enrollment.gate) ||
        enrollment.target.id === enrollment.gate.id ||
        enrollment.target.fullName.toLowerCase() ===
          enrollment.gate.fullName.toLowerCase() ||
        !BACKUP_CI_WORKFLOW_PATH_RE.test(enrollment.workflowPath) ||
        !isGitSha(enrollment.workflowBlob) ||
        enrollment.event !== "workflow_dispatch" ||
        !isWorkItemId(subject.workId) || !isSha256Hex(subject.taskDigest) ||
        !isGitSha(subject.base) || !isGitSha(subject.head) ||
        subject.base === subject.head ||
        !positive(workflowId) || !positive(subject.pullNumber) ||
        !positive(subject.issueNumber) ||
        subject.baseRef === subject.headRef ||
        (enrollment.ciPaths ?? []).some((path) => unsafeChangedPath(path))
      ) return portError("invalid", "gate_binding_invalid");
      const prefixes = (enrollment.ciPaths ?? []).map((path) =>
        normalizePathPrefix(path).toLowerCase()
      ).sort();
      const [targetToken, gateToken] = await Promise.all([
        options.targetToken(enrollment.target),
        options.gateToken(enrollment.gate),
      ]);
      if (
        !validToken(targetToken) || !validToken(gateToken) ||
        targetToken === gateToken
      ) {
        return portError("auth_failed", "gate_credential_unproven");
      }
      const [targetBranch, defaultBranch] = await Promise.all([
        authenticatedDefaultBranch(
          options,
          enrollment.target,
          "target",
          targetToken,
        ),
        authenticatedDefaultBranch(options, enrollment.gate, "gate", gateToken),
      ]);
      if (targetBranch === null || defaultBranch === null) {
        return portError("auth_failed", "gate_repository_unproven");
      }

      root = await Deno.makeTempDir({
        dir: options.tempRoot,
        prefix: "sentinel-private-gate-",
      });
      const git = options.git ?? createBackupCiGit(root, options.path);
      const { remainingMs } = options;
      const source = new PrivateGateGitObjects(
        `${root}/source`,
        git,
        remainingMs,
      );
      const gate = new PrivateGateGitObjects(`${root}/gate`, git, remainingMs);
      const outbound = new PrivateGateGitObjects(
        `${root}/outbound`,
        git,
        remainingMs,
      );
      if (!await source.initialize() || !await gate.initialize()) {
        return portError("unavailable", "gate_git_unavailable");
      }
      const defaultCommit = await qualifiedDefaultCommit(
        gate,
        enrollment,
        gateToken,
        defaultBranch,
      );
      if (defaultCommit === null) {
        return portError("unavailable", "gate_default_workflows_unproven");
      }
      if (
        !await source.validBranch(subject.baseRef) ||
        !await source.validBranch(subject.headRef)
      ) {
        return portError("invalid", "gate_binding_invalid");
      }
      const refs = [`refs/heads/${subject.baseRef}:${BASE_REF}`];
      if (kind === "candidate") {
        refs.push(
          `refs/pull/${subject.pullNumber}/merge:${PREVIEW_REF}`,
          `refs/heads/${subject.headRef}:${HEAD_REF}`,
        );
      }
      if (
        !await source.readRefs(
          githubRemote(enrollment.target),
          targetToken,
          refs,
        )
      ) {
        return portError(
          "unavailable",
          kind === "base"
            ? "gate_base_unavailable"
            : "gate_merge_preview_unavailable",
        );
      }
      const base = await source.ref(BASE_REF);
      const tested = kind === "base" ? base : await source.ref(PREVIEW_REF);
      const snapshot = tested === null ? null : await source.commit(tested);
      if (base !== subject.base || tested === null || snapshot === null) {
        return portError("conflict", "gate_merge_preview_stale");
      }
      if (kind === "candidate") {
        const head = await source.ref(HEAD_REF);
        if (
          head !== subject.head || snapshot.parents.length !== 2 ||
          snapshot.parents[0] !== base || snapshot.parents[1] !== head
        ) return portError("conflict", "gate_merge_preview_stale");
      }
      if (
        await source.workflowBlob(base, enrollment.workflowPath) !==
          enrollment.workflowBlob
      ) {
        return portError("invalid", "gate_workflow_blob_changed");
      }
      const paths = kind === "base"
        ? []
        : await source.changedPaths(base, tested);
      if (paths === null) {
        return portError("unavailable", "gate_ci_paths_unproven");
      }
      const changedPaths = changedCiPrefixes(paths, prefixes);
      if (changedPaths.length > 0) {
        return {
          ok: false,
          error: { kind: "invalid", detail: "gate_changed_ci", changedPaths },
        };
      }
      const workflows = await source.workflows(tested);
      if (workflows === null) {
        return portError("invalid", "gate_workflow_unreadable");
      }
      // The whole tree diff also binds the workflow's file mode to the base.
      if (
        workflows.find((workflow) => workflow.path === enrollment.workflowPath)
          ?.blob !==
          enrollment.workflowBlob
      ) return portError("invalid", "gate_workflow_blob_changed");
      const safety = privateGateWorkflowSafetyV1(
        workflows,
        enrollment.workflowPath,
        STAGE_NAMESPACE,
        enrollment.expectedJobs,
      );
      if (!safety.ok) return portError("invalid", safety.reason);
      const workflow = {
        target: enrollment.target,
        gate: enrollment.gate,
        workflowId,
        workflowPath: enrollment.workflowPath,
        workflowBlob: enrollment.workflowBlob,
        event: enrollment.event,
        expectedJobs: safety.expectedJobs,
        tree: snapshot.tree,
      };
      const binding: PrivateGateExecutionBindingV1 = kind === "base"
        ? { kind, base, baseRef: subject.baseRef, ...workflow }
        : {
          workId: subject.workId,
          issueNumber: subject.issueNumber,
          pullNumber: subject.pullNumber,
          taskDigest: subject.taskDigest,
          base,
          head: subject.head,
          baseRef: subject.baseRef,
          headRef: subject.headRef,
          ...workflow,
        };
      const key = await privateGateKey(binding);
      const commit = await source.parentless(snapshot.tree);
      if (commit === null) {
        return portError("unavailable", "gate_git_unavailable");
      }
      return await use({
        request: { version: 1, binding, key, ref: privateGateRef(key), commit },
        source,
        gate,
        outbound,
        gateToken,
        defaultTip: { branch: defaultBranch, commit: defaultCommit },
        ...(kind === "base" ? { subject } : {}),
      });
    } catch {
      return portError("unavailable", "gate_git_unavailable");
    } finally {
      if (root !== undefined) await Deno.remove(root, { recursive: true });
    }
  };

  return {
    prepare(enrollment, subject, workflowId, kind = "candidate") {
      return withPrepared(
        enrollment,
        subject,
        workflowId,
        kind,
        ({ request, defaultTip, subject }) =>
          Promise.resolve(
            portOk({
              request,
              defaultTip,
              ...(subject === undefined ? {} : { subject }),
            }),
          ),
      );
    },
    stage(enrollment, { request, defaultTip, subject }, beforeWrite) {
      const binding = request.binding;
      const admitted = binding.kind === "base" ? subject : binding;
      if (admitted === undefined) {
        return Promise.resolve(
          portError("invalid", "gate_base_admission_unavailable"),
        );
      }
      return withPrepared(
        enrollment,
        admitted,
        binding.workflowId,
        binding.kind ?? "candidate",
        async (plan) => {
          if (
            canonicalStringify(
              await privateGateRequestForGeneration(
                plan.request,
                request.generation ?? 0,
              ),
            ) !== canonicalStringify(request)
          ) {
            return portError("conflict", "gate_request_changed");
          }
          if (
            plan.defaultTip.branch !== defaultTip.branch ||
            plan.defaultTip.commit !== defaultTip.commit
          ) return portError("conflict", "gate_default_tip_changed");
          const { commit, binding: { tree } } = plan.request;
          const ref = `refs/heads/${request.ref}`;
          const remote = githubRemote(enrollment.gate);
          const defaultStillCurrent = async () =>
            await authenticatedDefaultBranch(
                options,
                enrollment.gate,
                "gate",
                plan.gateToken,
              ) === defaultTip.branch &&
            await plan.gate.advertisedRef(
                remote,
                plan.gateToken,
                `refs/heads/${defaultTip.branch}`,
              ) === defaultTip.commit;
          const current = await plan.gate.advertisedRef(
            remote,
            plan.gateToken,
            ref,
          );
          if (current === undefined) {
            return portError(
              "unavailable",
              "gate_ref_unreadable",
            );
          }
          if (current !== null && current !== commit) {
            return portError(
              "conflict",
              "gate_ref_conflict",
            );
          }
          if (current === null) {
            if (!await plan.source.exportTo(plan.outbound, commit, tree)) {
              return portError("unavailable", "gate_export_unavailable");
            }
            const currentSubject = await beforeWrite();
            if (!currentSubject.ok) return currentSubject;
            if (!await defaultStillCurrent()) {
              return portError("conflict", "gate_default_tip_changed");
            }
            try {
              await plan.outbound.createRef(remote, plan.gateToken, ref);
            } catch {
              // The push may have succeeded before the transport disconnected.
            }
          }
          if (!await defaultStillCurrent()) {
            return portError("conflict", "gate_default_tip_changed");
          }
          if (
            !await plan.gate.readStaged(
              remote,
              plan.gateToken,
              ref,
              commit,
              tree,
            )
          ) {
            return portError("unavailable", "gate_stage_unproven");
          }
          return portOk(undefined);
        },
      );
    },
  };
}
