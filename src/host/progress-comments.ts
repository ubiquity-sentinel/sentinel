/**
 * Plain-language progress comments on the issues Sentinel works on (#183).
 *
 * After each target cycle the trusted repair host compares that target's
 * work records before and after the cycle and posts one comment for every
 * stage change, in plain words. A stage of a record that has a pull request
 * is posted on that pull request; only the stages before a pull request
 * exists go on the source issue, so Sentinel's commentary never piles up on
 * the issue once its work has a PR. It never runs in a
 * `matrix_cell` job, never writes state and never changes a record or the
 * cycle outcome: a failed read or post is logged and the pass moves on.
 *
 * Each comment carries a hidden marker
 * (`<!-- sentinel:progress <record id>:<stage key> -->`); a stage whose
 * marker the issue's latest Sentinel progress comment for that record already
 * carries is skipped, so retries and re-runs never duplicate. An attributed
 * red base uses its exact revision as the key and deduplicates across the
 * bounded comment history, even after an intervening stage.
 */
import { UNTRUSTED_WORKFLOW_PARK } from "../repair/workflow-trust.ts";
import {
  AUTHOR_NOT_ADMITTED_PARK,
  issueAuthorAdmitted,
} from "../repair/issue-admission.ts";
import { isGitSha } from "../contracts/brands.ts";
import { BASE_REVIEW_HOLD_EXPIRED } from "../repair/base-satisfaction-marker.ts";
import { isRedBaseHold } from "../repair/ci-first-policy.ts";
import { BASE_RED_WAIT_CAUSE } from "../repair/loop-wait-cause.ts";
import type { Clock, GitHubCooldownGateV1 } from "../contracts/ports.ts";
import type { HttpResponseV1, HttpTransportV1 } from "../github/http.ts";
import type { RepositoryConfigV1 } from "../contracts/repository-config.ts";
import type { WorkRecordV1 } from "../contracts/work-record.ts";
import { classifyGitHubRateLimit } from "../github/rate-limit.ts";
import { ownerLandingWords, ownerMergeReady } from "../repair/owner-landing.ts";

/** One stage of a record in plain words, with its stable change key. */
export interface ProgressStageV1 {
  readonly key: string;
  readonly words: string;
  readonly oncePerBase?: true;
}

/** One stage change to report, on the record's pull request or its issue. */
export interface ProgressChangeV1 {
  readonly recordId: string;
  readonly issueNumber: number;
  /** The issue or pull request number the comment is posted on. */
  readonly commentOn: number;
  readonly stage: ProgressStageV1;
}

/**
 * Where a record's progress comments go: its pull request once it has one,
 * otherwise its source issue.
 */
export function progressCommentTarget(
  record: WorkRecordV1,
  issueNumber: number,
): number {
  return record.target.pr ?? issueNumber;
}

/** No more comments than this are posted for one target in one cycle. */
export const PROGRESS_COMMENTS_PER_CYCLE = 20;

/** No comment read or post starts this close to the run deadline. */
const PROGRESS_MARGIN_MS = 60_000;

/** Issue comment pages read to find the latest progress marker. */
const PROGRESS_COMMENT_PAGES = 5;

const MARKER_PREFIX = "<!-- sentinel:progress ";

/** The retirement blocker of a record whose source issue closed. */
const SOURCE_CLOSED_PREFIX = "source issue is closed";

export function progressMarker(recordId: string, key: string): string {
  return `${MARKER_PREFIX}${recordId}:${key} -->`;
}

/** No SHA longer than 10 characters and no raw field dumps in the words. */
function plain(text: string): string {
  const short = text.replace(/\b[0-9a-f]{11,64}\b/g, (sha) => sha.slice(0, 10))
    .replace(/\s+/g, " ").trim();
  return short.length > 200 ? `${short.slice(0, 197)}...` : short;
}

/** A short stable key for a blocker message (FNV-1a, 32 bits). */
function hashKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const WAIT_WORDS: Record<string, string> = {
  ci_pending: "waiting for CI on it",
  review_pending: "waiting for its review",
  review_quota: "waiting for a review slot",
  ledger_capacity: "waiting for reservation-ledger capacity",
  deployment: "waiting for its deployment checks after the merge",
  backoff: "waiting before it retries",
  unavailable: "waiting for GitHub to respond",
  cooldown: "waiting for a GitHub rate limit to reset",
};

