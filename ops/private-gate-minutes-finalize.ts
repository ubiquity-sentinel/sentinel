import { type GitSha, isGitSha } from "../src/contracts/brands.ts";
import type { PortResultV1, StateReadView } from "../src/contracts/ports.ts";
import type {
  PrivateGateBaseBindingV1,
  PrivateGateEnrollmentV1,
  PrivateGateReceiptV1,
  PrivateGateRepositoryV1,
  PrivateGateStateV1,
} from "../src/contracts/private-gate.ts";
import type { WorkRecordV1 } from "../src/contracts/work-record.ts";
import { sameGateRepository } from "../src/github/private-gate-read.ts";
import { SENTINEL_APP_SLUG } from "../src/host/hosted-app-grant.ts";
import {
  emitPrivateGateMinutesSummary,
  type PrivateGateCycleMinutesInputV1,
} from "./private-gate-minutes-summary.ts";
import {
  gateMinutesObject,
  type OpenPrivateGateMinutesV1,
} from "./private-gate-minutes.ts";

const START_HEAD_OUTPUT = "privateGateStartHead";
export const PRIVATE_GATE_START_HEAD_ENV = "SENTINEL_PRIVATE_GATE_START_HEAD";

export async function writePrivateGateStartHead(
  output: string | null,
  head: string | null,
): Promise<void> {
  if (!output || !isGitSha(head)) return;
  try {
    await Deno.writeTextFile(output, `${START_HEAD_OUTPUT}=${head}\n`, {
      append: true,
      create: false,
    });
  } catch {
    // The start head is only a reporting input.
  }
}

type ReadTarget = (
  target: PrivateGateRepositoryV1,
) => Promise<{ json(path: string): Promise<unknown> }>;

/** Authenticate the App's exact landing, using GitHub metadata and Git objects. */
export async function verifyPrivateGateLanding(
  readTarget: ReadTarget,
  receipt: PrivateGateReceiptV1,
  expectedLanding?: GitSha,
): Promise<boolean> {
  const { target, base, head, baseRef, headRef, pullNumber, tree } =
    receipt.request.binding;
  const scope = await readTarget(target);
  const pull = gateMinutesObject(await scope.json(`/pulls/${pullNumber}`));
  if (pull.number !== pullNumber || pull.merged !== true) return false;
  const merger = gateMinutesObject(pull.merged_by);
  const pullHead = gateMinutesObject(pull.head);
  const pullBase = gateMinutesObject(pull.base);
  const mergeSha = pull.merge_commit_sha;
  if (
    merger.login !== `${SENTINEL_APP_SLUG}[bot]` || pullHead.sha !== head ||
    pullHead.ref !== headRef || pullBase.ref !== baseRef ||
    !sameGateRepository(pullHead.repo, target) ||
    !sameGateRepository(pullBase.repo, target) || !isGitSha(mergeSha) ||
    (expectedLanding !== undefined && mergeSha !== expectedLanding)
  ) return false;
  const commit = gateMinutesObject(
    await scope.json(`/git/commits/${mergeSha}`),
  );
  const parents = commit.parents;
  return commit.sha === mergeSha && Array.isArray(parents) &&
    parents.length === 2 &&
    gateMinutesObject(parents[0]).sha === base &&
    gateMinutesObject(parents[1]).sha === head &&
    gateMinutesObject(commit.tree).sha === tree;
}

