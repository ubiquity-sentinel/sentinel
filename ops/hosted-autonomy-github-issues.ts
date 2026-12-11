/**
 * Launcher-only issue capabilities for review follow-ups and base-repair
 * issues in ONE target repository, over the sentinel App token the
 * maintenance job already holds. They live on the launcher's port, never in
 * `src/github`, so neither the runtime nor a model worker ever holds them.
 * The incident publisher also reconciles App-authored capture comments.
 */
import type { RepositoryIdentityV1 } from "../src/contracts/shared.ts";
import { githubAgentJobsMutationApi } from "./agent-jobs-publish-github.ts";
import { readBoundedBody } from "./backup-ci-materialize.ts";
import { HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR } from "./hosted-autonomy-policy.ts";
import {
  SENTINEL_SKIP_MARKER,
  TARGET_CAPABILITY_ISSUE_MARKER,
  type TargetCapabilityIssuesV1,
} from "../src/repair/target-capability.ts";
import {
  API_BASE,
  type createHostedAutonomyRequest,
  LISTING_PAGE_SIZE,
  MAX_COMPARE_RESPONSE_BYTES,
  MAX_LISTING_PAGES,
  MAX_RESPONSE_BYTES,
} from "./hosted-autonomy-github-listing.ts";
import type {
  HostedAppIssueV1,
  HostedBaseRepairIssuesV1,
  HostedFollowUpIssuesV1,
  HostedIssueListingItemV1,
  HostedIssueOriginV1,
} from "./hosted-autonomy-types.ts";

/** GitHub's `created_at` wire format: UTC, whole or fractional seconds. */
const CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The first line of an issue body (LF or CRLF); null and absent are empty. */
export function issueFirstLine(body: unknown): string | null {
  if (body === null || body === undefined) return "";
  if (typeof body !== "string") return null;
  return body.split(/\r?\n/, 1)[0] ?? "";
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * One issue or pull request item bound to exactly `repositoryUrl`, or null
 * when any identity field is missing or malformed.
 */
export function parseIssueItem(
  raw: unknown,
  repositoryUrl: string,
): HostedIssueListingItemV1 | null {
  const item = record(raw);
  if (item === null) return null;
  const number = item["number"];
  const login = record(item["user"])?.["login"];
  const created = item["created_at"];
  const firstLine = issueFirstLine(item["body"]);
  if (
    typeof number !== "number" || !Number.isSafeInteger(number) ||
    number <= 0 || item["repository_url"] !== repositoryUrl ||
    typeof login !== "string" || login.length === 0 ||
    typeof created !== "string" || !CREATED_AT.test(created) ||
    firstLine === null
  ) return null;
  const createdAt = Date.parse(created);
  if (!Number.isSafeInteger(createdAt)) return null;
  const title = item["title"];
  const association = item["author_association"];
  const state = item["state"];
  return {
    number,
    author: login,
    createdAt,
    pullRequest: item["pull_request"] !== undefined &&
      item["pull_request"] !== null,
    firstLine,
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof association === "string" && association.length > 0
      ? { authorAssociation: association }
      : {}),
    ...(state === "open" || state === "closed" ? { state } : {}),
  };
}

/** Pages are read at the ordinary 100-item size. */
export const FOLLOW_UP_LISTING_PAGE_SIZE = LISTING_PAGE_SIZE;

/** Bounded issue and comment access over the launcher's existing GitHub transport. */
export function hostedIssueThreads(
  repository: RepositoryIdentityV1,
  token: string,
  transport: typeof fetch,
) {
  const path = `${repository.owner}/${repository.name}/issues`;
  const { request } = githubAgentJobsMutationApi(token, transport);
  async function json(response: Response, expected: number, limit: number) {
    if (response.status !== expected) {
      await response.body?.cancel();
      throw new Error("GitHub issue request failed");
    }
    const bytes = await readBoundedBody(response, limit);
    if (!bytes) throw new Error("GitHub issue response exceeded its bound");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as unknown;
  }
  return {
    async *list(suffix: string, filters: Record<string, string> = {}) {
      const query = new URLSearchParams({
        ...filters,
        per_page: String(LISTING_PAGE_SIZE),
      });
      for (let page = 1; page <= 8; page++) {
        query.set("page", String(page));
        const response = await request(path + suffix + "?" + query);
        const rows = await json(response, 200, MAX_COMPARE_RESPONSE_BYTES);
        if (!Array.isArray(rows) || rows.length > LISTING_PAGE_SIZE) {
          throw new Error("GitHub issue listing is invalid");
        }
        yield* rows as unknown[];
        const link = response.headers.get("link");
        // GitHub can explicitly end a full last page. Without Link, a full
        // page alone does not prove coverage. Never follow a supplied URL.
        if (
          !link?.includes('rel="next"') &&
          (link || rows.length < LISTING_PAGE_SIZE)
        ) return;
      }
      throw new Error("GitHub issue listing exceeded its page bound");
    },
    async json(
      method: "GET" | "POST" | "PATCH",
      suffix: string,
      body?: Record<string, unknown>,
    ) {
      return await json(
        await request(path + suffix, method, body),
        method === "POST" ? 201 : 200,
        MAX_RESPONSE_BYTES,
      );
    },
  };
}