/** The merged stage of pull request `pr`, shared by every merged record. */
function mergedStage(pr: number): ProgressStageV1 {
  return { key: `done:${pr}`, words: `Merged in #${pr}; this repair is done.` };
}

/**
 * The one stage-to-words table. Null for a record with nothing to report
 * yet (an issue queued but not started) or a non-issue record. When comparing
 * snapshots, only an attempt above the previous count can announce a start.
 */
export function progressStage(
  record: WorkRecordV1,
  previousAttempts = 0,
): ProgressStageV1 | null {
  if (record.source.kind !== "issue") return null;
  const pr = record.target.pr;
  const rounds = record.counters.reviewRounds;
  if (record.nextStep === "done") {
    return pr === null
      ? { key: "done", words: "Sentinel finished its work on this issue." }
      : mergedStage(pr);
  }
  if (record.nextStep === "blocked") {
    const message = record.blocker?.message ?? "no reason recorded";
    // A record retired because its issue closed says nothing on that issue.
    if (message.startsWith(SOURCE_CLOSED_PREFIX)) return null;
    // Only the first timeout and the distinct exhausted park need a notice.
    const failure = record.intent?.failure;
    if (
      message === BASE_REVIEW_HOLD_EXPIRED &&
      failure?.kind === "base_review" && failure.attempts > 1
    ) return null;
    // The protected candidate is complete but is never published or merged
    // by Sentinel (`loop-implementation-result.ts`): say who lands it. A
    // workflow change from a source Sentinel may not change CI for, and an
    // issue whose author Sentinel does not work for, are different refusals
    // (2026-11-17): say exactly those (`workflow-trust.ts`,
    // `issue-admission.ts`).
    const person = message === UNTRUSTED_WORKFLOW_PARK
      ? " The fix changes CI workflow files, which Sentinel publishes only " +
        "when the task text comes from its owner or from Sentinel's own " +
        "base-repair or CI capability issues (a review follow-up counts as " +
        "its original issue); the repository owner can land this change by " +
        "hand."
      : message === AUTHOR_NOT_ADMITTED_PARK
      ? " Sentinel works only on issues opened by its owner or by Sentinel " +
        "itself; the owner can re-file this issue to have it worked."
      : message.startsWith("candidate touches a protected path")
      ? " The fix changes a protected path, which Sentinel never merges; " +
        "the repository owner needs to land this change."
      : "";
    return {
      key: `blocked:${hashKey(message)}`,
      words: `Parked: ${plain(message)}.${person}`,
    };
  }
  // The self-merge executor's receipt records the pull request as merged; the
  // record then only waits at delivery for its release, so it says what the
  // done stage says (the same key: the later done step repeats nothing). The
  // stage of a record merged before this rule is the same before and after a
  // cycle, so it gets no new comment.
  if (
    record.nextStep === "delivery" && pr !== null &&
    record.target.selfMerge?.prState === "merged"
  ) return mergedStage(pr);
  const cause = record.wait?.cause;
  const base = record.target.base;
  if (
    pr !== null && record.target.branch !== null &&
    record.target.head !== null && record.intent === null &&
    isGitSha(base) && cause?.port === BASE_RED_WAIT_CAUSE.port &&
    cause.status === BASE_RED_WAIT_CAUSE.status &&
    cause.code === BASE_RED_WAIT_CAUSE.code &&
    isRedBaseHold(record.wait, record.updatedAt)
  ) {
    return {
      key: `base_red:${pr}:${base}`,
      words: `CI checks also fail on base revision \`${base.slice(0, 10)}\`. ` +
        "The base needs a repair first. Once the target branch advances, " +
        "Sentinel will refresh this pull request and recheck CI.",
      oncePerBase: true,
    };
  }
  if (record.nextStep === "delivery" && record.ownerLanding !== undefined) {
    // Sentinel never merges a protected-path change: one owner comment per
    // reviewed, CI-green head, and no "merging" claim before it.
    return pr === null || !ownerMergeReady(record) ? null : {
      key: `owner_merge:${pr}:${record.target.head}`,
      words: ownerLandingWords(record.ownerLanding.paths),
    };
  }
  if (record.nextStep === "delivery") {
    return pr === null ? null : {
      key: `delivery:${pr}`,
      words: `The review passed; Sentinel is merging pull request #${pr}.`,
    };
  }
  if (record.nextStep === "review") {
    return pr === null ? null : {
      key: `review:${pr}:${rounds + 1}`,
      words: `CI is green; Sentinel requested review round ${
        rounds + 1
      } on pull request #${pr}.`,
    };
  }
  // nextStep === "work"
  if (pr === null) {
    const attempts = record.counters.attempts;
    if (
      record.intent?.kind !== "implementation" ||
      record.intent.failure?.kind === "base_review" ||
      record.intent.requestId === null || attempts <= previousAttempts
    ) return null;
    return {
      key: `started:${attempts}`,
      words: `Sentinel started working on this issue (attempt ${attempts}).`,
    };
  }
  if (rounds > 0) {
    return {
      key: `revising:${pr}:${rounds}`,
      words:
        `Sentinel is revising pull request #${pr} after review round ${rounds}.`,
    };
  }
  const waiting = record.wait === null ? null : WAIT_WORDS[record.wait.reason];
  return {
    key: `opened:${pr}:${record.wait?.reason ?? "active"}`,
    words: `Sentinel opened pull request #${pr}${
      waiting === undefined || waiting === null ? "" : ` and is ${waiting}`
    }.`,
  };
}

