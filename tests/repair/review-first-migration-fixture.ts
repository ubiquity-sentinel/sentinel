import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import { asWorkItemId, type GitSha } from "../../src/contracts/brands.ts";
import type { IssueCandidateReviewPortV1 } from "../../src/contracts/issue-candidate-review.ts";
import {
  type GitHubPullRequestV1,
  portOk,
  type PortResultV1,
} from "../../src/contracts/ports.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import type {
  IncompleteOperationV1,
  WorkRecordV1,
} from "../../src/contracts/work-record.ts";
import { DurableGitHubCooldownGate } from "../../src/repair/github-cooldown.ts";
import {
  candidateBranch,
  candidatePreservationRef,
  implementationIntentKey,
  pullRequestIntentKey,
  pushIntentKey,
  reviewOperationKey,
} from "../../src/repair/keys.ts";
import { migrateReviewFirstRecord } from "../../src/repair/loop-review-first-migration.ts";
import type {
  LoopContextV1,
  RepairCycleDepsV1,
} from "../../src/repair/loop-types.ts";
import { REPO, SHA1, SHA2, SHA3, T0, workRecord } from "../state/helpers.ts";
import {
  FakeClock,
  FakeGithub,
  FakeIncidents,
  FakeModel,
  FakeReplay,
  MemoryState,
  repairConfigs,
} from "./helpers.ts";
import { exactOpenPr } from "./loop-candidate-fixtures.ts";
import { seededSnapshot } from "./loop-rig.ts";

export const TASK = asWorkItemId("issue-1");
export const BRANCH = candidateBranch(TASK);
export const PR = 7;
export const APP = "sentinel[bot]";
export const PRODUCER = "d".repeat(64);
export const EXISTING_EVIDENCE = {
  kind: "review_receipt" as const,
  ref: "artifact:review-receipt/historical",
};
export const CI_WAIT = {
  reason: "ci_pending",
  since: T0,
  until: T0 + 60_000,
} as const;
export const UNAVAILABLE = {
  reason: "unavailable",
  since: T0,
  until: T0 + 10_000,
} as const;

export function pull(overrides: Partial<GitHubPullRequestV1> = {}) {
  return {
    ...exactOpenPr(PR, SHA3, BRANCH),
    author: APP,
    body: "Resolves #1",
    ...overrides,
  };
}

export function intentFor(
  kind: "push" | "pull_request" | "review_request",
): IncompleteOperationV1 {
  return {
    kind,
    key: kind === "pull_request"
      ? pullRequestIntentKey(SHA3)
      : kind === "push"
      ? pushIntentKey(SHA3)
      : reviewOperationKey(PR, SHA3),
    startedAt: T0,
    branch: BRANCH,
    expectedHead: SHA3,
    observedBase: SHA1,
    pr: kind === "review_request" ? PR : null,
    requestId: kind === "review_request" ? "legacy-review-charge" : null,
    resultId: null,
  };
}

class MigrationGitHub extends FakeGithub {
  override readonly publicationIdentity = APP;
  readonly priorIssuePublicationIdentity = "github-actions[bot]";
  readonly restoreCalls: WorkRecordV1[] = [];
  readonly treeReads: GitSha[] = [];
  commitTree: (sha: GitSha) => Promise<PortResultV1<GitSha | null>> = () =>
    Promise.resolve(portOk(SHA2));
  restore: IssueCandidateReviewPortV1["restore"] = () =>
    Promise.resolve(portOk(undefined));
  readonly issueCandidateReview: IssueCandidateReviewPortV1 = {
    run: () => {
      throw new Error("migration cannot start a candidate review");
    },
    publish: () => {
      throw new Error("migration cannot publish any review");
    },
    restore: (record) => {
      this.restoreCalls.push(record);
      return this.restore(record);
    },
  };

  readUnfilteredIssue(number: number) {
    return this.readIssue(number);
  }

  readCommitTree(sha: GitSha): Promise<PortResultV1<GitSha | null>> {
    this.treeReads.push(sha);
    return this.commitTree(sha);
  }
}

export async function setup(
  options: {
    pull?: GitHubPullRequestV1 | null;
    pr?: number | null;
    intent?: IncompleteOperationV1;
    wait?: WorkRecordV1["wait"];
    step?: WorkRecordV1["nextStep"];
    blocker?: WorkRecordV1["blocker"];
    preserve?: boolean;
    descriptorless?: boolean;
    publishedHead?: GitSha | null;
    branch?: GitSha | null;
    baseTip?: GitSha;
    reservations?: RepairStateSnapshotV1["reservations"];
    reviews?: RepairStateSnapshotV1["reviews"];
    rounds?: number;
  } = {},
) {
  const operationKey = implementationIntentKey(PRODUCER);
  const ref = await candidatePreservationRef(REPO, TASK, operationKey);
  const record = workRecord(TASK, {
    source: { kind: "issue", id: "1", revision: SHA1 },
    target: {
      base: SHA1,
      branch: BRANCH,
      head: SHA3,
      checkpoint: null,
      pr: options.pr === undefined ? PR : options.pr,
      ...(options.preserve === false ? {} : {
        candidateState: {
          preserved: options.descriptorless === true
            ? null
            : { operationKey, base: SHA1, head: SHA3, ref },
          publishedHead: options.publishedHead === undefined
            ? SHA3
            : options.publishedHead,
        },
      }),
    },
    nextStep: options.step ?? "work",
    wait: options.wait === undefined ? CI_WAIT : options.wait,
    blocker: options.blocker ?? null,
    intent: options.intent ?? null,
    evidence: [EXISTING_EVIDENCE],
    counters: { attempts: 3, retries: 2, reviewRounds: options.rounds ?? 0 },
  });
  const github = new MigrationGitHub({
    baseSha: options.baseTip ?? SHA1,
    checks: [],
    candidateLifecycle: {
      pullRequests: options.pull === null ? [] : [options.pull ?? pull()],
      refs: {
        [`refs/heads/${BRANCH}`]: options.branch === undefined
          ? SHA3
          : options.branch,
        [ref]: SHA3,
      },
      prepareBaseRefresh: () => {
        throw new Error("migration never writes or prepares the refresh");
      },
    },
  });
  const state = new MemoryState();
  state.repairHead = SHA1;
  const clock = new FakeClock(T0 + 120_000);
  state.repair = seededSnapshot([record], {
    reservations: options.reservations ?? [],
    reviews: options.reviews ?? [],
  });
  const configs = repairConfigs({
    repository: REPO,
    sessionBound: { maxDurationMs: 240_000, maxOutputChars: 200_000 },
  });
  const model = new FakeModel();
  const deps: RepairCycleDepsV1 = {
    state,
    clock,
    github,
    controllerSha: SHA1,
    configs,
    model,
    incidents: new FakeIncidents({ summaries: [] }),
    replay: new FakeReplay(),
    budget: new RollingStartBudget({ clock, state, configs }),
    githubCooldown: new DurableGitHubCooldownGate({ state, clock }),
    ciMinutes: INACTIVE_CI_MINUTES,
  };
  const context = (): LoopContextV1 => ({
    snapshot: state.repair!,
    head: state.repairHead,
    executionBaseline: null,
    bounds: {
      modelCutoff: T0 + 4_000_000,
      runDeadline: T0 + 7_000_000,
    },
  });
  const current = () => state.repair!.work[0]!;
  return {
    record,
    ref,
    github,
    state,
    clock,
    deps,
    model,
    context,
    current,
    migrate: () => migrateReviewFirstRecord(deps, context(), current()),
  };
}
