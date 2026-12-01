import {
  type GitSha,
  isGitSha,
  isSha256Hex,
  isWorkItemId,
} from "../contracts/brands.ts";
import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  isPrivateGateAdoptableTerminalReason,
  PRIVATE_GATE_UNPROVEN_REASONS,
  type PrivateGateBaseBindingV1,
  type PrivateGateCommentAddressV1,
  type PrivateGateCommentStateV1,
  type PrivateGateExecutionBindingV1,
  privateGateKey,
  privateGateRef,
  type PrivateGateRequestV1,
  type PrivateGateRevisionV1,
  privateGateRunUrl,
  type PrivateGateRunV1,
  type PrivateGateStateV1,
  type PrivateGateStoreV1,
} from "../contracts/private-gate.ts";
import { matchesPrivateGateLanding } from "./private-gate-landing.ts";
import { allowsPrivateGateSendTransition } from "./private-gate-send-transition.ts";
import {
  DenoGitRunner,
  type GitRunnerV1,
  type GitStateStoreOptions,
  type OpContext,
  randomHex,
  STATE_COMMIT_ENV,
  StateGitTransport,
} from "./state-git.ts";
import { parseStateTreeListing } from "./state-repair-tier-layout.ts";
import {
  candidateAddress,
  candidateInFlight,
  candidatePath,
  findPriorPrivateGateCandidate,
} from "./private-gate-candidate-index.ts";

/** Only the protected private controller composes this store. */
export const PRIVATE_GATE_STATE_REF = "refs/heads/sentinel-state/private-gate";

type GateState = PrivateGateStateV1<PrivateGateExecutionBindingV1>;
type StoredRow = PrivateGateRevisionV1<GateState>;

export interface PrivateGateStoreOptions
  extends Omit<GitStateStoreOptions, "role"> {
  /** Remaining time of the trusted gate operation, read before each Git call. */
  remainingMs?: () => number;
}

export function privateGateDeadlineRunner(
  options: Pick<GitStateStoreOptions, "scratchDir" | "runner">,
  remainingMs: () => number,
): GitRunnerV1 {
  let runner = options.runner;
  return {
    runGit(args, opts) {
      const remaining = remainingMs();
      if (!(remaining > 0)) {
        return Promise.resolve({
          ok: false,
          code: -1,
          stdout: "",
          stderr: "",
        });
      }
      runner ??= new DenoGitRunner(`${options.scratchDir}/state-git-home`);
      return runner.runGit(args, {
        ...opts,
        timeoutMs: Math.min(opts.timeoutMs ?? remaining, remaining),
      });
    },
  };
}