export async function verifyLandingWithoutGateReceipt(
  readTarget: ReadTarget,
  target: PrivateGateRepositoryV1,
  work: WorkRecordV1,
): Promise<boolean> {
  const { pr, branch, head: reviewedHead } = work.target;
  if (pr === null || branch === null || reviewedHead === null) return false;
  const scope = await readTarget(target);
  const pull = gateMinutesObject(await scope.json(`/pulls/${pr}`));
  const head = gateMinutesObject(pull.head);
  const base = gateMinutesObject(pull.base);
  const revision = pull.merge_commit_sha;
  if (
    pull.number !== pr || pull.merged !== true || !isGitSha(revision) ||
    !isGitSha(head.sha) || head.ref !== branch ||
    !sameGateRepository(head.repo, target) ||
    !sameGateRepository(base.repo, target)
  ) return false;
  if (head.sha === reviewedHead) return true;

  // The ordinary human completion keeps the reviewed head and records the
  // actual landing under its immutable merge identity.
  const actor = gateMinutesObject(pull.merged_by).login;
  if (
    typeof actor !== "string" || actor.length === 0 ||
    actor.toLowerCase() === `${SENTINEL_APP_SLUG}[bot]`
  ) return false;
  const { humanMergeProvenanceRef } = await import(
    "../src/repair/human-merge.ts"
  );
  const provenance = humanMergeProvenanceRef(pr, head.sha, revision, actor);
  if (
    !work.evidence.some(({ kind, ref }) =>
      kind === provenance.kind && ref === provenance.ref
    )
  ) {
    return false;
  }
  const commit = gateMinutesObject(
    await scope.json(`/git/commits/${revision}`),
  );
  return commit.sha === revision;
}

export interface PrivateGateFinalizeMinutesV1 {
  startHead: GitSha;
  state: Pick<StateReadView, "readRepair" | "readRepairAt">;
  enrollments: readonly PrivateGateEnrollmentV1[];
  listForRepair(
    targetId: number,
    workId: string,
  ): Promise<PortResultV1<readonly PrivateGateStateV1[]>>;
  listAttributionForRepair?(targetId: number, workId: string): Promise<
    PortResultV1<readonly PrivateGateStateV1<PrivateGateBaseBindingV1>[]>
  >;
  verifyLanding(
    receipt: PrivateGateReceiptV1,
    mergeSha: GitSha,
  ): Promise<boolean>;
  verifyUncreditedLanding?(
    target: PrivateGateRepositoryV1,
    work: WorkRecordV1,
  ): Promise<boolean>;
}

interface FinalizedGateMinutesInput
  extends Omit<PrivateGateCycleMinutesInputV1, "open"> {
  incompleteDeliveries: boolean;
  incompleteRequests: boolean;
  landedWithoutReceipt?: number;
  incompleteAttribution?: boolean;
}

function receiptMatches(
  receipt: PrivateGateReceiptV1 | null,
  work: WorkRecordV1,
  target: PrivateGateRepositoryV1,
): receipt is PrivateGateReceiptV1 {
  if (receipt === null || receipt.outcome !== "passed") return false;
  const binding = receipt.request.binding;
  return binding.workId === work.id && binding.target.id === target.id &&
    binding.target.fullName === target.fullName &&
    binding.pullNumber === work.target.pr &&
    binding.head === work.target.head &&
    binding.base === work.target.base &&
    binding.headRef === work.target.branch &&
    binding.issueNumber === work.related.issueNumber;
}

