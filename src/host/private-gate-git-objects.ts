import type { GitRunResultV1 } from "../state/state-git.ts";
import { pathToFileURL } from "node:url";
import {
  BACKUP_CI_GIT_SAFETY,
  backupCiFetchAuthEnv,
  type BackupCiGitOptionsV1,
  type BackupCiGitV1,
} from "../../ops/backup-ci-materialize.ts";
import { BACKUP_CI_MAX_FILE_BYTES } from "../contracts/backup-ci.ts";
import { type GitSha, isGitSha } from "../contracts/brands.ts";

const AUTHOR = {
  GIT_AUTHOR_NAME: "Sentinel",
  GIT_AUTHOR_EMAIL: "sentinel@users.noreply.github.com",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_NAME: "Sentinel",
  GIT_COMMITTER_EMAIL: "sentinel@users.noreply.github.com",
  GIT_COMMITTER_DATE: "@0 +0000",
};
const EXPORT_REF = "refs/private-gate/export";
const READBACK_REF = "refs/private-gate/readback";
const WORKFLOWS = ".github/workflows";

function auth(remote: string, token: string): Record<string, string> {
  return {
    ...backupCiFetchAuthEnv(token),
    GIT_CONFIG_KEY_0: `http.${remote}.extraheader`,
  };
}