/** Only the requested file is decoded. A damaged peer cannot poison this row. */
export class GitPrivateGateStore extends StateGitTransport
  implements PrivateGateStoreV1 {
  constructor({ remainingMs, ...options }: PrivateGateStoreOptions) {
    super({
      ...options,
      role: "repair",
      runner: remainingMs === undefined
        ? options.runner
        : privateGateDeadlineRunner(options, remainingMs),
    });
  }

  read(requestId: string): Promise<PortResultV1<StoredRow>> {
    if (!isSha256Hex(requestId)) {
      return Promise.resolve(portError("invalid", "invalid gate request id"));
    }
    return this.withOpDir(async (op) => {
      const opened = await this.open(op);
      return opened.ok ? this.readRow(op, opened.value, requestId) : opened;
    });
  }

  readCandidate(
    targetId: number,
    baseRef: string,
  ): Promise<PortResultV1<StoredRow>> {
    if (!isGateNumber(targetId) || !nonempty(baseRef)) {
      return Promise.resolve(
        portError("invalid", "invalid private gate candidate address"),
      );
    }
    return this.withOpDir(async (op) => {
      const opened = await this.open(op);
      if (!opened.ok) return opened;
      const index = await this.readCandidateIndex(
        op,
        opened.value,
        targetId,
        baseRef,
      );
      return index.ok
        ? await this.activeCandidate(
          op,
          opened.value,
          index.value,
          targetId,
          baseRef,
        )
        : index;
    });
  }

  private async readCandidateIndex(
    op: OpContext,
    head: GitSha | null,
    targetId: number,
    baseRef: string,
  ): Promise<PortResultV1<StoredRow>> {
    const indexed = await this.readEntry<GateState>(
      op,
      head,
      await candidatePath(targetId, baseRef),
      (value) => {
        const key = record(record(value)?.request)?.key;
        return typeof key === "string" && isStoredState(value, key);
      },
    );
    if (!indexed.ok || indexed.value.value === null) return indexed;
    const primary = await this.readRow(
      op,
      head,
      indexed.value.value.request.key,
    );
    if (!primary.ok) return primary;
    return primary.value.revision === indexed.value.revision &&
        primary.value.value !== null &&
        candidateAddress(primary.value.value, targetId, baseRef)
      ? indexed
      : portError(
        "invalid",
        "private gate candidate index does not match its request",
      );
  }

  private async activeCandidate(
    op: OpContext,
    head: GitSha | null,
    index: StoredRow,
    targetId: number,
    baseRef: string,
  ): Promise<PortResultV1<StoredRow>> {
    if (index.value !== null && candidateInFlight(index.value)) {
      return portOk(index);
    }
    const empty = { revision: null, value: null };
    if (head === null) return portOk(empty);
    // A journal written before the candidate index can still own this lane.
    const path = `v1/repairs/${targetId}`;
    const listed = await this.git(op, ["ls-tree", "-r", head, "--", path]);
    if (!listed.ok) return this.gitFailure("unavailable", "ls-tree", listed);
    const entries = parseStateTreeListing(listed.stdout);
    if (!entries.ok) return entries;
    return await findPriorPrivateGateCandidate(
      entries.value,
      path,
      targetId,
      baseRef,
      (key) => this.readRow(op, head, key),
    );
  }

  async write(
    expectedRevision: GitSha | null,
    row: GateState,
    claimCandidate = false,
  ): ReturnType<PrivateGateStoreV1["write"]> {
    const requestId = row?.request?.key;
    if (
      !isSha256Hex(requestId) ||
      (expectedRevision !== null && !isGitSha(expectedRevision))
    ) {
      return portError("invalid", "invalid gate state update");
    }
    let body: string;
    try {
      if (!await isStoredState(row, requestId)) {
        return portError("invalid", "invalid gate state update");
      }
      body = `${canonicalStringify(row)}\n`;
    } catch {
      return portError("invalid", "invalid gate state payload");
    }
    const binding = row.request.binding;
    const workId = binding.kind === "base"
      ? row.attributionWorkId
      : binding.workId;
    if (workId === undefined) {
      return portError("invalid", "invalid gate repair address");
    }
    const repair = await repairPath(
      binding.target.id,
      workId,
      binding.kind === "base",
    );
    const treeEntry = `${
      treePath(binding.target.id, binding.workflowBlob, binding.tree)
    }/${requestId}.json`;
    return this.withOpDir(async (op) => {
      const head = await this.open(op);
      if (!head.ok) return head;
      const prior = await this.readRow(op, head.value, requestId);
      if (!prior.ok) return prior;
      if (prior.value.revision !== expectedRevision) {
        return portOk("conflict");
      }
      const previous = prior.value.value;
      if (
        !allowsTransition(previous, row) || (previous?.candidateRetired &&
          !row.candidateRetired && !claimCandidate)
      ) {
        return portError("invalid", "invalid gate state transition");
      }
      if (
        previous?.commentId != null && row.commentId !== previous.commentId &&
        sameGateValue(previous.canonical, row.canonical)
      ) {
        const path = binding.kind === "base" ? null : commentPath(binding);
        if (path === null) return portError("invalid", "invalid gate comment");
        const settled = await this.readEntry<PrivateGateCommentStateV1>(
          op,
          head.value,
          path,
          isCommentState,
        );
        if (!settled.ok) return settled;
        const claim = settled.value.value;
        if (
          !claim?.settled || claim.key !== requestId ||
          claim.commentId !== row.commentId ||
          !sameGateValue(claim.run, row.canonical)
        ) return portError("invalid", "gate comment replacement is unproven");
      }
      const repairEntry = `${repair}/${requestId}.json`;
      const indexed = await this.readEntry<GateState>(
        op,
        head.value,
        repairEntry,
        (value) => isStoredState(value, requestId),
      );
      if (!indexed.ok) return indexed;
      if (indexed.value.revision !== prior.value.revision) {
        return portError(
          "invalid",
          "gate repair journal does not match its request",
        );
      }
      const candidateIndex: string[] = [];
      if (binding.kind !== "base") {
        const { target: { id }, baseRef } = binding;
        const index = await this.readCandidateIndex(
          op,
          head.value,
          id,
          baseRef,
        );
        if (!index.ok) return index;
        if (claimCandidate && candidateInFlight(row)) {
          const owner = await this.activeCandidate(
            op,
            head.value,
            index.value,
            id,
            baseRef,
          );
          if (!owner.ok) return owner;
          if (
            owner.value.value !== null &&
            owner.value.value.request.key !== requestId
          ) {
            return portOk("conflict");
          }
          candidateIndex.push(await candidatePath(id, baseRef));
        } else if (index.value.value?.request.key === requestId) {
          candidateIndex.push(await candidatePath(id, baseRef));
        }
      }
      const candidate = await this.commit(op, head.value, [
        requestPath(requestId),
        repairEntry,
        treeEntry,
        ...candidateIndex,
      ], body);
      if (!candidate.ok) return candidate;
      return await this.publish(op, head.value, candidate.value);
    });
  }

  readComment(
    address: PrivateGateCommentAddressV1,
  ): ReturnType<PrivateGateStoreV1["readComment"]> {
    const path = commentPath(address);
    if (path === null) {
      return Promise.resolve(
        portError("invalid", "invalid gate comment address"),
      );
    }
    return this.withOpDir(async (op) => {
      const head = await this.open(op);
      return head.ok
        ? await this.readEntry<PrivateGateCommentStateV1>(
          op,
          head.value,
          path,
          isCommentState,
        )
        : head;
    });
  }

  writeComment(
    address: PrivateGateCommentAddressV1,
    expectedRevision: GitSha | null,
    next: PrivateGateCommentStateV1,
  ): ReturnType<PrivateGateStoreV1["writeComment"]> {
    const path = commentPath(address);
    if (
      path === null || !isCommentState(next) ||
      (expectedRevision !== null && !isGitSha(expectedRevision))
    ) {
      return Promise.resolve(
        portError("invalid", "invalid gate comment update"),
      );
    }
    return this.withOpDir(async (op) => {
      const head = await this.open(op);
      if (!head.ok) return head;
      const prior = await this.readEntry<PrivateGateCommentStateV1>(
        op,
        head.value,
        path,
        isCommentState,
      );
      if (!prior.ok) return prior;
      if (prior.value.revision !== expectedRevision) return portOk("conflict");
      if (!allowsCommentTransition(prior.value.value, next)) {
        return portError("invalid", "invalid gate comment transition");
      }
      const candidate = await this.commit(
        op,
        head.value,
        [path],
        `${canonicalStringify(next)}\n`,
      );
      return candidate.ok
        ? await this.publish(op, head.value, candidate.value)
        : candidate;
    });
  }

  /** Advisory accounting reads only the exact delivered repair's journal. */
  async listForRepair(
    targetId: number,
    workId: string,
  ): Promise<PortResultV1<readonly PrivateGateStateV1[]>> {
    if (!isGateNumber(targetId) || !isWorkItemId(workId)) {
      return portError("invalid", "invalid gate repair address");
    }
    return this.listRows(
      await repairPath(targetId, workId),
      (row): row is PrivateGateStateV1 =>
        row.request.binding.kind !== "base" &&
        row.request.binding.target.id === targetId &&
        row.request.binding.workId === workId,
    );
  }

  async listAttributionForRepair(
    targetId: number,
    workId: string,
  ): Promise<
    PortResultV1<readonly PrivateGateStateV1<PrivateGateBaseBindingV1>[]>
  > {
    if (!isGateNumber(targetId) || !isWorkItemId(workId)) {
      return portError("invalid", "invalid gate repair address");
    }
    return this.listRows(
      await repairPath(targetId, workId, true),
      (row): row is PrivateGateStateV1<PrivateGateBaseBindingV1> =>
        row.request.binding.kind === "base" &&
        row.request.binding.target.id === targetId &&
        row.attributionWorkId === workId,
    );
  }

  listForTree(
    targetId: number,
    workflowBlob: GitSha,
    tree: GitSha,
  ): Promise<PortResultV1<readonly GateState[]>> {
    if (!isGateNumber(targetId) || !isGitSha(workflowBlob) || !isGitSha(tree)) {
      return Promise.resolve(portError("invalid", "invalid gate tree address"));
    }
    return this.listRows(
      treePath(targetId, workflowBlob, tree),
      (row): row is GateState =>
        row.request.binding.target.id === targetId &&
        row.request.binding.workflowBlob === workflowBlob &&
        row.request.binding.tree === tree,
    );
  }

  private async listRows<Row extends GateState>(
    path: string,
    matches: (row: GateState) => row is Row,
  ): Promise<PortResultV1<readonly Row[]>> {
    return await this.withOpDir(async (op) => {
      const head = await this.open(op);
      if (!head.ok) return head;
      if (head.value === null) return portOk([]);
      const listed = await this.git(op, [
        "ls-tree",
        "-r",
        head.value,
        "--",
        path,
      ]);
      if (!listed.ok) return this.gitFailure("unavailable", "ls-tree", listed);
      const entries = parseStateTreeListing(listed.stdout);
      if (!entries.ok) return entries;
      const rows: Row[] = [];
      for (const entry of entries.value) {
        const match = /^([a-f0-9]{64})\.json$/.exec(
          entry.path.slice(path.length + 1),
        );
        if (
          !entry.path.startsWith(`${path}/`) || match === null ||
          !isGitSha(entry.sha)
        ) {
          return portError("invalid", "gate journal index entry is malformed");
        }
        const primary = await this.readRow(op, head.value, match[1]);
        if (!primary.ok) return primary;
        const value = primary.value.value;
        if (
          primary.value.revision !== entry.sha || value === null ||
          !matches(value)
        ) {
          return portError(
            "invalid",
            "gate repair journal does not match its request",
          );
        }
        rows.push(value);
      }
      return portOk(rows);
    });
  }

  private async open(op: OpContext): Promise<PortResultV1<GitSha | null>> {
    for (
      const args of [
        ["init", "-q"],
        ["remote", "add", "origin", this.remoteUrl],
      ]
    ) {
      const result = await this.git(op, args);
      if (!result.ok) {
        return portError("unavailable", "gate state initialization failed");
      }
    }
    const head = await this.lookup(op);
    if (!head.ok || head.value === null) return head;
    const fetched = await this.git(op, [
      "fetch",
      "-q",
      "--no-tags",
      "--no-auto-gc",
      "--depth=1",
      "origin",
      PRIVATE_GATE_STATE_REF,
    ]);
    if (!fetched.ok) {
      return this.gitFailure(this.classifyGitError(fetched), "fetch", fetched);
    }
    const actual = await this.git(op, ["rev-parse", "FETCH_HEAD"]);
    if (!actual.ok) return this.gitFailure("unavailable", "rev-parse", actual);
    return actual.stdout.trim() === head.value
      ? head
      : portError("conflict", "gate state changed during fetch");
  }

  private async lookup(op: OpContext): Promise<PortResultV1<GitSha | null>> {
    const read = await this.git(op, [
      "ls-remote",
      "origin",
      PRIVATE_GATE_STATE_REF,
    ]);
    if (!read.ok) {
      return this.gitFailure(this.classifyGitError(read), "ls-remote", read);
    }
    const parsed = this.parseLsRemote(read.stdout, PRIVATE_GATE_STATE_REF);
    return parsed.status === "invalid"
      ? portError("invalid", "gate state ref is malformed")
      : portOk(parsed.status === "absent" ? null : parsed.head as GitSha);
  }

  private readRow(
    op: OpContext,
    head: GitSha | null,
    requestId: string,
  ): Promise<PortResultV1<StoredRow>> {
    return this.readEntry(
      op,
      head,
      requestPath(requestId),
      (value) => isStoredState(value, requestId),
    );
  }

  private async readEntry<T>(
    op: OpContext,
    head: GitSha | null,
    path: string,
    valid: (value: unknown) => boolean | Promise<boolean>,
  ): Promise<PortResultV1<PrivateGateRevisionV1<T>>> {
    if (head === null) return portOk({ revision: null, value: null });
    const tree = await this.git(op, ["ls-tree", head, "--", path]);
    if (!tree.ok) return this.gitFailure("unavailable", "ls-tree", tree);
    const entries = parseStateTreeListing(tree.stdout);
    if (!entries.ok) return entries;
    if (entries.value.length === 0) {
      return portOk({ revision: null, value: null });
    }
    const [entry] = entries.value;
    if (
      entries.value.length !== 1 || entry.path !== path || !isGitSha(entry.sha)
    ) {
      return portError(
        "invalid",
        "gate request file has a malformed tree entry",
      );
    }
    const read = await this.git(
      op,
      ["cat-file", "blob", entry.sha],
      undefined,
      {
        rawOutput: true,
      },
    );
    if (!read.ok) return this.gitFailure("unavailable", "cat-file", read);
    try {
      if (read.stdoutBytes === undefined) {
        return portError("invalid", "gate request file has no blob bytes");
      }
      const body = new TextDecoder("utf-8", { fatal: true }).decode(
        read.stdoutBytes,
      );
      const value: unknown = JSON.parse(body);
      if (
        body !== `${canonicalStringify(value)}\n` ||
        !await valid(value)
      ) {
        return portError("invalid", "gate request state failed validation");
      }
      return portOk({
        revision: entry.sha,
        value: value as T,
      });
    } catch {
      return portError("invalid", "gate request file is malformed");
    }
  }

  private async publish(
    op: OpContext,
    head: GitSha | null,
    candidate: GitSha,
  ): ReturnType<PrivateGateStoreV1["write"]> {
    const fresh = await this.lookup(op);
    if (!fresh.ok) return fresh;
    if (fresh.value !== head) return portOk("conflict");

    // The server must compare the exact old ref at the update, even after a
    // late rewind or deletion. An empty expected value is a create-only lease.
    await this.git(op, [
      "push",
      `--force-with-lease=${PRIVATE_GATE_STATE_REF}:${head ?? ""}`,
      "origin",
      `${candidate}:${PRIVATE_GATE_STATE_REF}`,
    ]);
    const after = await this.lookup(op);
    if (!after.ok) return portOk("ambiguous");
    // Only this caller's unique, read-back commit grants the effect.
    if (after.value === candidate) return portOk("applied");
    return portOk(after.value === head ? "ambiguous" : "conflict");
  }

  private async commit(
    op: OpContext,
    head: GitSha | null,
    paths: readonly string[],
    body: string,
  ): Promise<PortResultV1<GitSha>> {
    if (head !== null) {
      const prior = await this.git(op, ["read-tree", head]);
      if (!prior.ok) return this.gitFailure("unavailable", "read-tree", prior);
    }
    const blob = await this.git(
      op,
      ["hash-object", "-w", "--stdin"],
      undefined,
      { stdin: new TextEncoder().encode(body) },
    );
    const revision = blob.stdout.trim();
    if (!blob.ok || !isGitSha(revision)) {
      return portError("unavailable", "gate request blob could not be staged");
    }
    const added = await this.git(op, [
      "update-index",
      "--add",
      ...paths.flatMap((path) => ["--cacheinfo", `100644,${revision},${path}`]),
    ]);
    if (!added.ok) return this.gitFailure("unavailable", "update-index", added);
    const tree = await this.git(op, ["write-tree"]);
    const treeId = tree.stdout.trim();
    if (!tree.ok || !isGitSha(treeId)) {
      return portError("unavailable", "gate state tree could not be written");
    }
    const result = await this.git(op, [
      "commit-tree",
      treeId,
      ...(head === null ? [] : ["-p", head]),
      "-m",
      `sentinel private gate state\n\nnonce: ${randomHex(32)}`,
    ], STATE_COMMIT_ENV);
    const commit = result.stdout.trim();
    return result.ok && isGitSha(commit)
      ? portOk(commit)
      : portError("unavailable", "gate state commit could not be written");
  }
}

