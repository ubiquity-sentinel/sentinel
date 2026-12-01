import { isProvenPrivateRepositoryV1 } from "../contracts/hosted-controller-deployment.ts";
import type { PrivateGateRepositoryV1 } from "../contracts/private-gate.ts";
import {
  createDeadline,
  DEFAULT_HTTP_DEADLINE_MS,
  type FetchLikeV1,
  fromFetch,
  headerMap,
  type HttpRequestV1,
  type HttpResponseV1,
  type HttpTransportV1,
} from "./http.ts";

export const PRIVATE_GATE_API = "https://api.github.com";
const API_VERSION = "2026-03-10";
const PER_PAGE = 100;

export type PrivateGateReadReason =
  | "github_unavailable"
  | "incomplete_listing"
  | "repository_mismatch"
  | "workflow_mismatch"
  | "workflow_not_qualified"
  | "commit_mismatch"
  | "default_tip_changed"
  | "ref_mismatch"
  | "run_mismatch"
  | "job_mismatch"
  | "comment_mismatch"
  | "pull_changed";

export interface PrivateGateReadOptions {
  fetch?: FetchLikeV1;
  http?: HttpTransportV1;
  tokenFor: (
    repository: PrivateGateRepositoryV1,
  ) => string | Promise<string>;
}

/** Never carries a response body, a raw exception, a signed URL or credentials. */
export class PrivateGateReadError extends Error {
  constructor(readonly reason: PrivateGateReadReason) {
    super(reason);
    this.name = "PrivateGateReadError";
  }
}

/** Raised only by a local transport guard before it calls the HTTP provider. */
export class PrivateGateHttpNotSent extends Error {
  constructor(
    readonly reason:
      | "private gate GitHub request deferred"
      | "private gate deadline elapsed"
      | "private gate write deadline elapsed"
      | "private gate verify transport is read-only",
  ) {
    super(reason);
    this.name = "PrivateGateHttpNotSent";
  }
}

export function gateFailure(reason: PrivateGateReadReason): never {
  throw new PrivateGateReadError(reason);
}

export function gateObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function gatePositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function gatePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function sameGateRepository(
  value: unknown,
  expected: PrivateGateRepositoryV1,
  shape: "complete" | "nested" = "nested",
): boolean {
  const row = gateObject(value);
  return row.id === expected.id && isProvenPrivateRepositoryV1(row, shape) &&
    typeof row.full_name === "string" &&
    row.full_name.toLowerCase() === expected.fullName.toLowerCase();
}

function requireAddress(repository: PrivateGateRepositoryV1): void {
  if (
    !gatePositiveId(repository.id) ||
    !gateRepositoryName(repository.fullName)
  ) gateFailure("repository_mismatch");
}

export function gateRepositoryName(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(value) &&
    !value.endsWith("/.") && !value.endsWith("/..");
}

function parseBody(response: HttpResponseV1): unknown {
  try {
    return JSON.parse(response.bodyText);
  } catch {
    return gateFailure("github_unavailable");
  }
}

export class PrivateGateRepoRead {
  readonly root: string;

  constructor(
    readonly repository: PrivateGateRepositoryV1,
    private readonly http: HttpTransportV1,
    private readonly token: string,
  ) {
    this.root = `/repos/${gatePath(repository.fullName)}`;
  }

  async request(
    method: HttpRequestV1["method"],
    pathname: string,
    body?: Record<string, unknown>,
    redirect: "error" | "manual" = "error",
  ): Promise<HttpResponseV1> {
    const headers = headerMap({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "x-github-api-version": API_VERSION,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    });
    try {
      return await this.http({
        method,
        url: PRIVATE_GATE_API + this.root + pathname,
        headers,
        body: body === undefined ? null : JSON.stringify(body),
        redirect,
      });
    } catch (error) {
      if (error instanceof PrivateGateHttpNotSent) throw error;
      return gateFailure("github_unavailable");
    }
  }

  async json(
    pathname: string,
    method: "GET" | "PATCH" | "POST" = "GET",
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await this.request(method, pathname, body);
    if (response.status !== (method === "POST" ? 201 : 200)) {
      gateFailure("github_unavailable");
    }
    return parseBody(response);
  }

  responseJson(response: HttpResponseV1): unknown {
    return parseBody(response);
  }

  /**
   * GitHub's pagination signals coverage. Construct every URL from the same
   * resource and filters so the next-link header never chooses an auth target.
   */
  async pages(
    pathname: string,
    key?: "workflow_runs" | "jobs",
    filters: Record<string, string> = {},
  ): Promise<unknown[]> {
    const rows: unknown[] = [];
    let total: number | null = null;
    for (let page = 1;; page++) {
      const query = new URLSearchParams({
        ...filters,
        per_page: String(PER_PAGE),
        page: String(page),
      });
      const response = await this.request("GET", `${pathname}?${query}`);
      if (response.status !== 200) gateFailure("github_unavailable");
      const body = parseBody(response);
      const listing = gateObject(body);
      const items: unknown = key === undefined ? body : listing[key];
      if (!Array.isArray(items) || items.length > PER_PAGE) {
        gateFailure("incomplete_listing");
      }
      if (key !== undefined) {
        const count = listing.total_count;
        if (
          typeof count !== "number" || !Number.isSafeInteger(count) ||
          count < 0 || (total !== null && count !== total)
        ) gateFailure("incomplete_listing");
        total = count;
      }
      const next = /;\s*rel="next"/.test(response.headers.get("link") ?? "");
      rows.push(...items);
      if (
        total !== null &&
        (rows.length > total || (next && rows.length === total))
      ) {
        gateFailure("incomplete_listing");
      }
      if (!next && (rows.length === total || items.length < PER_PAGE)) {
        if (total !== null && rows.length !== total) {
          gateFailure("incomplete_listing");
        }
        return rows;
      }
      if (items.length === 0) gateFailure("incomplete_listing");
    }
  }
}

export function privateGateRead(options: PrivateGateReadOptions) {
  const http = options.http ?? fromFetch(options.fetch ?? globalThis.fetch);

  async function open(
    repository: PrivateGateRepositoryV1,
  ): Promise<PrivateGateRepoRead> {
    requireAddress(repository);
    const deadline = createDeadline(DEFAULT_HTTP_DEADLINE_MS);
    let token: string;
    try {
      token = await deadline.race(
        Promise.resolve().then(() => options.tokenFor(repository)),
      );
    } catch {
      return gateFailure("github_unavailable");
    } finally {
      deadline.dispose();
    }
    if (typeof token !== "string" || !token.trim() || /[\r\n]/.test(token)) {
      return gateFailure("github_unavailable");
    }
    const scope = new PrivateGateRepoRead(repository, http, token);
    const row = gateObject(await scope.json(""));
    if (!sameGateRepository(row, repository, "complete")) {
      gateFailure("repository_mismatch");
    }
    return scope;
  }

  return { open, http };
}