export function createHostedFollowUpIssues(
  request: ReturnType<typeof createHostedAutonomyRequest>,
  repository: RepositoryIdentityV1,
): HostedFollowUpIssuesV1 {
  const scope = `${repository.owner}/${repository.name}`;
  const repositoryUrl = `${API_BASE}/repos/${scope}`;
  return {
    async listCreatedSince(input: { sinceMs: number; maxPages: number }) {
      if (
        !Number.isSafeInteger(input.sinceMs) ||
        !Number.isSafeInteger(input.maxPages) || input.maxPages < 1
      ) return null;
      const items: HostedIssueListingItemV1[] = [];
      const seen = new Set<number>();
      let previous = Number.POSITIVE_INFINITY;
      for (let page = 1; page <= input.maxPages; page++) {
        // Issue bodies make a page large; the compare bound keeps it finite.
        const raw = await request(
          "GET",
          `/repos/${scope}/issues?state=all&sort=created&direction=desc&per_page=${FOLLOW_UP_LISTING_PAGE_SIZE}&page=${page}`,
          undefined,
          MAX_COMPARE_RESPONSE_BYTES,
        );
        if (!Array.isArray(raw) || raw.length > FOLLOW_UP_LISTING_PAGE_SIZE) {
          return null;
        }
        for (const entry of raw) {
          const item = parseIssueItem(entry, repositoryUrl);
          // A malformed item, a repeat (the pages shifted under a new issue)
          // or an out-of-order creation instant is not one stable listing.
          if (
            item === null || seen.has(item.number) ||
            item.createdAt > previous
          ) return null;
          seen.add(item.number);
          previous = item.createdAt;
          items.push(item);
        }
        if (
          raw.length < FOLLOW_UP_LISTING_PAGE_SIZE || previous < input.sinceMs
        ) return items;
      }
      // The prefix is still proven down to its oldest item. The caller uses
      // that item as the horizon and refuses only candidates older than it.
      return items;
    },
    async readIssueOrigin(number: number): Promise<HostedIssueOriginV1 | null> {
      if (!Number.isSafeInteger(number) || number <= 0) return null;
      const raw = await request("GET", `/repos/${scope}/issues/${number}`);
      const item = parseIssueItem(raw, repositoryUrl);
      if (item === null || item.number !== number || item.pullRequest) {
        return null;
      }
      return { number, author: item.author, firstLine: item.firstLine };
    },
    async create(input: {
      title: string;
      body: string;
      labels?: readonly string[];
    }) {
      const raw = await request("POST", `/repos/${scope}/issues`, {
        title: input.title,
        body: input.body,
        ...(input.labels === undefined ? {} : { labels: input.labels }),
      });
      const item = parseIssueItem(raw, repositoryUrl);
      const created = record(raw);
      const labels = created?.["labels"];
      const returnedLabels = Array.isArray(labels)
        ? labels.flatMap((label) =>
          typeof label === "object" && label !== null &&
            typeof (label as Record<string, unknown>)["name"] === "string"
            ? [(label as Record<string, unknown>)["name"] as string]
            : []
        )
        : [];
      if (
        item === null || created === null || item.pullRequest ||
        item.author !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR ||
        created["title"] !== input.title || created["body"] !== input.body ||
        (input.labels !== undefined &&
          input.labels.some((label) => !returnedLabels.includes(label)))
      ) return null;
      return item.number;
    },
  };
}

/** Pages of the App-created listing one base-repair read may take. */
export const BASE_REPAIR_LISTING_MAX_PAGES = MAX_LISTING_PAGES;

/**
 * The base-repair issue capability (`ops/hosted-autonomy-base-repair.ts`):
 * the complete listing of every issue and pull request the sentinel App
 * created here, open or closed, oldest first (a new item lands on the last
 * page, so earlier pages do not shift under it; `"over_bound"` past its
 * bound), the follow-up pass's created-since listing without the `creator`
 * filter (the daily brake), and a label-free create.
 */
