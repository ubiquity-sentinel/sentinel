/** Protected composition of one enrolled target's native gate capability. */
import { type GitSha, isGitSha } from "../contracts/brands.ts";
import {
  type HostedControllerProfileV1,
  PRIVATE_GATE_ENROLLMENT_VARIABLE,
  type PrivateGateRegistryV1,
  readPrivateGateEnrollmentV1,
} from "../contracts/hosted-controller-deployment.ts";
import {
  type Clock,
  type GitHubCheckV1,
  type GitHubCooldownGateV1,
  portError,
  portOk,
  type PortResultV1,
} from "../contracts/ports.ts";
import type {
  PrivateGateDeliveryPortV1,
  PrivateGateGitV1,
  PrivateGateLandedCommentV1,
  PrivateGateReceiptV1,
  PrivateGateRepositoryV1,
  PrivateGateSettlementInputV1,
  PrivateGateStoreV1,
  PrivateGateSubjectV1,
} from "../contracts/private-gate.ts";
import { checkReviewTaskStatement } from "../contracts/review-task-acceptance.ts";
import type { RepositoryIdentityV1 } from "../contracts/shared.ts";
import { GitHubApiClient } from "../github/client.ts";
import {
  headerMap,
  type HttpRequestV1,
  type HttpTransportV1,
} from "../github/http.ts";
import { closingIssueNumber } from "../github/port-merge-policy.ts";
import {
  PrivateGateHttpNotSent,
  sameGateRepository,
} from "../github/private-gate-read.ts";
import { createPrivateGateRestV1 } from "../github/private-gate-rest.ts";
import { classifyGitHubRateLimit } from "../github/rate-limit.ts";
import { parseIssueWire, parsePullWire } from "../github/wire.ts";
import { issueAuthorAdmitted } from "../repair/issue-admission.ts";
import { OPERATION_MARGIN_MS } from "../repair/loop-bounds.ts";
import type { GitRunnerV1 } from "../state/mod.ts";
import { recordPrivateGateLanding } from "../state/private-gate-landing.ts";
import { GitPrivateGateStore } from "../state/private-gate-store.ts";
import { SENTINEL_APP_ID, SENTINEL_APP_SLUG } from "./hosted-app-grant.ts";
import { isLocalRepairIssue } from "./local-github.ts";
import { createPrivateGateController } from "./private-gate-controller.ts";
import {
  createPrivateGateCommentPublisher,
  publishPrivateGateTargetComment,
  savedPrivateGateLandedVerdict,
} from "./private-gate-controller-comment.ts";
import {
  consumePrivateGateTokenFileV1,
  PRIVATE_GATE_TOKEN_FILE_ENV,
} from "./private-gate-token.ts";

const api = "https://api.github.com";
const appAuthor = {
  id: 319834869,
  login: `${SENTINEL_APP_SLUG}[bot]`,
  appId: SENTINEL_APP_ID,
};

export interface PrivateGateTargetV1 {
  delivery: PrivateGateDeliveryPortV1;
  readChecks(head: GitSha): Promise<GitHubCheckV1[] | null>;
}

export interface PrivateGateHostV1 {
  claimsTarget(repository: RepositoryIdentityV1): boolean;
  forTarget(
    repository: RepositoryIdentityV1,
    targetToken: string | undefined,
  ): PrivateGateTargetV1 | undefined;
}

interface PrivateGateHostOptionsV1 {
  profile: HostedControllerProfileV1;
  registry: PrivateGateRegistryV1;
  mode: "advance" | "maintenance" | "verify";
  reportCommentFailure?: (pullNumber: number) => void;
  gateToken(id: number): string | undefined;
  clock: Clock;
  pass: { id: string; startedAt: number };
  deadline: number;
  cooldownGate: GitHubCooldownGateV1;
  http: HttpTransportV1;
  scratch: string;
  trustedPath?: string;
  targetInstallationId?: number;
  stateRunner: GitRunnerV1;
  store?: PrivateGateStoreV1;
}

/** An older launcher may omit both settings; no gate credential is read here. */
export function readPrivateGateHostSettingsV1(
  profile: HostedControllerProfileV1,
  read: (name: string) => string | null | undefined,
): Pick<PrivateGateHostOptionsV1, "profile" | "registry" | "gateToken"> {
  const optional = (name: string) => {
    try {
      return read(name);
    } catch {
      return undefined;
    }
  };
  const registry = readPrivateGateEnrollmentV1(
    profile,
    optional(PRIVATE_GATE_ENROLLMENT_VARIABLE),
  );
  for (const error of registry.errors) console.warn(error);
  const tokens = profile.privateGate &&
      registry.enrollments.some((entry) => entry.dispatchCoversPullRequest)
    ? consumePrivateGateTokenFileV1(optional(PRIVATE_GATE_TOKEN_FILE_ENV))
    : null;
  return { profile, registry, gateToken: (id) => tokens?.[String(id)] };
}