/**
 * The stage changes of one repository's issue records across one cycle. A
 * record new in `after` reports its first stage; a record whose stage key
 * is unchanged reports nothing. Ordered by issue number, then record id.
 */
export function progressChanges(
  before: readonly WorkRecordV1[],
  after: readonly WorkRecordV1[],
  repository: RepositoryConfigV1["repository"],
): ProgressChangeV1[] {
  const previous = new Map(before.map((record) => [record.id, record]));
  const changes: ProgressChangeV1[] = [];
  for (const record of after) {
    if (
      record.repository.owner !== repository.owner ||
      record.repository.name !== repository.name
    ) continue;
    const issueNumber = record.related.issueNumber;
    if (issueNumber === null) continue;
    const prior = previous.get(record.id);
    const stage = progressStage(record, prior?.counters.attempts);
    if (
      stage === null || (stage.oncePerBase &&
        record.repository.installationId !== repository.installationId)
    ) continue;
    const priorStage = prior === undefined ? null : progressStage(prior);
    if (priorStage?.key === stage.key) continue;
    changes.push({
      recordId: record.id,
      issueNumber,
      commentOn: progressCommentTarget(record, issueNumber),
      stage,
    });
  }
  return changes.sort((a, b) =>
    a.issueNumber - b.issueNumber ||
    (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0)
  );
}

function writtenByTrustedProgressAuthor(
  comment: Record<string, unknown>,
): boolean {
  const user = comment.user;
  if (typeof user !== "object" || user === null) return false;
  const { login, id } = user as Record<string, unknown>;
  return issueAuthorAdmitted({
    author: typeof login === "string" ? login : null,
    authorId: typeof id === "number" ? id : undefined,
  });
}

export interface ProgressCommentsDepsV1 {
  http: HttpTransportV1;
  clock: Clock;
  gate: GitHubCooldownGateV1;
  /** The target-scoped token the comment is posted with. */
  token: string;
  /** Absolute run deadline; no request starts inside its final margin. */
  deadline: number;
  apiBaseUrl?: string;
  log?: (line: Record<string, unknown>) => void;
}

export interface ProgressCommentsReportV1 {
  repository: string;
  posted: number;
  skipped: number;
  failed: number;
  dropped: number;
  stopped: "deadline" | "cooldown" | "rate_limited" | null;
}

/**
 * Post one comment per stage change. Never throws for a GitHub failure and
 * never touches repair state.
 */