export function createHostedBaseRepairIssues(
  request: ReturnType<typeof createHostedAutonomyRequest>,
  repository: RepositoryIdentityV1,
): HostedBaseRepairIssuesV1 {
  const scope = `${repository.owner}/${repository.name}`;
  const repositoryUrl = `${API_BASE}/repos/${scope}`;
  const creator = encodeURIComponent(HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR);
  const followUps = createHostedFollowUpIssues(request, repository);
  return {
    async listAppAuthored() {
      const items: HostedAppIssueV1[] = [];
      const seen = new Set<number>();
      for (let page = 1; page <= BASE_REPAIR_LISTING_MAX_PAGES; page++) {
        const raw = await request(
          "GET",
          `/repos/${scope}/issues?creator=${creator}&state=all&sort=created&direction=asc&per_page=${LISTING_PAGE_SIZE}&page=${page}`,
          undefined,
          MAX_COMPARE_RESPONSE_BYTES,
        );
        if (!Array.isArray(raw) || raw.length > LISTING_PAGE_SIZE) return null;
        for (const entry of raw) {
          const item = parseIssueItem(entry, repositoryUrl);
          const state = record(entry)?.["state"];
          const title = record(entry)?.["title"];
          // A malformed item, another creator (the filter was not applied)
          // or a repeat (the pages shifted) is not one complete listing.
          if (
            item === null || typeof title !== "string" ||
            item.author !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR ||
            seen.has(item.number) || (state !== "open" && state !== "closed")
          ) return null;
          seen.add(item.number);
          items.push({
            number: item.number,
            state,
            pullRequest: item.pullRequest,
            firstLine: item.firstLine,
            title,
            createdAt: item.createdAt,
          });
        }
        if (raw.length < LISTING_PAGE_SIZE) return items;
      }
      // A full last page at the bound proves nothing about the rest: the
      // App holds more items here than the listing reads, a condition no
      // retry clears, answered apart from a read fault.
      return "over_bound";
    },
    listCreatedSince: (input) => followUps.listCreatedSince(input),
    create: (input) => followUps.create(input),
  };
}

/**
 * One complete bounded listing of the OPEN issues the sentinel App created
 * in `repository`, oldest first, answering the lowest issue whose body is
 * the skip marker then `marker` on its first two lines. A malformed,
 * repeated or foreign item, or a full page at the bound, proves nothing.
 */
export async function findOpenMarkedIssue(
  request: ReturnType<typeof createHostedAutonomyRequest>,
  repository: RepositoryIdentityV1,
  marker: string,
): Promise<{ number: number | null } | null> {
  const scope = `${repository.owner}/${repository.name}`;
  const repositoryUrl = `${API_BASE}/repos/${scope}`;
  const creator = encodeURIComponent(HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR);
  const seen = new Set<number>();
  let found: number | null = null;
  for (let page = 1; page <= MAX_LISTING_PAGES; page++) {
    const raw = await request(
      "GET",
      `/repos/${scope}/issues?creator=${creator}&state=open&sort=created&direction=asc&per_page=${LISTING_PAGE_SIZE}&page=${page}`,
      undefined,
      MAX_COMPARE_RESPONSE_BYTES,
    );
    if (!Array.isArray(raw) || raw.length > LISTING_PAGE_SIZE) return null;
    for (const entry of raw) {
      const item = parseIssueItem(entry, repositoryUrl);
      const body = record(entry)?.["body"];
      if (
        item === null || seen.has(item.number) ||
        item.author !== HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR
      ) return null;
      seen.add(item.number);
      if (item.pullRequest || typeof body !== "string") continue;
      if (
        hasIssueMarker(body, marker) && (found === null || item.number < found)
      ) found = item.number;
    }
    if (raw.length < LISTING_PAGE_SIZE) return { number: found };
  }
  // A full last page at the bound proves nothing about the rest.
  return null;
}

/** The body's first line is the skip marker and its second is `marker`. */
export function hasIssueMarker(body: string, marker: string): boolean {
  const lines = body.split(/\r?\n/, 2);
  return lines[0]?.trim() === SENTINEL_SKIP_MARKER &&
    lines[1]?.trim() === marker;
}

/**
 * The owner-action capability issues (`hosted-autonomy-target-capability.ts`):
 * one complete bounded listing of the OPEN issues the sentinel App created
 * here, to find an existing capability issue by its second-line marker (so a
 * failed state write never produces a duplicate), the follow-up create
 * without a label, and one edit of title and body. An edit is confirmed only
 * when GitHub answers with this repository's App-created issue echoing the
 * exact text; nothing here changes Sentinel state.
 */
export function createHostedCapabilityIssues(
  request: ReturnType<typeof createHostedAutonomyRequest>,
  repository: RepositoryIdentityV1,
): TargetCapabilityIssuesV1 {
  const scope = `${repository.owner}/${repository.name}`;
  const repositoryUrl = `${API_BASE}/repos/${scope}`;
  const followUps = createHostedFollowUpIssues(request, repository);
  return {
    findExisting: () =>
      findOpenMarkedIssue(request, repository, TARGET_CAPABILITY_ISSUE_MARKER),
    create: (input) => followUps.create(input),
    async update(number, input) {
      if (!Number.isSafeInteger(number) || number <= 0) return false;
      const raw = await request("PATCH", `/repos/${scope}/issues/${number}`, {
        title: input.title,
        body: input.body,
      });
      const item = parseIssueItem(raw, repositoryUrl);
      const updated = record(raw);
      return item !== null && updated !== null && item.number === number &&
        !item.pullRequest &&
        item.author === HOSTED_AUTONOMY_TRUSTED_APP_AUTHOR &&
        updated["title"] === input.title && updated["body"] === input.body;
    },
  };
}