/** Unenrolled ports stay absent; enrolled ports hold on missing authority. */
export function createPrivateGateHostV1(
  input: PrivateGateHostOptionsV1,
): PrivateGateHostV1 {
  const journalFor = (remainingMs: () => number): PrivateGateStoreV1 =>
    input.store ?? new GitPrivateGateStore({
      scratchDir: `${input.scratch}/private-gate`,
      remoteUrl: `https://github.com/${input.profile.repository}.git`,
      runner: input.stateRunner,
      remainingMs,
    });
  const remainingTo = (deadline: number) =>
    Math.min(input.deadline, deadline) - input.clock.now();
  const forTarget = (
    repository: RepositoryIdentityV1,
    targetToken: string | undefined,
  ): PrivateGateTargetV1 | undefined => {
    const installation = input.profile.selfInstallationId;
    if (!input.profile.privateGate) return undefined;
    const enrollment = input.registry.lookup(repository);
    if (enrollment === null) return undefined;
    if (enrollment === "invalid") {
      return held("private gate enrollment invalid");
    }
    const hold = (reason: string) =>
      held(
        reason,
        input.mode === "advance"
          ? async ({ deadline }) => {
            const journal = journalFor(() => remainingTo(deadline));
            if (journal.listPending === undefined) {
              return portError(
                "unavailable",
                "private gate journal settlement unavailable",
              );
            }
            const pending = await journal.listPending(enrollment.target.id);
            if (!pending.ok) return pending;
            return pending.value.keys.length === 0
              ? portOk([])
              : portError("unavailable", reason);
          }
          : undefined,
      );
    if (!enrollment.dispatchCoversPullRequest) {
      return hold("private gate dispatch coverage is unqualified");
    }
    if (!targetToken) return hold("private gate target credential unavailable");
    if (installation === null) {
      return hold("private gate installation unavailable");
    }
    const gateToken = input.gateToken(enrollment.gate.id);
    if (!gateToken || gateToken === targetToken) {
      return hold("private gate credential unavailable");
    }
    let sweepDeadline = input.deadline;
    const remainingMs = () => remainingTo(sweepDeadline);
    // Reserve time to record the result of a staged or attempted write within
    // the same absolute run and credential deadline.
    const writeRemainingMs = () => remainingMs() - OPERATION_MARGIN_MS;
    const journal = journalFor(remainingMs);
    const targetScope = input.targetInstallationId ?? repository.installationId;

    const boundedHttp = (request: HttpRequestV1, dispatch = false) => {
      const remaining = dispatch ? writeRemainingMs() : remainingMs();
      if (remaining <= 0) {
        throw new PrivateGateHttpNotSent(
          dispatch
            ? "private gate write deadline elapsed"
            : "private gate deadline elapsed",
        );
      }
      return input.http({
        ...request,
        deadlineMs: Math.min(request.deadlineMs ?? remaining, remaining),
      });
    };
    const scopedHttp = async (request: HttpRequestV1, dispatch = false) => {
      const authorization = request.headers.get("authorization");
      const scope = authorization === `Bearer ${targetToken}`
        ? targetScope
        : authorization === `Bearer ${gateToken}`
        ? installation
        : null;
      if (scope !== null) {
        const readiness = await Promise.resolve()
          .then(() => input.cooldownGate.beforeRequest(scope))
          .catch(() => null);
        if (!readiness?.ok) {
          throw new PrivateGateHttpNotSent(
            "private gate GitHub request deferred",
          );
        }
      }
      const result = await boundedHttp(request, dispatch);
      if (scope !== null) {
        const limit = await classifyGitHubRateLimit(result, input.clock.now());
        if (limit !== null) {
          await input.cooldownGate.recordRateLimit(scope, limit);
        }
      }
      return result;
    };
    const privateHttp = (request: HttpRequestV1, dispatch = false) => {
      if (input.mode !== "advance" && request.method !== "GET") {
        throw new PrivateGateHttpNotSent(
          "private gate verify transport is read-only",
        );
      }
      return scopedHttp(request, dispatch);
    };
    const tokenFor = (repo: PrivateGateRepositoryV1): string => {
      if (sameRepository(repo, enrollment.target)) return targetToken;
      if (sameRepository(repo, enrollment.gate)) return gateToken;
      throw new Error("private gate credential scope unavailable");
    };
    const readJson = async (repo: PrivateGateRepositoryV1, path: string) => {
      const response = await privateHttp({
        method: "GET",
        url: `${api}/repos/${repo.fullName}${path}`,
        body: null,
        headers: headerMap({
          accept: "application/vnd.github+json",
          authorization: `Bearer ${tokenFor(repo)}`,
          "user-agent": "sentinel-private-gate",
          "x-github-api-version": "2022-11-28",
        }),
      });
      return response.status === 200
        ? JSON.parse(response.bodyText) as unknown
        : null;
    };
    const client = new GitHubApiClient({
      repository: { ...repository, installationId: targetScope },
      apiBaseUrl: api,
      auth: {
        authorizationHeader: () =>
          Promise.resolve(portOk(`Bearer ${targetToken}`)),
      },
      cooldownGate: input.cooldownGate,
      clock: input.clock,
      http: boundedHttp,
    });
    // The workflow parser belongs to an opted-in gate operation. Keep its
    // dependency out of cold ordinary and matrix startup graphs.
    let gateGitModule:
      | Promise<typeof import("./private-gate-git.ts")>
      | undefined;
    const loadGateGit = (
      gitRemainingMs: () => number,
    ): Promise<PrivateGateGitV1> =>
      (gateGitModule ??= import("./private-gate-git.ts")).then(
        ({ createPrivateGateGitV1 }) =>
          createPrivateGateGitV1({
            readRepository: (repo) => readJson(repo, ""),
            targetToken: (repo) =>
              Promise.resolve(
                sameRepository(repo, enrollment.target) ? targetToken : null,
              ),
            gateToken: (repo) =>
              Promise.resolve(
                sameRepository(repo, enrollment.gate) ? gateToken : null,
              ),
            tempRoot: input.scratch,
            path: input.trustedPath,
            remainingMs: gitRemainingMs,
          }),
      );
    const validate = async (subject: PrivateGateSubjectV1) => {
      const current = await validatePrivateGateSubjectV1(
        enrollment.target,
        subject,
        (path) => readJson(enrollment.target, path),
      );
      return remainingMs() > 0
        ? current
        : portError("unavailable", "private gate deadline elapsed");
    };
    const remote = createPrivateGateRestV1({
      tokenFor,
      http: privateHttp,
      dispatchHttp: (request) => privateHttp(request, true),
      appAuthor,
    });
    const publish = createPrivateGateCommentPublisher(
      (receipt) =>
        input.mode === "maintenance"
          ? publishPrivateGateTargetComment(
            receipt,
            enrollment.target,
            appAuthor,
            targetToken,
            scopedHttp,
          )
          : remote.publishComment(receipt),
      input.reportCommentFailure,
    );
    const coordinator = createPrivateGateController({
      enrollment,
      store: journal,
      git: {
        prepare: async (...args) =>
          (await loadGateGit(remainingMs)).prepare(...args),
        stage: async (...args) =>
          writeRemainingMs() > 0
            ? (await loadGateGit(writeRemainingMs)).stage(...args)
            : portError("unavailable", "private gate write deadline elapsed"),
      },
      remote,
      publishComment: (receipt) => publish(receipt, "open"),
      clock: input.clock,
      pass: input.pass,
      validate,
    });
    return {
      delivery: {
        candidateOwner: (baseRef) => coordinator.candidateOwner(baseRef),
        evaluate: (subject, mode) =>
          coordinator.evaluate(
            subject,
            input.mode === "advance" ? mode : "verify",
          ),
        ...(input.mode === "advance"
          ? {
            settleTarget: async (options: PrivateGateSettlementInputV1) => {
              sweepDeadline = options.deadline;
              try {
                return await coordinator.settleTarget(options);
              } finally {
                sweepDeadline = input.deadline;
              }
            },
            settleCandidate: (subject: PrivateGateSubjectV1) =>
              coordinator.settleCandidate(subject),
          }
          : {}),
        evaluateBase: (subject, mode) =>
          coordinator.evaluateBase(
            subject,
            input.mode === "advance" ? mode : "verify",
          ),
        ...(input.mode === "maintenance"
          ? {
            publishVerdictComment: (receipt: PrivateGateReceiptV1) =>
              publish(receipt, "open"),
          }
          : {}),
        ...(input.mode === "verify" ? {} : {
          publishLandedComment: async (subject: PrivateGateLandedCommentV1) => {
            try {
              const receipt = await savedPrivateGateLandedVerdict(
                journal,
                enrollment.target.id,
                subject,
              );
              if (receipt !== null) await publish(receipt, "landed");
            } catch {
              // Proof of the ordinary landing is already durable.
            }
          },
        }),
        recordLanding: (landing, observation) =>
          recordPrivateGateLanding(
            journal,
            enrollment,
            landing,
            observation,
            input.mode === "verify"
              ? undefined
              : (receipt) => publish(receipt, "landed"),
          ),
      },
      readChecks: async (head) => {
        const read = await client.readChecks(head, undefined, {
          includeAllRuns: true,
        });
        return read.ok && read.value.head === head ? read.value.checks : null;
      },
    };
  };
  return {
    claimsTarget: (repository) =>
      input.profile.privateGate && input.registry.lookup(repository) !== null,
    forTarget,
  };
}