function requestPath(requestId: string): string {
  return `v1/requests/${requestId}.json`;
}

function commentPath(address: PrivateGateCommentAddressV1): string | null {
  const { target, pullNumber, head } = address;
  return isGateNumber(target.id) && isGateNumber(pullNumber) && isGitSha(head)
    ? `v1/comments/${target.id}/${pullNumber}/${head}.json`
    : null;
}

function isCommentState(value: unknown): value is PrivateGateCommentStateV1 {
  const row = record(value);
  return row?.version === 1 && isSha256Hex(row.key) && isGateRun(row.run) &&
    nonempty(row.passId) && isGateTime(row.at) &&
    typeof row.settled === "boolean" &&
    (row.outcome === undefined || row.outcome === "passed" ||
      row.outcome === "failed") &&
    (row.previousBodies === undefined ||
      (Array.isArray(row.previousBodies) &&
        row.previousBodies.every(isSha256Hex))) &&
    (isGateNumber(row.commentId) || (row.commentId === null && !row.settled)) &&
    (row.replaces === undefined ||
      (isGateNumber(row.replaces) && row.replaces !== row.commentId));
}

function allowsCommentTransition(
  before: PrivateGateCommentStateV1 | null,
  after: PrivateGateCommentStateV1,
): boolean {
  if (before === null) {
    return !after.settled && after.commentId === null &&
      after.replaces === undefined;
  }
  if (after.settled) {
    return after.commentId !== null &&
      (before.commentId === null || after.commentId <= before.commentId) &&
      (!before.settled || after.commentId !== before.commentId) &&
      sameGateValue(
        { ...after, settled: before.settled, commentId: before.commentId },
        before,
      );
  }
  if (
    after.at < before.at || (!before.settled && after.passId === before.passId)
  ) {
    return false;
  }
  return after.commentId === before.commentId
    ? after.replaces === before.replaces
    : before.commentId !== null && after.commentId === null &&
      after.replaces === before.commentId;
}

