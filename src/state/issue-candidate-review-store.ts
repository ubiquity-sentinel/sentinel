import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  canonicalStringify,
  canonicalStringifySha256,
} from "../contracts/canonical.ts";
import {
  issueCandidateKey,
  type IssueCandidatePhaseV1,
  type IssueCandidateReviewRowV1,
  type IssueCandidateReviewStoreV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import {
  parseRepositoryIdentity,
  type RepositoryIdentityV1,
} from "../contracts/shared.ts";
import { parseBlobBatch } from "./state-batch.ts";
import {
  type GitStateStoreOptions,
  type OpContext,
  randomHex,
  STATE_COMMIT_ENV,
  StateGitTransport,
} from "./state-git.ts";
import { parseStateTreeListing } from "./state-repair-tier-layout.ts";
import { sameRepository } from "./state-transition.ts";

/** The old repair reader and writer operate on a different fixed ref. */
export const ISSUE_CANDIDATE_REVIEW_REF =
  "refs/heads/sentinel-state/issue-candidate-review";

const PHASES: readonly IssueCandidatePhaseV1[] = [
  "intent",
  "running",
  "ready",
  "bound",
];
const KEY = /^[a-f0-9]{64}$/;
type Rows = Map<IssueCandidatePhaseV1, IssueCandidateReviewRowV1>;
type Append = Awaited<ReturnType<IssueCandidateReviewStoreV1["append"]>>;

interface Address {
  repository: RepositoryIdentityV1;
  key: string;
  directory: string;
}

async function addressFor(
  input: RepositoryIdentityV1,
  key: string,
): Promise<Address> {
  const repository = parseRepositoryIdentity(input, "$.repository");
  const repoKey = await canonicalStringifySha256(repository);
  return { repository, key, directory: `v1/${repoKey}/${key}` };
}

async function lineageError(rows: Rows): Promise<string | null> {
  if (rows.size === 0) return null;
  const intent = rows.get("intent");
  if (intent?.phase !== "intent") return "review intent is missing";
  for (const row of rows.values()) {
    if (
      canonicalStringify(row.binding) !== canonicalStringify(intent.binding) ||
      row.requestedAt !== intent.requestedAt || row.round !== intent.round ||
      row.reservationId !== intent.reservationId ||
      row.requestId !== intent.requestId
    ) {
      return "review journal identity changed";
    }
  }
  const running = rows.get("running");
  const ready = rows.get("ready");
  if (ready?.phase === "ready") {
    if (
      running?.phase !== "running" ||
      canonicalStringify(ready.execution) !== canonicalStringify({
          ...running.execution,
          turnId: ready.execution.turnId,
          resultId: ready.execution.resultId,
          actual: ready.execution.actual,
        })
    ) {
      return "review execution differs from its running journal";
    }
    if (ready.resultDigest !== await canonicalStringifySha256(ready.result)) {
      return "review result differs from its ready journal";
    }
  }
  const bound = rows.get("bound");
  if (
    bound?.phase === "bound" &&
    (ready?.phase !== "ready" || bound.boundAt < ready.completedAt ||
      bound.readyDigest !== await canonicalStringifySha256(ready))
  ) {
    return "pull request binding differs from its ready journal";
  }
  return null;
}

/**
 * The trusted controller's versioned, append-only candidate review journal.
 * Each address holds one immutable row per phase. Only the winning running
 * append grants a start. A ready or bound row is still subject to the caller's
 * repair-state claim and live candidate/publication checks.
 */
export class GitIssueCandidateReviewStore extends StateGitTransport
  implements IssueCandidateReviewStoreV1 {
  constructor(options: Omit<GitStateStoreOptions, "role">) {
    super({ ...options, role: "repair" });
  }

  async read(
    repository: RepositoryIdentityV1,
    key: string,
    phase: IssueCandidatePhaseV1,
  ): Promise<PortResultV1<IssueCandidateReviewRowV1 | null>> {
    if (!KEY.test(key) || !PHASES.includes(phase)) {
      return portError("invalid", "review journal address is malformed");
    }
    let address: Address;
    try {
      address = await addressFor(repository, key);
    } catch {
      return portError("invalid", "review journal repository is malformed");
    }
    return await this.withOpDir<IssueCandidateReviewRowV1 | null>(
      async (op) => {
        const head = await this.open(op);
        if (!head.ok) return head;
        if (head.value === null) return portOk(null);
        const read = await this.load(op, head.value, address);
        return read.ok ? portOk(read.value.get(phase) ?? null) : read;
      },
    );
  }

  async append(input: IssueCandidateReviewRowV1): Promise<Append> {
    let row: IssueCandidateReviewRowV1;
    let address: Address;
    try {
      row = parseIssueCandidateReviewRowV1(input);
      address = await addressFor(
        row.binding.repository,
        await issueCandidateKey(row.binding),
      );
    } catch {
      return portError("invalid", "review journal row failed validation");
    }
    if (row.requestId !== `issue-review:${address.key}`) {
      return portError(
        "invalid",
        "review request id does not match its address",
      );
    }
    return await this.withOpDir(async (op) => {
      const head = await this.open(op);
      if (!head.ok) return head;
      const prior = head.value === null
        ? portOk<Rows>(new Map())
        : await this.load(op, head.value, address);
      if (!prior.ok) {
        return prior.error.kind === "conflict" ? portOk("conflict") : prior;
      }
      const body = canonicalStringify(row);
      const existing = prior.value.get(row.phase);
      if (existing !== undefined) {
        return portOk(
          canonicalStringify(existing) === body ? "duplicate" : "conflict",
        );
      }
      prior.value.set(row.phase, row);
      const invalid = await lineageError(prior.value);
      if (invalid !== null) return portError("invalid", invalid);
      const candidate = await this.commit(
        op,
        head.value,
        `${address.directory}/${row.phase}.json`,
        `${body}\n`,
      );
      if (!candidate.ok) return candidate;
      const fresh = await this.lookup(op);
      if (!fresh.ok) return fresh;
      if (fresh.value !== head.value) return portOk("conflict");

      const push = await this.git(op, [
        "push",
        "origin",
        `${candidate.value}:${ISSUE_CANDIDATE_REVIEW_REF}`,
      ]);
      const after = await this.lookup(op);
      if (!after.ok) return portOk("ambiguous");
      if (after.value === candidate.value) return portOk("applied");
      if (after.value === head.value) return portOk("ambiguous");
      if (after.value === null) return portOk("conflict");
      // An unrelated append can land just after ours. Re-read the exact row
      // before deciding either idempotency or loss of the CAS.
      const updated = await this.load(op, after.value, address);
      if (!updated.ok) return portOk("ambiguous");
      const observed = updated.value.get(row.phase);
      if (
        observed === undefined || canonicalStringify(observed) !== body
      ) return portOk("conflict");
      return portOk(push.ok ? "applied" : "duplicate");
    });
  }

  private async open(op: OpContext): Promise<PortResultV1<GitSha | null>> {
    for (
      const args of [["init", "-q"], [
        "remote",
        "add",
        "origin",
        this.remoteUrl,
      ]]
    ) {
      if (!(await this.git(op, args)).ok) {
        return portError("unavailable", "review journal initialization failed");
      }
    }
    return await this.lookup(op);
  }

  private async lookup(op: OpContext): Promise<PortResultV1<GitSha | null>> {
    const read = await this.git(op, [
      "ls-remote",
      "origin",
      ISSUE_CANDIDATE_REVIEW_REF,
    ]);
    if (!read.ok) {
      return this.gitFailure(this.classifyGitError(read), "ls-remote", read);
    }
    const parsed = this.parseLsRemote(read.stdout, ISSUE_CANDIDATE_REVIEW_REF);
    if (parsed.status === "invalid") {
      return portError("invalid", "review journal ref is malformed");
    }
    return portOk(parsed.status === "absent" ? null : parsed.head as GitSha);
  }

  private async load(
    op: OpContext,
    head: GitSha,
    address: Address,
  ): Promise<PortResultV1<Rows>> {
    const fetched = await this.git(op, [
      "fetch",
      "-q",
      "--no-tags",
      "--no-auto-gc",
      "--depth=1",
      "origin",
      ISSUE_CANDIDATE_REVIEW_REF,
    ]);
    if (!fetched.ok) {
      return this.gitFailure(this.classifyGitError(fetched), "fetch", fetched);
    }
    const actual = await this.git(op, ["rev-parse", "FETCH_HEAD"]);
    if (!actual.ok) return this.gitFailure("unavailable", "rev-parse", actual);
    if (actual.stdout.trim() !== head) {
      return portError("conflict", "review journal ref moved during fetch");
    }
    const tree = await this.git(op, [
      "ls-tree",
      "-r",
      head,
      "--",
      address.directory,
    ]);
    if (!tree.ok) return this.gitFailure("unavailable", "ls-tree", tree);
    const entries = parseStateTreeListing(tree.stdout);
    if (!entries.ok) return entries;
    const rows: Rows = new Map();
    if (entries.value.length === 0) return portOk(rows);

    const ids = entries.value.map(({ sha }) => sha);
    const batch = await this.git(op, ["cat-file", "--batch"], undefined, {
      stdin: new TextEncoder().encode(`${ids.join("\n")}\n`),
      rawOutput: true,
    });
    if (!batch.ok) return this.gitFailure("unavailable", "cat-file", batch);
    if (batch.stdoutBytes === undefined) {
      return portError("invalid", "review journal blob frames are missing");
    }
    const blobs = parseBlobBatch(batch.stdoutBytes, ids);
    if (!blobs.ok) return blobs;

    try {
      for (const [index, entry] of entries.value.entries()) {
        const text = blobs.value[index];
        const row = parseIssueCandidateReviewRowV1(JSON.parse(text));
        if (
          !sameRepository(address.repository, row.binding.repository) ||
          address.key !== await issueCandidateKey(row.binding) ||
          row.requestId !== `issue-review:${address.key}` ||
          entry.path !== `${address.directory}/${row.phase}.json` ||
          text !== `${canonicalStringify(row)}\n` ||
          rows.has(row.phase)
        ) {
          return portError(
            "invalid",
            "review journal row does not match its address",
          );
        }
        rows.set(row.phase, row);
      }
    } catch {
      return portError("invalid", "review journal row failed validation");
    }
    const invalid = await lineageError(rows);
    return invalid === null ? portOk(rows) : portError("invalid", invalid);
  }

  private async commit(
    op: OpContext,
    head: GitSha | null,
    path: string,
    body: string,
  ): Promise<PortResultV1<GitSha>> {
    if (head !== null) {
      const readTree = await this.git(op, ["read-tree", head]);
      if (!readTree.ok) {
        return this.gitFailure("unavailable", "read-tree", readTree);
      }
    }
    const hash = await this.git(
      op,
      ["hash-object", "-w", "--stdin"],
      undefined,
      {
        stdin: new TextEncoder().encode(body),
      },
    );
    const blob = hash.stdout.trim();
    if (!hash.ok || !isGitSha(blob)) {
      return portError(
        "unavailable",
        "review journal blob could not be staged",
      );
    }
    const added = await this.git(op, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${path}`,
    ]);
    if (!added.ok) return this.gitFailure("unavailable", "update-index", added);
    const tree = await this.git(op, ["write-tree"]);
    const treeId = tree.stdout.trim();
    if (!tree.ok || !isGitSha(treeId)) {
      return portError(
        "unavailable",
        "review journal tree could not be written",
      );
    }
    const commit = await this.git(op, [
      "commit-tree",
      treeId,
      ...(head === null ? [] : ["-p", head]),
      "-m",
      `sentinel issue candidate review\n\nnonce: ${randomHex(32)}`,
    ], STATE_COMMIT_ENV);
    const commitId = commit.stdout.trim();
    return commit.ok && isGitSha(commitId)
      ? portOk(commitId)
      : portError("unavailable", "review journal commit could not be written");
  }
}