/** Attribute only authoritative repair state changes from this cycle. */
export async function readFinalizedPrivateGateMinutes(
  input: PrivateGateFinalizeMinutesV1,
): Promise<FinalizedGateMinutesInput> {
  const delivered: PrivateGateCycleMinutesInputV1["delivered"][number][] = [];
  const observedRequests: PrivateGateStateV1[] = [];
  const result: FinalizedGateMinutesInput = {
    delivered,
    observedRequests,
    incompleteDeliveries: false,
    incompleteRequests: false,
  };
  if (input.enrollments.length === 0) return result;
  const attribution: PrivateGateStateV1<PrivateGateBaseBindingV1>[] = [];
  if (input.listAttributionForRepair !== undefined) {
    result.attributionRequests = attribution;
  }
  const current = await input.state.readRepair();
  if (!current.ok || current.value.status !== "found") throw new Error();
  if (current.value.head === input.startHead) return result;
  const previous = await input.state.readRepairAt?.({
    commit: input.startHead,
    expectedHead: current.value.head,
  });
  if (
    !previous?.ok || previous.value.status !== "found" ||
    previous.value.head !== input.startHead ||
    current.value.snapshot.sequence <= previous.value.snapshot.sequence
  ) throw new Error();

  const before = new Map(
    previous.value.snapshot.work.map((work) => [work.id, work]),
  );
  const targets = new Map(
    input.enrollments.map(({ target }) => [target.fullName, target]),
  );
  for (const work of current.value.snapshot.work) {
    const old = before.get(work.id);
    const closing = work.nextStep === "done";
    if (
      old?.nextStep === "done" ||
      (old?.updatedAt === work.updatedAt && old?.nextStep === work.nextStep) ||
      work.source.kind !== "issue" || work.target.pr === null
    ) continue;
    const target = targets.get(
      `${work.repository.owner}/${work.repository.name}`.toLowerCase(),
    );
    if (target === undefined) continue;
    if (input.listAttributionForRepair !== undefined) {
      const bases = await input.listAttributionForRepair(target.id, work.id)
        .catch(() => null);
      if (!bases?.ok) {
        result.incompleteAttribution = true;
        result.incompleteDeliveries ||= closing;
      } else attribution.push(...bases.value);
    }
    const history = await input.listForRepair(target.id, work.id).catch(() =>
      null
    );
    if (!history?.ok) {
      result.incompleteRequests = true;
      result.incompleteDeliveries ||= closing;
      continue;
    }
    observedRequests.push(...history.value);
    if (!closing) continue;
    const receipts = history.value.flatMap(({ receipt, commentId, landing }) =>
      landing !== undefined && commentId !== null &&
        receiptMatches(receipt, work, target) &&
        landing.reference.requestKey === receipt.request.key &&
        landing.reference.runId === receipt.run.id &&
        landing.reference.attempt === receipt.run.attempt &&
        landing.workId === work.id && landing.pullNumber === work.target.pr &&
        landing.base === work.target.base &&
        landing.head === work.target.head &&
        landing.tree === receipt.request.binding.tree
        ? [{ receipt, mergeSha: landing.mergeSha }]
        : []
    );
    let verified = false;
    let unavailable = false;
    for (const { receipt, mergeSha } of receipts) {
      const landed = await input.verifyLanding(receipt, mergeSha).catch(() =>
        null
      );
      unavailable ||= landed === null;
      if (landed !== true) continue;
      delivered.push({
        receipt,
        readRequests: () => Promise.resolve(history.value),
      });
      verified = true;
      break;
    }
    if (
      !verified && input.verifyUncreditedLanding !== undefined && !unavailable
    ) {
      const uncredited = await input.verifyUncreditedLanding(target, work)
        .catch(() => null);
      if (uncredited === true) {
        result.landedWithoutReceipt = (result.landedWithoutReceipt ?? 0) + 1;
      }
      unavailable ||= uncredited === null;
    }
    result.incompleteDeliveries ||= !verified && unavailable;
  }
  return result;
}

export async function emitFinalizedPrivateGateMinutes(
  input: Omit<PrivateGateFinalizeMinutesV1, "startHead"> & {
    startHead: string | undefined;
    stepSummaryPath: string | undefined;
    open: OpenPrivateGateMinutesV1;
  },
): Promise<void> {
  if (!input.stepSummaryPath || input.enrollments.length === 0) return;
  let result: FinalizedGateMinutesInput;
  try {
    if (!isGitSha(input.startHead)) throw new Error();
    result = await readFinalizedPrivateGateMinutes({
      ...input,
      startHead: input.startHead,
    });
  } catch {
    result = {
      delivered: [],
      incompleteDeliveries: true,
      incompleteRequests: true,
    };
  }
  await emitPrivateGateMinutesSummary({ ...input, ...result });
}