function utf8(bytes: Uint8Array | undefined): string | null {
  try {
    return bytes === undefined
      ? null
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export interface PrivateGateGitCommitV1 {
  tree: GitSha;
  parents: readonly GitSha[];
}

export interface PrivateGateGitWorkflowV1 {
  path: string;
  blob: GitSha;
  bytes: Uint8Array;
}

/** Only scratch bare repositories and Git plumbing. Nothing is checked out. */
export class PrivateGateGitObjects {
  constructor(
    readonly dir: string,
    private readonly git: BackupCiGitV1,
    private readonly remainingMs?: () => number,
  ) {}

  private run(
    args: string[],
    options: Omit<BackupCiGitOptionsV1, "cwd"> = {},
  ): Promise<GitRunResultV1> {
    const remaining = this.remainingMs?.();
    if (remaining !== undefined && !(remaining > 0)) {
      return Promise.resolve({ ok: false, code: -1, stdout: "", stderr: "" });
    }
    const timeoutMs = remaining === undefined
      ? options.timeoutMs
      : Math.min(options.timeoutMs ?? remaining, remaining);
    return this.git.runGit([
      "--no-replace-objects",
      ...BACKUP_CI_GIT_SAFETY,
      "-c",
      "credential.helper=",
      "-c",
      "http.followRedirects=false",
      "-c",
      "commit.gpgSign=false",
      ...args,
    ], {
      cwd: this.dir,
      ...options,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  async initialize(): Promise<boolean> {
    await Deno.mkdir(this.dir);
    return (await this.run(["init", "--bare", "--quiet", "--template="])).ok;
  }

  async validBranch(name: string): Promise<boolean> {
    return (await this.run(["check-ref-format", `refs/heads/${name}`])).ok;
  }

  private async fetch(
    remote: string,
    mappings: readonly string[],
    token?: string,
  ): Promise<boolean> {
    return (await this.run([
      ...(token === undefined ? ["-c", "protocol.file.allow=always"] : []),
      "fetch",
      "--quiet",
      // The local export ref is parentless. Marking it shallow could
      // disallow pushes to a receiving repository.
      ...(token === undefined ? [] : ["--depth=1"]),
      "--no-tags",
      "--no-recurse-submodules",
      "--no-auto-gc",
      "--no-write-fetch-head",
      remote,
      ...mappings,
    ], token === undefined ? {} : { env: auth(remote, token) })).ok;
  }

  readRefs(remote: string, token: string, mappings: readonly string[]) {
    return this.fetch(remote, mappings, token);
  }

  async ref(ref: string): Promise<GitSha | null> {
    const result = await this.run(["rev-parse", "--verify", ref]);
    const sha = result.stdout.trim();
    return result.ok && isGitSha(sha) ? sha : null;
  }

  async commit(sha: GitSha): Promise<PrivateGateGitCommitV1 | null> {
    const result = await this.run(["cat-file", "commit", sha]);
    if (!result.ok) return null;
    const [header] = result.stdout.split("\n\n", 1);
    const [treeLine, ...other] = header.split("\n");
    const tree = treeLine.startsWith("tree ") ? treeLine.slice(5) : "";
    const parents = other.filter((line) => line.startsWith("parent "))
      .map((line) => line.slice(7));
    return isGitSha(tree) && parents.every(isGitSha) ? { tree, parents } : null;
  }

  async changedPaths(base: GitSha, preview: GitSha): Promise<string[] | null> {
    const result = await this.run([
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "-r",
      "-z",
      base,
      preview,
      "--",
    ], { rawOutput: true });
    const paths = result.ok ? utf8(result.stdoutBytes) : null;
    if (paths === null || (paths !== "" && !paths.endsWith("\0"))) return null;
    return paths === "" ? [] : paths.slice(0, -1).split("\0");
  }

  async workflowBlob(commit: GitSha, path: string): Promise<GitSha | null> {
    const result = await this.run([
      "ls-tree",
      "--full-tree",
      "-z",
      commit,
      "--",
      path,
    ], { rawOutput: true });
    const value = result.ok ? utf8(result.stdoutBytes) : null;
    const match = value === null
      ? null
      : /^(?:100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(value);
    return match?.[2] === path && isGitSha(match[1]) ? match[1] : null;
  }

  async workflows(commit: GitSha): Promise<PrivateGateGitWorkflowV1[] | null> {
    const result = await this.run([
      "ls-tree",
      "--full-tree",
      "-r",
      "-z",
      commit,
      "--",
      WORKFLOWS,
    ], { rawOutput: true });
    const entries = result.ok ? utf8(result.stdoutBytes) : null;
    if (entries === null || (entries !== "" && !entries.endsWith("\0"))) {
      return null;
    }

    const files: PrivateGateGitWorkflowV1[] = [];
    for (const entry of entries.slice(0, -1).split("\0")) {
      const path = entry.slice(entry.indexOf("\t") + 1);
      const file = path.slice(WORKFLOWS.length + 1);
      if (file.includes("/") || !/\.ya?ml$/i.test(file)) continue;
      const match = /^(100644|100755) blob ([0-9a-f]{40})\t/.exec(entry);
      if (match === null || !isGitSha(match[2])) return null;
      const blob = match[2];
      const size = await this.run(["cat-file", "-s", blob]);
      if (
        !size.ok || !/^\d+$/.test(size.stdout.trim()) ||
        Number(size.stdout.trim()) > BACKUP_CI_MAX_FILE_BYTES
      ) return null;
      const content = await this.run(["cat-file", "blob", blob], {
        rawOutput: true,
      });
      if (!content.ok || content.stdoutBytes === undefined) return null;
      files.push({ path, blob, bytes: content.stdoutBytes });
    }
    return files;
  }

  async parentless(tree: GitSha): Promise<GitSha | null> {
    const result = await this.run([
      "commit-tree",
      tree,
      "-m",
      "Sentinel private CI gate",
    ], { env: AUTHOR });
    const sha = result.stdout.trim();
    if (!result.ok || !isGitSha(sha)) return null;
    const readback = await this.commit(sha);
    return readback?.tree === tree && readback.parents.length === 0
      ? sha
      : null;
  }

  /** The push repository contains only the exported root's reachable objects. */
  async exportTo(
    outbound: PrivateGateGitObjects,
    commit: GitSha,
    tree: GitSha,
  ): Promise<boolean> {
    if (!(await this.run(["update-ref", EXPORT_REF, commit])).ok) return false;
    if (!await outbound.initialize()) return false;
    if (
      !await outbound.fetch(pathToFileURL(this.dir).href, [
        `${EXPORT_REF}:${EXPORT_REF}`,
      ])
    ) return false;
    const received = await outbound.ref(EXPORT_REF);
    const read = received === commit ? await outbound.commit(received) : null;
    return read?.tree === tree && read.parents.length === 0;
  }

  /** Null is affirmative absence, undefined is unreadable. */
  async advertisedRef(
    remote: string,
    token: string,
    ref: string,
  ): Promise<GitSha | null | undefined> {
    const result = await this.run(
      ["ls-remote", "--exit-code", "--refs", remote, ref],
      { env: auth(remote, token) },
    );
    if (result.code === 2 && result.stdout.trim() === "") return null;
    const [sha, name, ...extra] = result.stdout.trimEnd().split("\t");
    return result.ok && name === ref && extra.length === 0 && isGitSha(sha)
      ? sha
      : undefined;
  }

  async createRef(remote: string, token: string, ref: string): Promise<void> {
    // An empty expected old value makes the lease a create-only operation.
    await this.run([
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--no-signed",
      "--no-verify",
      `--force-with-lease=${ref}:`,
      remote,
      `${EXPORT_REF}:${ref}`,
    ], { env: auth(remote, token) });
  }

  async readStaged(
    remote: string,
    token: string,
    ref: string,
    expectedCommit: GitSha,
    expectedTree: GitSha,
  ): Promise<boolean> {
    if (!await this.fetch(remote, [`${ref}:${READBACK_REF}`], token)) {
      return false;
    }
    const commit = await this.ref(READBACK_REF);
    const proof = commit === expectedCommit ? await this.commit(commit) : null;
    return proof?.tree === expectedTree && proof.parents.length === 0;
  }
}