async function repairPath(
  targetId: number,
  workId: string,
  attribution = false,
): Promise<string> {
  const directory = attribution ? "attribution" : "repairs";
  return `v1/${directory}/${targetId}/${await canonicalStringifySha256(
    workId,
  )}`;
}

function treePath(
  targetId: number,
  workflowBlob: GitSha,
  tree: GitSha,
): string {
  return `v1/trees/${targetId}/${workflowBlob}/${tree}`;
}

export function sameGateValue(left: unknown, right: unknown): boolean {
  try {
    return canonicalStringify(left) === canonicalStringify(right);
  } catch {
    return false;
  }
}

export function isGateNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isGateTime(value: unknown): value is number {
  return value === 0 || isGateNumber(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function gateRepository(value: unknown): boolean {
  const repo = record(value);
  return repo !== null && isGateNumber(repo.id) &&
    typeof repo.fullName === "string" &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.fullName);
}

export function isGateRun(value: unknown): value is PrivateGateRunV1 {
  const run = record(value);
  return run !== null && isGateNumber(run.id) && isGateNumber(run.runNumber) &&
    isGateNumber(run.attempt);
}

export async function isGateRequest(
  value: unknown,
  key?: string,
): Promise<boolean> {
  const request = record(value);
  const binding = record(request?.binding);
  return request !== null && request.version === 1 && binding !== null &&
    isSha256Hex(request.key) && (key === undefined || request.key === key) &&
    request.ref === privateGateRef(request.key) && isGitSha(request.commit) &&
    (request.generation === undefined || isGateNumber(request.generation)) &&
    gateRepository(binding.target) && gateRepository(binding.gate) &&
    (binding.kind === "base"
      ? binding.workId === undefined && binding.pullNumber === undefined &&
        binding.issueNumber === undefined && binding.taskDigest === undefined &&
        binding.head === undefined && binding.headRef === undefined
      : (binding.kind === undefined || binding.kind === "candidate") &&
        isWorkItemId(binding.workId) && isGateNumber(binding.pullNumber) &&
        isGateNumber(binding.issueNumber) && isSha256Hex(binding.taskDigest) &&
        isGitSha(binding.head) && nonempty(binding.headRef)) &&
    isGitSha(binding.base) && isGitSha(binding.tree) &&
    nonempty(binding.baseRef) &&
    isGateNumber(binding.workflowId) && nonempty(binding.workflowPath) &&
    isGitSha(binding.workflowBlob) && binding.event === "workflow_dispatch" &&
    Array.isArray(binding.expectedJobs) && binding.expectedJobs.length > 0 &&
    binding.expectedJobs.every(nonempty) &&
    new Set(binding.expectedJobs).size === binding.expectedJobs.length &&
    await privateGateKey(
        binding as unknown as PrivateGateExecutionBindingV1,
        request.generation,
      ) ===
      request.key;
}

export function isGateReceipt(
  value: unknown,
  request: PrivateGateRequestV1<PrivateGateExecutionBindingV1>,
  run: PrivateGateRunV1,
): boolean {
  const receipt = record(value);
  if (
    receipt?.version !== 1 ||
    !sameGateValue(receipt.request, request) ||
    !sameGateValue(receipt.run, run) ||
    (receipt.outcome !== "passed" && receipt.outcome !== "failed") ||
    (receipt.aggregateConclusion !== undefined &&
      receipt.aggregateConclusion !== null &&
      typeof receipt.aggregateConclusion !== "string") ||
    receipt.url !== privateGateRunUrl(request, run) ||
    // Job diagnostic content belongs only in the live correction feedback.
    (receipt.feedback !== undefined && typeof receipt.feedback !== "string") ||
    !Array.isArray(receipt.jobs) ||
    (receipt.outcome === "passed" &&
      receipt.jobs.length !== request.binding.expectedJobs.length)
  ) return false;
  const jobs = new Set(request.binding.expectedJobs);
  const ids = new Set<number>();
  let failures = 0;
  for (const value of receipt.jobs) {
    const job = record(value);
    if (
      job === null || !isGateNumber(job.id) || ids.has(job.id) ||
      typeof job.name !== "string" || !jobs.delete(job.name) ||
      !isGateNumber(job.runnerId) ||
      (job.conclusion !== "success" && job.conclusion !== "failure")
    ) return false;
    ids.add(job.id);
    if (job.conclusion === "failure") failures++;
  }
  return receipt.outcome === "passed" ? failures === 0 : failures > 0;
}

async function isStoredState(
  value: unknown,
  key: string,
): Promise<boolean> {
  const row = record(value);
  if (
    row?.version !== 1 || !await isGateRequest(row.request, key) ||
    !isGateTime(row.requestedAt) || !Array.isArray(row.sends) ||
    (row.abandoned !== undefined &&
      (!nonempty(record(row.abandoned)?.passId) || row.sends.length !== 0 ||
        row.canonical !== null || row.unproven !== undefined)) ||
    (row.candidateRetired !== undefined && row.candidateRetired !== true) ||
    (row.adopted !== undefined &&
      (row.adopted !== true || row.sends.length > 0)) ||
    !Array.isArray(row.duplicates) ||
    (row.canonical !== null && !isGateRun(row.canonical)) ||
    (row.commentId !== null && !isGateNumber(row.commentId))
  ) return false;
  const request = row.request as PrivateGateRequestV1<
    PrivateGateExecutionBindingV1
  >;
  if (
    request.binding.kind === "base"
      ? !isWorkItemId(row.attributionWorkId) || row.commentId !== null ||
        row.landing !== undefined || row.candidateRetired !== undefined
      : row.attributionWorkId !== undefined
  ) return false;
  let previous = row.requestedAt;
  const passIds = new Set<string>();
  if (row.lastUnsent !== undefined) {
    const refused = record(row.lastUnsent);
    if (
      refused === null || !nonempty(refused.passId) ||
      !isGateTime(refused.at) || refused.at < row.requestedAt
    ) return false;
    passIds.add(refused.passId);
  }
  for (const value of row.sends) {
    const send = record(value);
    if (
      send === null || !nonempty(send.passId) || passIds.has(send.passId) ||
      !isGateTime(send.at) || send.at < previous ||
      (send.runId !== null && !isGateNumber(send.runId))
    ) return false;
    previous = send.at;
    passIds.add(send.passId);
  }
  const canonical = row.canonical;
  if (
    row.duplicates.some((id) => !isGateNumber(id) || id === canonical?.id) ||
    new Set(row.duplicates).size !== row.duplicates.length
  ) return false;
  if (canonical === null) {
    const settled = record(row.unproven);
    return row.duplicates.length === 0 && row.receipt === null &&
      row.commentId === null && row.adopted === undefined &&
      row.landing === undefined &&
      (row.unproven === undefined ||
        (settled?.reason === "dispatch_unobservable" &&
          isGateTime(settled.at) && settled.at >= previous &&
          row.sends.length > 0 &&
          row.sends.every((send) => send.runId === null)));
  }
  if (row.unproven !== undefined) {
    const settled = record(row.unproven);
    return row.receipt === null && row.commentId === null &&
      row.landing === undefined && settled !== null && isGateTime(settled.at) &&
      settled.at >= previous && settled.reason !== "dispatch_unobservable" &&
      PRIVATE_GATE_UNPROVEN_REASONS.some((reason) =>
        reason === settled.reason
      ) &&
      (row.adopted === true
        ? isPrivateGateAdoptableTerminalReason(settled.reason)
        : row.sends.length > 0);
  }
  return (row.sends.length > 0 || row.adopted === true) &&
    (row.receipt === null
      ? row.commentId === null && row.adopted === undefined
      : isGateReceipt(
        row.receipt,
        request,
        canonical,
      ) && record(row.receipt)?.feedback === undefined) &&
    (row.landing === undefined ||
      matchesPrivateGateLanding(
        row as unknown as PrivateGateStateV1,
        row.landing,
      ));
}

function allowsTransition(
  before: GateState | null,
  after: GateState,
): boolean {
  if (before?.abandoned !== undefined) return sameGateValue(before, after);
  if (before === null) {
    return after.lastUnsent === undefined && after.sends.length === 0 &&
      (after.adopted === true
        ? after.receipt !== null || after.unproven !== undefined
        : after.canonical === null);
  }
  if (
    !sameGateValue(after.request, before.request) ||
    after.adopted !== before.adopted ||
    after.attributionWorkId !== before.attributionWorkId ||
    (before.unproven !== undefined &&
      after.sends.length !== before.sends.length) ||
    (before.landing !== undefined &&
      !sameGateValue(before.landing, after.landing)) ||
    (before.unproven !== undefined && after.receipt === null &&
      (!sameGateValue(after.unproven, before.unproven) ||
        !sameGateValue(after.canonical, before.canonical))) ||
    after.requestedAt !== before.requestedAt ||
    !allowsPrivateGateSendTransition(before, after)
  ) return false;
  const { canonical: earlier } = before;
  const { canonical: current } = after;
  if (earlier !== null) {
    if (current === null || current.runNumber > earlier.runNumber) return false;
    if (current.id === earlier.id) {
      if (
        current.runNumber !== earlier.runNumber ||
        current.attempt < earlier.attempt
      ) {
        return false;
      }
    } else if (
      current.runNumber === earlier.runNumber ||
      !after.duplicates.includes(earlier.id)
    ) {
      return false;
    }
  }
  if (
    before.duplicates.some((id) =>
      id !== current?.id && !after.duplicates.includes(id)
    )
  ) {
    return false;
  }
  if (sameGateValue(before.canonical, after.canonical)) {
    if (
      before.receipt !== null && !sameGateValue(before.receipt, after.receipt)
    ) {
      return false;
    }
    if (before.commentId !== null && after.commentId === null) return false;
  }
  return true;
}
