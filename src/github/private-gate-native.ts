import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  type PrivateGateBindingV1,
  type PrivateGateDefaultTipV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  privateGateRef,
  type PrivateGateRequestV1,
  type PrivateGateRunV1,
} from "../contracts/private-gate.ts";
import {
  gateFailure,
  gateObject,
  gatePath,
  gatePositiveId,
  gateRepositoryName,
  type PrivateGateRepoRead,
  sameGateRepository,
} from "./private-gate-read.ts";

export function gateWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/[a-z0-9_.-]+\.ya?ml$/i.test(path);
}

export async function requirePrivateGateRequest(
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
): Promise<void> {
  const { binding } = request;
  if (
    request.version !== 1 || !gatePositiveId(binding.workflowId) ||
    (binding.kind !== "base" &&
      (!gatePositiveId(binding.pullNumber) ||
        !gatePositiveId(binding.issueNumber) ||
        !isGitSha(binding.head))) ||
    binding.target.id === binding.gate.id ||
    binding.event !== "workflow_dispatch" ||
    !gateWorkflowPath(binding.workflowPath) ||
    ![
      request.commit,
      binding.base,
      binding.tree,
      binding.workflowBlob,
    ]
      .every(isGitSha) ||
    binding.expectedJobs.length === 0 ||
    !binding.expectedJobs.every((name) =>
      typeof name === "string" && name.trim() !== ""
    ) ||
    new Set(binding.expectedJobs).size !== binding.expectedJobs.length ||
    (request.generation !== undefined && !gatePositiveId(request.generation)) ||
    request.key !== await privateGateKey(binding, request.generation) ||
    request.ref !== privateGateRef(request.key)
  ) gateFailure("run_mismatch");
}

export async function readGateWorkflow(
  gate: PrivateGateRepoRead,
  path: string,
  id?: number,
): Promise<number> {
  if (!gateWorkflowPath(path)) gateFailure("workflow_mismatch");
  const key = id ?? encodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
  const row = gateObject(await gate.json(`/actions/workflows/${key}`));
  if (
    !gatePositiveId(row.id) || (id !== undefined && row.id !== id) ||
    row.path !== path || row.state !== "active"
  ) gateFailure("workflow_mismatch");
  return row.id;
}

async function readCommit(
  scope: PrivateGateRepoRead,
  commit: GitSha,
): Promise<{ tree: GitSha; parents: unknown[] }> {
  const row = gateObject(await scope.json(`/git/commits/${commit}`));
  const tree = gateObject(row.tree).sha;
  if (row.sha !== commit || !isGitSha(tree) || !Array.isArray(row.parents)) {
    gateFailure("commit_mismatch");
  }
  return { tree, parents: row.parents };
}

async function requireWorkflowBlob(
  scope: PrivateGateRepoRead,
  root: GitSha,
  binding: PrivateGateExecutionBindingV1,
): Promise<void> {
  let current = root;
  const parts = binding.workflowPath.split("/");
  for (const [index, part] of parts.entries()) {
    const row = gateObject(await scope.json(`/git/trees/${current}`));
    if (
      row.sha !== current || row.truncated !== false || !Array.isArray(row.tree)
    ) {
      gateFailure("workflow_mismatch");
    }
    const rows = row.tree.map(gateObject).filter((entry) =>
      entry.path === part
    );
    const entry = rows[0];
    if (rows.length !== 1 || !isGitSha(entry.sha)) {
      gateFailure("workflow_mismatch");
    }
    const blob = index === parts.length - 1;
    if (blob) {
      if (
        entry.type !== "blob" ||
        (entry.mode !== "100644" && entry.mode !== "100755") ||
        entry.sha !== binding.workflowBlob
      ) gateFailure("workflow_mismatch");
    } else if (entry.type !== "tree" || entry.mode !== "040000") {
      gateFailure("workflow_mismatch");
    }
    current = entry.sha;
  }
}

export async function requireGateGitBinding(
  target: PrivateGateRepoRead,
  gate: PrivateGateRepoRead,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
): Promise<void> {
  const { binding } = request;
  const [base, staged] = await Promise.all([
    readCommit(target, binding.base),
    readCommit(gate, request.commit),
  ]);
  if (
    staged.parents.length !== 0 || staged.tree !== binding.tree ||
    (binding.kind === "base" && base.tree !== binding.tree)
  ) {
    gateFailure("commit_mismatch");
  }
  await Promise.all([
    requireWorkflowBlob(target, base.tree, binding),
    requireWorkflowBlob(gate, staged.tree, binding),
  ]);
}

