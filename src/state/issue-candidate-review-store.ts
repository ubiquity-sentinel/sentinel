import { type GitSha, isGitSha } from "../contracts/brands.ts";
import { canonicalStringify } from "../contracts/canonical.ts";
import {
  issueCandidateAttemptKey,
  type IssueCandidateBoundV1,
  type IssueCandidatePhaseV1,
  type IssueCandidateReviewRowV1,
  type IssueCandidateReviewStoreV1,
  parseIssueCandidateReviewRowV1,
} from "../contracts/issue-candidate-review.ts";
import { portError, portOk, type PortResultV1 } from "../contracts/ports.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import {
  addIssueCandidateJournalRow,
  emptyIssueCandidateJournal,
  ISSUE_CANDIDATE_ATTEMPT_KEY,
  ISSUE_CANDIDATE_PHASES,
  type IssueCandidateJournal,
  type IssueCandidateJournalAddress,
  issueCandidateJournalAddress,
  issueCandidateJournalAddressMatches,
  issueCandidateJournalLineageError,
  issueCandidateJournalPath,
  issueCandidateJournalRow,
  issueCandidateJournalSuccessorError,
  parseIssueCandidateJournal,
} from "./issue-candidate-review-journal.ts";
import { parseBlobBatch } from "./state-batch.ts";
import {
  type GitStateStoreOptions,
  type OpContext,
  randomHex,
  STATE_COMMIT_ENV,
  StateGitTransport,
} from "./state-git.ts";
import { parseStateTreeListing } from "./state-repair-tier-layout.ts";

/** The old repair reader and writer operate on a different fixed ref. */
export const ISSUE_CANDIDATE_REVIEW_REF =
  "refs/heads/sentinel-state/issue-candidate-review";

type Append = Awaited<ReturnType<IssueCandidateReviewStoreV1["append"]>>;