export async function postProgressComments(
  deps: ProgressCommentsDepsV1,
  config: RepositoryConfigV1,
  changes: readonly ProgressChangeV1[],
): Promise<ProgressCommentsReportV1> {
  const repository = `${config.repository.owner}/${config.repository.name}`;
  const report: ProgressCommentsReportV1 = {
    repository,
    posted: 0,
    skipped: 0,
    failed: 0,
    dropped: Math.max(0, changes.length - PROGRESS_COMMENTS_PER_CYCLE),
    stopped: null,
  };
  const base = deps.apiBaseUrl ?? "https://api.github.com";
  type Stop = "deadline" | "cooldown" | "rate_limited";
  const api = async (
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | null,
  ): Promise<HttpResponseV1 | Stop | null> => {
    if (deps.clock.now() + PROGRESS_MARGIN_MS >= deps.deadline) {
      return "deadline";
    }
    const admitted = await deps.gate.beforeRequest(
      config.repository.installationId,
    );
    if (!admitted.ok) return "cooldown";
    let response: HttpResponseV1;
    try {
      response = await deps.http({
        method,
        url: `${base}/repos/${repository}${path}`,
        headers: new Map([
          ["authorization", `Bearer ${deps.token}`],
          ["accept", "application/vnd.github+json"],
          ["x-github-api-version", "2022-11-28"],
          ...(body === null
            ? []
            : [["content-type", "application/json"] as [string, string]]),
        ]),
        body: body === null ? null : JSON.stringify(body),
      });
    } catch {
      return null;
    }
    const limit = await classifyGitHubRateLimit(response, deps.clock.now());
    if (limit !== null) {
      await deps.gate.recordRateLimit(config.repository.installationId, limit);
      return "rate_limited";
    }
    return response;
  };
  const isStop = (value: unknown): value is Stop =>
    value === "deadline" || value === "cooldown" || value === "rate_limited";
  /** Latest stage marker, or an exact trusted red-base marker in the history. */
  const latestKey = async (
    /** The issue or pull request number whose comments are read. */
    issue: number,
    recordId: string,
    stage: ProgressStageV1,
  ): Promise<string | null | Stop | "unreadable"> => {
    const prefix = `${MARKER_PREFIX}${recordId}:`;
    const wanted = stage.oncePerBase
      ? progressMarker(recordId, stage.key)
      : null;
    let latest: string | null = null;
    for (let page = 1; page <= PROGRESS_COMMENT_PAGES; page++) {
      const response = await api(
        "GET",
        `/issues/${issue}/comments?per_page=100&page=${page}`,
        null,
      );
      if (isStop(response)) return response;
      if (response === null || response.status !== 200) return "unreadable";
      let rows: unknown;
      try {
        rows = JSON.parse(response.bodyText);
      } catch {
        return "unreadable";
      }
      if (!Array.isArray(rows)) return "unreadable";
      for (const row of rows) {
        if (typeof row !== "object" || row === null) continue;
        const comment = row as Record<string, unknown>;
        const body = comment.body;
        if (typeof body !== "string") continue;
        if (wanted !== null) {
          if (
            body.endsWith(wanted) && writtenByTrustedProgressAuthor(comment)
          ) {
            return stage.key;
          }
          continue;
        }
        const at = body.lastIndexOf(prefix);
        if (at < 0) continue;
        const end = body.indexOf(" -->", at);
        if (end > at) latest = body.slice(at + prefix.length, end);
      }
      if (rows.length < 100) return latest;
    }
    return "unreadable";
  };
  for (const change of changes.slice(0, PROGRESS_COMMENTS_PER_CYCLE)) {
    const latest = await latestKey(
      change.commentOn,
      change.recordId,
      change.stage,
    );
    if (isStop(latest)) {
      report.stopped = latest;
      break;
    }
    if (latest === "unreadable") {
      report.failed++;
      continue;
    }
    if (latest === change.stage.key) {
      report.skipped++;
      continue;
    }
    const posted = await api("POST", `/issues/${change.commentOn}/comments`, {
      body: `${change.stage.words}\n\n${
        progressMarker(change.recordId, change.stage.key)
      }`,
    });
    if (isStop(posted)) {
      report.stopped = posted;
      break;
    }
    if (posted === null || posted.status !== 201) {
      report.failed++;
      continue;
    }
    report.posted++;
  }
  (deps.log ?? ((line) => console.log(JSON.stringify(line))))({
    kind: "sentinel_progress_comments",
    ...report,
  });
  return report;
}