export async function requireGateDefaultTip(
  gate: PrivateGateRepoRead,
  expected: PrivateGateDefaultTipV1,
): Promise<void> {
  const repository = gateObject(await gate.json(""));
  if (
    !isGitSha(expected.commit) ||
    !sameGateRepository(repository, gate.repository, "complete") ||
    repository.default_branch !== expected.branch
  ) gateFailure("default_tip_changed");
  const row = gateObject(
    await gate.json(`/git/ref/heads/${gatePath(expected.branch)}`),
  );
  const commit = gateObject(row.object);
  if (
    row.ref !== `refs/heads/${expected.branch}` || commit.type !== "commit" ||
    commit.sha !== expected.commit
  ) gateFailure("default_tip_changed");
}

export async function readGateStagedRef(
  gate: PrivateGateRepoRead,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
): Promise<"absent" | "exact"> {
  const response = await gate.request(
    "GET",
    `/git/ref/heads/${gatePath(request.ref)}`,
  );
  if (response.status === 404) return "absent";
  if (response.status !== 200) gateFailure("github_unavailable");
  const row = gateObject(gate.responseJson(response));
  const object = gateObject(row.object);
  if (
    row.ref !== `refs/heads/${request.ref}` || object.type !== "commit" ||
    object.sha !== request.commit
  ) gateFailure("ref_mismatch");
  return "exact";
}

export async function requireGateStagedRef(
  gate: PrivateGateRepoRead,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
): Promise<void> {
  if (await readGateStagedRef(gate, request) !== "exact") {
    gateFailure("ref_mismatch");
  }
}

export async function requireGateOpenPull(
  target: PrivateGateRepoRead,
  binding: PrivateGateBindingV1,
): Promise<void> {
  const pull = gateObject(await target.json(`/pulls/${binding.pullNumber}`));
  const base = gateObject(pull.base);
  const head = gateObject(pull.head);
  if (
    pull.state !== "open" || pull.draft !== false ||
    pull.number !== binding.pullNumber ||
    base.sha !== binding.base || base.ref !== binding.baseRef ||
    head.sha !== binding.head || head.ref !== binding.headRef ||
    !sameGateRepository(base.repo, binding.target) ||
    !sameGateRepository(head.repo, binding.target)
  ) gateFailure("pull_changed");
}

export function gateInstant(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)
  ) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

export interface NativePrivateGateRun {
  identity: PrivateGateRunV1;
  createdAt: number;
  commit: GitSha;
  status: unknown;
  conclusion: unknown;
  bound: boolean;
}

export function parseNativeGateRun(
  input: unknown,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  source: "exact" | "listing" | "direct" = "exact",
): NativePrivateGateRun {
  const { binding } = request;
  const row = gateObject(input);
  const createdAt = gateInstant(row.created_at);
  const headRepository = gateObject(row.head_repository);
  const sameHead = sameGateRepository(headRepository, binding.gate);
  const foreignHead = source === "direct" &&
    gatePositiveId(headRepository.id) &&
    headRepository.id !== binding.gate.id &&
    gateRepositoryName(headRepository.full_name) &&
    headRepository.full_name.toLowerCase() !==
      binding.gate.fullName.toLowerCase() &&
    typeof headRepository.private === "boolean" &&
    (headRepository.visibility === undefined ||
      (headRepository.private
        ? headRepository.visibility === "private" ||
          headRepository.visibility === "internal"
        : headRepository.visibility === "public"));
  if (
    !gatePositiveId(row.id) || !gatePositiveId(row.run_number) ||
    !gatePositiveId(row.run_attempt) || createdAt === null ||
    !gatePositiveId(row.workflow_id) ||
    typeof row.path !== "string" || row.path.length === 0 ||
    typeof row.event !== "string" || row.event.length === 0 ||
    typeof row.head_branch !== "string" || row.head_branch.length === 0 ||
    !isGitSha(row.head_sha) ||
    gateObject(row.head_commit).id !== row.head_sha ||
    !sameGateRepository(row.repository, binding.gate) ||
    (!sameHead && !foreignHead)
  ) gateFailure("run_mismatch");
  const sameRef = row.workflow_id === binding.workflowId &&
    row.path === binding.workflowPath && row.event === binding.event &&
    row.head_branch === request.ref;
  const bound = sameRef && sameHead && row.head_sha === request.commit;
  if ((source === "exact" && !bound) || (source === "listing" && !sameRef)) {
    gateFailure("run_mismatch");
  }
  return {
    identity: {
      id: row.id,
      runNumber: row.run_number,
      attempt: row.run_attempt,
    },
    createdAt,
    commit: row.head_sha,
    status: row.status,
    conclusion: row.conclusion,
    bound,
  };
}

export function sameGateRun(a: PrivateGateRunV1, b: PrivateGateRunV1): boolean {
  return a.id === b.id && a.runNumber === b.runNumber &&
    a.attempt === b.attempt;
}