/**
 * The trusted controller's versioned, append-only candidate review journal.
 * Each attempt holds immutable phases and PR bindings. Only the winning
 * running append grants a start. A dead attempt can have one successor.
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
    pullRequestNumber?: number,
  ): Promise<PortResultV1<IssueCandidateReviewRowV1 | null>> {
    if (
      !ISSUE_CANDIDATE_PHASES.includes(phase) ||
      (pullRequestNumber !== undefined &&
        (phase !== "bound" || !Number.isSafeInteger(pullRequestNumber) ||
          pullRequestNumber <= 0))
    ) {
      return portError("invalid", "review journal address is malformed");
    }
    const read = await this.readJournal(repository, key);
    return read.ok
      ? portOk(
        issueCandidateJournalRow(read.value, phase, pullRequestNumber) ?? null,
      )
      : read;
  }

  async readBindings(
    repository: RepositoryIdentityV1,
    key: string,
  ): Promise<PortResultV1<IssueCandidateBoundV1[]>> {
    const read = await this.readJournal(repository, key);
    return read.ok ? portOk(read.value.bindings) : read;
  }

  private async readJournal(
    repository: RepositoryIdentityV1,
    key: string,
  ): Promise<PortResultV1<IssueCandidateJournal>> {
    if (!ISSUE_CANDIDATE_ATTEMPT_KEY.test(key)) {
      return portError("invalid", "review journal address is malformed");
    }
    let address: IssueCandidateJournalAddress;
    try {
      address = await issueCandidateJournalAddress(repository, key);
    } catch {
      return portError("invalid", "review journal repository is malformed");
    }
    return await this.withOpDir(async (op) => {
      const head = await this.open(op);
      // Observations follow the fetched tip; only appends require the lookup
      // head to stay fixed while fetching the shared multi-target journal.
      return head.ok ? this.load(op, head.value, address, true) : head;
    });
  }

  async append(input: IssueCandidateReviewRowV1): Promise<Append> {
    let row: IssueCandidateReviewRowV1;
    let address: IssueCandidateJournalAddress;
    try {
      row = parseIssueCandidateReviewRowV1(input);
      address = await issueCandidateJournalAddress(
        row.binding.repository,
        await issueCandidateAttemptKey(row),
      );
    } catch {
      return portError("invalid", "review journal row failed validation");
    }
    if (!await issueCandidateJournalAddressMatches(address, row)) {
      return portError(
        "invalid",
        "review request id does not match its address",
      );
    }
    return await this.withOpDir(async (op) => {
      const head = await this.open(op);
      if (!head.ok) return head;
      const prior = await this.load(op, head.value, address);
      if (!prior.ok) {
        return prior.error.kind === "conflict" ? portOk("conflict") : prior;
      }
      const body = canonicalStringify(row);
      const pullRequestNumber = row.phase === "bound"
        ? row.pullRequestNumber
        : undefined;
      const existing = issueCandidateJournalRow(
        prior.value,
        row.phase,
        pullRequestNumber,
      );
      if (existing !== undefined) {
        return portOk(
          canonicalStringify(existing) === body ? "duplicate" : "conflict",
        );
      }
      addIssueCandidateJournalRow(prior.value, row);
      const invalid = await issueCandidateJournalLineageError(prior.value);
      if (invalid !== null) return portError("invalid", invalid);
      if (row.phase === "intent") {
        const predecessor = await this.verifyPredecessor(
          op,
          head.value,
          prior.value,
        );
        if (!predecessor.ok) return predecessor;
      }
      const candidate = await this.commit(
        op,
        head.value,
        issueCandidateJournalPath(address, row),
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
      const observed = issueCandidateJournalRow(
        updated.value,
        row.phase,
        pullRequestNumber,
      );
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
    head: GitSha | null,
    address: IssueCandidateJournalAddress,
    allowRefAdvance = false,
  ): Promise<PortResultV1<IssueCandidateJournal>> {
    if (head === null) return portOk(emptyIssueCandidateJournal());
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
    const fetchedHead = actual.stdout.trim();
    if (!isGitSha(fetchedHead)) {
      return portError("invalid", "review journal fetched head is malformed");
    }
    if (!allowRefAdvance && fetchedHead !== head) {
      return portError("conflict", "review journal ref moved during fetch");
    }
    // Read and validate every phase and predecessor from one immutable tree,
    // even if another target appended between ls-remote and fetch.
    const journal = await this.loadAt(op, fetchedHead, address);
    if (!journal.ok) return journal;
    const predecessor = await this.verifyPredecessor(
      op,
      fetchedHead,
      journal.value,
    );
    return predecessor.ok ? journal : predecessor;
  }

  private async verifyPredecessor(
    op: OpContext,
    head: GitSha | null,
    journal: IssueCandidateJournal,
  ): Promise<PortResultV1<null>> {
    const intent = journal.phases.get("intent");
    if (intent?.phase !== "intent" || intent.attempt?.previousKey == null) {
      return portOk(null);
    }
    if (head === null) {
      return portError("invalid", "previous review attempt is unavailable");
    }
    const address = await issueCandidateJournalAddress(
      intent.binding.repository,
      intent.attempt.previousKey,
    );
    const previous = await this.loadAt(op, head, address);
    if (!previous.ok) return previous;
    const invalid = issueCandidateJournalSuccessorError(intent, previous.value);
    return invalid === null ? portOk(null) : portError("invalid", invalid);
  }

  private async loadAt(
    op: OpContext,
    head: GitSha,
    address: IssueCandidateJournalAddress,
  ): Promise<PortResultV1<IssueCandidateJournal>> {
    const tree = await this.git(op, [
      "ls-tree",
      "-r",
      head,
      "--",
      address.legacy,
      address.current,
    ]);
    if (!tree.ok) return this.gitFailure("unavailable", "ls-tree", tree);
    const entries = parseStateTreeListing(tree.stdout);
    if (!entries.ok) return entries;
    if (entries.value.length === 0) return portOk(emptyIssueCandidateJournal());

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
    return blobs.ok
      ? parseIssueCandidateJournal(address, entries.value, blobs.value)
      : blobs;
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