function held(
  reason: string,
  settleTarget?: PrivateGateDeliveryPortV1["settleTarget"],
): PrivateGateTargetV1 {
  return {
    delivery: {
      evaluate: () => Promise.resolve({ kind: "waiting", reason }),
      ...(settleTarget === undefined ? {} : { settleTarget }),
    },
    readChecks: () => Promise.resolve(null),
  };
}

function sameRepository(
  left: PrivateGateRepositoryV1,
  right: PrivateGateRepositoryV1,
): boolean {
  return left.id === right.id && left.fullName === right.fullName;
}

function object(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null;
}

function pullRepository(
  target: PrivateGateRepositoryV1,
  side: unknown,
): boolean {
  return sameGateRepository(object(side)?.repo, target);
}

function gitRefMatches(wire: unknown, ref: string, sha: GitSha): boolean {
  const branch = object(wire);
  const commit = object(branch?.object);
  return branch?.ref === `refs/heads/${ref}` && commit?.type === "commit" &&
    commit?.sha === sha;
}

/** Rebind a protected effect to the live App-owned PR, tip and issue digest. */
export async function validatePrivateGateSubjectV1(
  target: PrivateGateRepositoryV1,
  subject: PrivateGateSubjectV1,
  read: (path: string) => Promise<unknown>,
): Promise<PortResultV1<void>> {
  try {
    if (
      !isGitSha(subject.head) || !isGitSha(subject.base) ||
      [subject.baseRef, subject.headRef].some((ref) =>
        ref.split("/").some((part) => !part || part === "." || part === "..")
      ) ||
      !Number.isSafeInteger(subject.pullNumber) || subject.pullNumber <= 0 ||
      !Number.isSafeInteger(subject.issueNumber) || subject.issueNumber <= 0
    ) {
      return portError("invalid", "private gate source binding invalid");
    }
    const branchPath = (ref: string) =>
      `/git/ref/heads/${ref.split("/").map(encodeURIComponent).join("/")}`;
    const [pullWire, issueWire, baseTip, headTip] = await Promise.all([
      read(`/pulls/${subject.pullNumber}`),
      read(`/issues/${subject.issueNumber}`),
      read(branchPath(subject.baseRef)),
      read(branchPath(subject.headRef)),
    ]);
    const rawPull = object(pullWire);
    if (rawPull === null) {
      return portError("unavailable", "private gate pull unreadable");
    }
    const pull = parsePullWire(rawPull, "$privateGatePull");
    if (
      pull.number !== subject.pullNumber || pull.state !== "open" ||
      rawPull.draft !== false ||
      pull.head !== subject.head || pull.headRef !== subject.headRef ||
      pull.base !== subject.base || pull.baseRef !== subject.baseRef ||
      pull.author !== appAuthor.login ||
      closingIssueNumber(pull.body) !== subject.issueNumber ||
      object(rawPull.user)?.id !== appAuthor.id ||
      !pullRepository(target, rawPull.base) ||
      !pullRepository(target, rawPull.head)
    ) {
      return portError(
        "conflict",
        "private gate pull moved or is no longer open",
      );
    }
    if (!gitRefMatches(baseTip, subject.baseRef, subject.base)) {
      return portError("conflict", "private gate base moved or is unreadable");
    }
    if (!gitRefMatches(headTip, subject.headRef, subject.head)) {
      return portError("conflict", "private gate head moved or is unreadable");
    }
    const parsed = parseIssueWire(issueWire, "$privateGateIssue");
    if (
      parsed.kind !== "issue" || parsed.issue.number !== subject.issueNumber ||
      parsed.issue.state !== "open" || !issueAuthorAdmitted(parsed.issue) ||
      !isLocalRepairIssue(parsed.issue)
    ) {
      return portError(
        "conflict",
        "private gate source issue is no longer admitted",
      );
    }
    const { title, body } = parsed.issue;
    const task = await checkReviewTaskStatement({
      issueNumber: subject.issueNumber,
      title,
      body,
      digest: subject.taskDigest,
    });
    return task.ok
      ? portOk(undefined)
      : portError("conflict", "private gate task changed");
  } catch {
    return portError("unavailable", "private gate source binding unreadable");
  }
}
