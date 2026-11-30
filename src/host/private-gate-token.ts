/** GitHub App credentials restricted to one enrolled gate repository. */
import type { HostedControllerProfileV1 } from "../contracts/hosted-controller-deployment.ts";
import type { PrivateGateEnrollmentV1 } from "../contracts/private-gate.ts";
import {
  createWebCryptoJwtSigner,
  DEFAULT_JWT_LIFETIME_MS,
  DEFAULT_JWT_SKEW_MS,
  DEFAULT_SIGN_DEADLINE_MS,
  type JwtSignerV1,
} from "../github/auth.ts";
import {
  createDeadline,
  fetchHttpTransport,
  headerMap,
  type HttpTransportV1,
} from "../github/http.ts";
import { SENTINEL_APP_ID } from "./hosted-app-grant.ts";

export const PRIVATE_GATE_TOKEN_FILE_ENV = "SENTINEL_PRIVATE_GATE_TOKEN_FILE";
export const PRIVATE_GATE_TOKEN_FILE_PREFIX = "sentinel-private-gate-";

export function readPrivateGateTokenFileV1(
  path: string | undefined | null,
): Readonly<Record<string, string>> | null {
  if (
    !path?.startsWith("/") ||
    !path.slice(path.lastIndexOf("/") + 1).startsWith(
      PRIVATE_GATE_TOKEN_FILE_PREFIX,
    )
  ) return null;
  try {
    const info = Deno.lstatSync(path);
    if (!info.isFile || info.mode === null || (info.mode & 0o077) !== 0) {
      return null;
    }
    const tokens = JSON.parse(Deno.readTextFileSync(path)) as unknown;
    if (
      tokens === null || typeof tokens !== "object" || Array.isArray(tokens) ||
      Object.entries(tokens).some(([id, token]) =>
        !/^[1-9]\d*$/.test(id) || !isPrivateGateToken(token)
      )
    ) return null;
    return tokens as Record<string, string>;
  } catch {
    return null;
  }
}

/** Keep same-job credentials in the protected consumer's memory after pickup. */
export function consumePrivateGateTokenFileV1(
  path: string | undefined | null,
): Readonly<Record<string, string>> | null {
  if (!path) return null;
  const tokens = readPrivateGateTokenFileV1(path);
  if (tokens === null) return null;
  try {
    Deno.removeSync(path);
    return tokens;
  } catch {
    return null;
  }
}

/** Billing, delivery verification, and gate production use separate grants. */
export type PrivateGateTokenModeV1 = "read" | "verify" | "write";

const permissionsByMode = {
  read: { actions: "read" },
  verify: { actions: "read", contents: "read" },
  write: { actions: "write", contents: "write", workflows: "write" },
} as const;

const api = "https://api.github.com";

/**
 * Mint on the deployment's existing installation with a numeric repository
 * restriction and the exact requested permissions. The token is usable only
 * after readback proves its entire repository scope and private visibility.
 */
export async function mintPrivateGateAppTokenV1(
  profile: HostedControllerProfileV1,
  enrollment: PrivateGateEnrollmentV1,
  privateKey: string | JwtSignerV1,
  mode: PrivateGateTokenModeV1,
  http: HttpTransportV1 = fetchHttpTransport(),
  now: () => number = Date.now,
): Promise<string | null> {
  const { gate, target } = enrollment;
  const installation = profile.selfInstallationId;
  const gateName = gate.fullName.toLowerCase();
  if (
    profile.role !== "private" || installation === null ||
    !gateName.startsWith(`${profile.selfTokenOwner.toLowerCase()}/`) ||
    gateName === profile.repository.toLowerCase() ||
    gateName === target.fullName.toLowerCase() || gate.id === target.id ||
    !Number.isSafeInteger(gate.id) || gate.id <= 0
  ) return null;

  try {
    const signer = typeof privateKey === "string"
      ? await createWebCryptoJwtSigner(privateKey)
      : { ok: true, value: privateKey } as const;
    if (!signer.ok) return null;
    const iat = Math.floor((now() - DEFAULT_JWT_SKEW_MS) / 1000);
    const deadline = createDeadline(DEFAULT_SIGN_DEADLINE_MS);
    const jwt = await deadline.race(signer.value.signJwt({
      iat,
      exp: iat + DEFAULT_JWT_LIFETIME_MS / 1000,
      iss: String(SENTINEL_APP_ID),
    })).finally(() => deadline.dispose());
    if (!jwt.ok) return null;

    const permissions: Readonly<Record<string, "read" | "write">> =
      permissionsByMode[mode];
    const minted = await http({
      method: "POST",
      url: `${api}/app/installations/${installation}/access_tokens`,
      headers: tokenHeaders(jwt.value),
      body: JSON.stringify({ repository_ids: [gate.id], permissions }),
    });
    if (minted.status !== 201) return null;
    const grant = JSON.parse(minted.bodyText) as {
      token?: unknown;
      expires_at?: unknown;
      permissions?: Record<string, unknown>;
    };
    const token = grant?.token;
    if (
      !isPrivateGateToken(token) ||
      typeof grant.expires_at !== "string" ||
      !(Date.parse(grant.expires_at) > now()) || !grant.permissions ||
      !Object.entries(permissions).every(([name, scope]) =>
        grant.permissions?.[name] === scope
      ) ||
      Object.entries(grant.permissions).some(([name, scope]) =>
        name !== "metadata" ? permissions[name] !== scope : scope !== "read"
      )
    ) return null;

    const scope = await http({
      method: "GET",
      url: `${api}/installation/repositories?per_page=100`,
      headers: tokenHeaders(token),
      body: null,
    });
    if (scope.status !== 200 || scope.headers.has("link")) return null;
    const listing = JSON.parse(scope.bodyText) as {
      total_count?: unknown;
      repositories?: unknown;
    };
    if (
      listing?.total_count !== 1 || !Array.isArray(listing.repositories) ||
      listing.repositories.length !== 1
    ) return null;
    const repository = listing.repositories[0];
    return repository?.id === gate.id &&
        typeof repository.full_name === "string" &&
        repository.full_name.toLowerCase() === gate.fullName.toLowerCase() &&
        repository.private === true &&
        repository.visibility === "private"
      ? token
      : null;
  } catch {
    return null;
  }
}

function isPrivateGateToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

function tokenHeaders(token: string): ReadonlyMap<string, string> {
  return headerMap({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "sentinel-private-gate",
    "x-github-api-version": "2022-11-28",
  });
}
