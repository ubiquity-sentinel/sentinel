/** Parse the protected deployment's opt-in once. Row selection only consults this map. */
import { isGitSha } from "./brands.ts";
import type { HostedControllerProfileV1 } from "./hosted-controller-deployment.ts";
import type {
  PrivateGateEnrollmentV1,
  PrivateGateRepositoryV1,
} from "./private-gate.ts";

export const PRIVATE_GATE_ENROLLMENT_VARIABLE =
  "SENTINEL_PRIVATE_GATE_ENROLLMENT";
export const PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR =
  "Invalid private gate enrollment document. Private target merges are on hold.";

/** Older workflow grants cannot expose enrollment to a newer controller. */
export function readPrivateGateEnrollmentEnvV1(): string | undefined {
  try {
    return Deno.env.get(PRIVATE_GATE_ENROLLMENT_VARIABLE);
  } catch (error) {
    if (
      error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied
    ) return undefined;
    throw error;
  }
}

export interface PrivateGateRegistryV1 {
  readonly enrollments: readonly PrivateGateEnrollmentV1[];
  readonly errors: readonly string[];
  readonly documentFault: boolean;
  lookup(
    repository: { owner: string; name: string },
  ): PrivateGateEnrollmentV1 | "invalid" | null;
}

const fullNamePattern = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
function object(input: unknown): Record<string, unknown> | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}
function repoName(value: unknown): string | null {
  return typeof value === "string" && fullNamePattern.test(value) &&
      !value.split("/").some((part) => part === "." || part === "..")
    ? value.toLowerCase()
    : null;
}
function repository(value: unknown): PrivateGateRepositoryV1 | null {
  const row = object(value);
  const fullName = repoName(row?.fullName);
  const id = row?.id;
  return fullName && typeof id === "number" && Number.isSafeInteger(id) &&
      id > 0
    ? { fullName, id }
    : null;
}
function strings(input: unknown): string[] | null {
  if (
    !Array.isArray(input) ||
    input.some((s) =>
      typeof s !== "string" || s.trim() !== s || !s ||
      [...s].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    )
  ) return null;
  return new Set(input).size === input.length ? [...input].sort() : null;
}
function parseTarget(
  raw: Record<string, unknown>,
  profile: HostedControllerProfileV1,
): PrivateGateEnrollmentV1 | null {
  const target = repository(raw.target);
  const gate = repository(raw.gate);
  const jobs = raw.expectedJobs === undefined
    ? undefined
    : strings(raw.expectedJobs);
  const paths = strings(raw.ciPaths);
  const { admission } = raw;
  if (
    !target || !gate || target.id === gate.id ||
    target.fullName === gate.fullName ||
    gate.fullName.split("/")[0] !== profile.deployment.owner.toLowerCase() ||
    [gate.fullName, target.fullName].includes(
      profile.repository.toLowerCase(),
    ) ||
    typeof raw.workflowPath !== "string" ||
    !/^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.ya?ml$/.test(
      raw.workflowPath,
    ) ||
    !isGitSha(raw.workflowBlob) || raw.event !== "workflow_dispatch" ||
    typeof raw.dispatchCoversPullRequest !== "boolean" ||
    (admission !== undefined && admission !== "open" &&
      admission !== "drain") ||
    jobs === null || jobs?.length === 0 || paths === null ||
    paths.some((p) =>
      p.startsWith("/") || p.includes("\\") ||
      p.split("/").some((v) => !v || v === "." || v === "..")
    )
  ) return null;
  return {
    target,
    gate,
    workflowPath: raw.workflowPath,
    workflowBlob: raw.workflowBlob,
    event: raw.event,
    dispatchCoversPullRequest: raw.dispatchCoversPullRequest,
    ...(admission === undefined ? {} : { admission }),
    ...(jobs === undefined ? {} : { expectedJobs: jobs }),
    ciPaths: paths,
  };
}

/** No private data is parsed or echoed by a public controller. */
export function readPrivateGateEnrollmentV1(
  profile: HostedControllerProfileV1,
  raw: string | null | undefined,
): PrivateGateRegistryV1 {
  const entries = new Map<string, PrivateGateEnrollmentV1>();
  const result = (
    errors: readonly string[] = [],
    documentFault = false,
  ): PrivateGateRegistryV1 => ({
    enrollments: documentFault ? [] : [...entries.values()],
    errors,
    documentFault,
    lookup: ({ owner, name }) =>
      documentFault
        ? "invalid"
        : entries.get(`${owner}/${name}`.toLowerCase()) ?? null,
  });
  if (!raw) return result();
  if (!profile.privateGate) {
    return result(["private gate enrollment refused on public controller"]);
  }
  const fault = () => result([PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR], true);
  let input: Record<string, unknown> | null;
  try {
    input = object(JSON.parse(raw));
  } catch {
    return fault();
  }
  if (input?.version !== 1 || !Array.isArray(input.targets)) return fault();

  const resources = new Set<string | number>();
  for (const item of input.targets) {
    const row = object(item);
    const enrollment = row && parseTarget(row, profile);
    if (!enrollment) return fault();
    for (const repo of [enrollment.target, enrollment.gate]) {
      if (resources.has(repo.fullName) || resources.has(repo.id)) {
        return fault();
      }
      resources.add(repo.fullName);
      resources.add(repo.id);
    }
    entries.set(enrollment.target.fullName, enrollment);
  }
  return result();
}
