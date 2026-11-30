/** Real repair and review journals, real candidate Git objects, fake remote/model ports. */
import assert from "node:assert/strict";
import { deriveReservationId } from "../../src/budget/budget-rolling.ts";
import {
  asGitSha,
  asWorkItemId,
  type GitSha,
} from "../../src/contracts/brands.ts";
import { INACTIVE_CI_MINUTES } from "../../src/budget/ci-minutes.ts";
import { RollingStartBudget } from "../../src/budget/mod.ts";
import {
  type IssueCandidateBindingV1,
  issueCandidateKey,
  type IssueCandidateReviewPortV1,
} from "../../src/contracts/issue-candidate-review.ts";
import {
  type GitHubCheckV1,
  type GitHubPort,
  portError,
  portOk,
  type PrepareBaseRefreshRequestV1,
} from "../../src/contracts/ports.ts";
import {
  reviewTaskStatementDigest,
  type ReviewTaskStatementV1,
} from "../../src/contracts/review-receipt.ts";
import type { RepairStateSnapshotV1 } from "../../src/contracts/state-snapshots.ts";
import { CandidateReviewService } from "../../src/github/candidate-review-service.ts";
import { createIssueCandidateVerdictPublisher } from "../../src/github/candidate-verdict-publication.ts";
import { GitHubPrAssociationsClient } from "../../src/github/client-pr-associations.ts";
import { GitHubCodexReviewTransport } from "../../src/github/codex-review-transport.ts";
import type { HttpTransportV1 } from "../../src/github/http.ts";
import { DEFAULT_FINDING_CAP } from "../../src/github/port-contracts.ts";
import { parseReviewJournalBody } from "../../src/github/review-journal.ts";
import { GitReviewSnapshot } from "../../src/github/review-snapshot.ts";
import type { ReviewResultV1 } from "../../src/github/review-result-contracts.ts";
import {
  candidateBranch,
  candidatePreservationRef,
  implementationIntentKey,
} from "../../src/repair/keys.ts";
import { runRepairCycle } from "../../src/repair/loop.ts";
import { GitIssueCandidateReviewStore } from "../../src/state/issue-candidate-review-store.ts";
import { DenoGitRunner } from "../../src/state/state-git.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import {
  API,
  DurableReviewStore,
  jsonResponse,
  reviewJson,
} from "../github/codex-review-transport-helpers.ts";
import {
  FakeAuthProvider,
  FakeCooldownGate,
  issueWire,
  pullWire,
  REVIEWER,
} from "../github/helpers.ts";
import {
  gitRun,
  REPO,
  reservation,
  SHA1,
  SHA2,
  T0,
  workRecord,
} from "../state/helpers.ts";
import { check } from "./ci-first-rig.ts";
import { FakeGithub, repairConfigs } from "./helpers.ts";
import { makeRig, seededSnapshot } from "./loop-rig.ts";

const ISSUE_NUMBER = 41;
const TITLE = "Keep the displayed title consistent";
const BODY = "Read the committed title from the application.";
const TASK_ID = asWorkItemId("issue-review-first");
const IMPLEMENTATION = "a".repeat(64);
const BRANCH = candidateBranch(TASK_ID);
const REF = `refs/heads/${BRANCH}`;
const APP_PATH = "src/app.ts";

export type ReviewFirstVerdict =
  | "accepted"
  | "p0"
  | "unfulfilled"
  | "missing"
  | "already_satisfied";

function verdictFor(
  task: ReviewTaskStatementV1,
  verdict: ReviewFirstVerdict,
): ReviewResultV1 {
  return {
    verdict: verdict === "p0" ? "findings" : "clean",
    summary: "Reviewed the committed application title.",
    findings: verdict !== "p0" ? [] : [{
      priority: 0,
      title: "The program fails before rendering",
      body: "Restore the application entry path.",
      path: APP_PATH,
      lineStart: 1,
      lineEnd: 1,
    }],
    taskAcceptance: verdict === "missing" ? null : {
      issueNumber: task.issueNumber,
      taskDigest: task.digest,
      verdict: verdict === "unfulfilled"
        ? "not_fulfilled"
        : verdict === "already_satisfied"
        ? "already_satisfied_at_base"
        : "fulfilled",
      evidence: ["Read the committed application title."],
    },
  };
}

/** Amend observations directly to simulate an outage, CI transition or base race. */
interface ReviewFirstOptions {
  verdict?: ReviewFirstVerdict;
  candidateMessage?: string;
  laterVerdicts?: readonly ReviewFirstVerdict[];
  priorReviewRounds?: number;
  losePreservationAcknowledgement?: boolean;
  moveBaseBeforePublication?: boolean;
  startFromTask?: boolean;
  /** Old work may have a raw candidate SHA but no durable descriptor or PR. */
  legacyUnpreserved?: boolean;
  waitForNativeCompletion?:
    | Promise<void>
    | ((startIndex: number) => Promise<void> | undefined);
}

export async function reviewFirstRig(
  name: string,
  options: ReviewFirstOptions = {},
) {
  const verdicts = [
    options.verdict ?? "accepted",
    ...(options.laterVerdicts ?? []),
  ];
  const completionGate = options.waitForNativeCompletion;
  const events: string[] = [];
  const starts: {
    binding: IssueCandidateBindingV1;
    task: ReviewTaskStatementV1;
    diff: string;
    session: ScriptedCodexSession;
  }[] = [];
  const modelHeads: GitSha[] = [];
  const checks = new Map<GitSha, GitHubCheckV1[]>();
  const comments = new Map<number, { head: GitSha; resultId: string }>();
  const refreshes: PrepareBaseRefreshRequestV1[] = [];
  let losePreservation = options.losePreservationAcknowledgement === true;
  let baseTip: GitSha;
  let refreshed: GitSha;
  let commentReads = true;
  let commentPublication = true;
  const sourceIssue = { number: ISSUE_NUMBER, title: TITLE, body: BODY };
  const github = new FakeGithub({
    issues: [sourceIssue],
    openIssues: [],
    pushFailNext: false,
    candidateLifecycle: {
      async preserveCandidate({ candidate, publishedHead }) {
        events.push(`preserve:${candidate.head}`);
        assert.equal(
          await git(
            "merge-base",
            "--is-ancestor",
            candidate.base,
            candidate.head,
          ),
          "",
        );
        if (publishedHead !== null) {
          assert.equal(
            await git(
              "merge-base",
              "--is-ancestor",
              publishedHead,
              candidate.head,
            ),
            "",
          );
        }
        const previous = github.candidateRefs.get(candidate.ref);
        assert.ok(previous === undefined || previous === candidate.head);
        github.candidateRefs.set(candidate.ref, candidate.head);
        if (losePreservation) {
          losePreservation = false;
          return portError("unavailable", "lost preservation acknowledgement");
        }
        return portOk(undefined);
      },
      prepareBaseRefresh(request) {
        refreshes.push(request);
        events.push(`refresh:${request.expectedHead}`);
        return Promise.resolve(portOk(refreshed));
      },
    },
  });
  const rig = await makeRig(name, {
    summaries: false,
    githubPort: github,
    model: { heads: modelHeads, changedPaths: [APP_PATH] },
  });
  const target = `${rig.ctx.tmp}/target`;
  async function git(...args: string[]): Promise<string> {
    const result = await gitRun(target, args, rig.ctx.env);
    assert.ok(result.ok, result.stderr);
    return result.stdout.trim();
  }
  try {
    await Deno.mkdir(`${target}/src`, { recursive: true });
    await git("init", "-q", "-b", "development");
    await Deno.writeTextFile(`${target}/${APP_PATH}`, "Original title\n");
    await git("add", APP_PATH);
    await git("commit", "-qm", "base");
    const base = asGitSha(await git("rev-parse", "HEAD"));
    baseTip = base;
    await Deno.writeTextFile(
      `${target}/${APP_PATH}`,
      "First candidate title\n",
    );
    await git("commit", "-qam", options.candidateMessage ?? "worker candidate");
    const head = asGitSha(await git("rev-parse", "HEAD"));
    const tree = asGitSha(await git("rev-parse", "HEAD^{tree}"));
    await Deno.writeTextFile(`${target}/${APP_PATH}`, "Corrected title\n");
    await git("commit", "-qam", "worker correction");
    const corrected = asGitSha(await git("rev-parse", "HEAD"));
    const correctedTree = asGitSha(await git("rev-parse", "HEAD^{tree}"));
    if (options.startFromTask === true) modelHeads.push(head);
    modelHeads.push(corrected);
    await git("switch", "-qc", "new-base", base);
    await Deno.writeTextFile(
      `${target}/secondary.txt`,
      "Concurrent base change\n",
    );
    await git("add", "secondary.txt");
    await git("commit", "-qm", "base advancement");
    const movedBase = asGitSha(await git("rev-parse", "HEAD"));
    await git("switch", "-q", "--detach", head);
    await git("merge", "--no-ff", "-qm", "base refresh", movedBase);
    refreshed = asGitSha(await git("rev-parse", "HEAD"));
    const freshHead = refreshed;
    const refreshedTree = asGitSha(await git("rev-parse", "HEAD^{tree}"));

    const taskDigest = await reviewTaskStatementDigest({
      issueNumber: ISSUE_NUMBER,
      title: TITLE,
      body: BODY,
    });
    const store = new GitIssueCandidateReviewStore({
      remoteUrl: rig.ctx.remoteUrl,
      scratchDir: `${rig.ctx.tmp}/candidate-review`,
      runner: new DenoGitRunner(`${rig.ctx.tmp}/git-home`),
    });
    Object.assign(rig.store, { issueCandidateReviews: store });

    const change = new GitReviewSnapshot({
      repositoryDir: target,
      trustedPath: "/usr/local/bin:/usr/bin:/bin",
    });
    type CandidateReviewRequest = Parameters<
      IssueCandidateReviewPortV1["run"]
    >[0];
    const requests = new Map<string, CandidateReviewRequest>();
    const readCommitTree = async (sha: GitSha) =>
      portOk(asGitSha(await git("rev-parse", `${sha}^{tree}`)));
    const candidateClient = {
      readIssue: github.readIssue.bind(github),
      readCommitTree,
      readPullRequest: github.readPullRequest.bind(github),
    };
    let reviewCheckoutOwned = false;
    const acquireReviewCheckout = () => {
      if (reviewCheckoutOwned) return null;
      reviewCheckoutOwned = true;
      events.push("checkout:acquired");
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reviewCheckoutOwned = false;
        events.push("checkout:released");
      };
    };
    const service = new CandidateReviewService({
      repository: REPO,
      controllerRevision: SHA1,
      baseBranch: "development",
      ownerRunId: "fixture-controller-run",
      clock: rig.clock,
      state: rig.store,
      store,
      client: candidateClient,
      snapshot: change,
      ...(completionGate === undefined ? {} : {
        acquireReviewCheckout,
      }),
      reviewer: {
        async prepare(input) {
          const request = requests.get(input.requestId);
          assert.ok(request && input.task);
          const binding = request.intent.binding;
          assert.equal(input.snapshot.head, binding.head);
          assert.equal(input.snapshot.base, binding.base);
          assert.equal(await git("rev-parse", "HEAD"), binding.head);
          const diff = await git("diff", binding.base, binding.head);
          const session = new ScriptedCodexSession();
          session.plan = (scripted) => {
            const result = verdictFor(
              request.task,
              verdicts[starts.length] ?? "accepted",
            );
            starts.push({ binding, task: request.task, diff, session });
            const complete = () => {
              scripted.emit(
                "item/completed",
                agentMessage(
                  scripted.turnId,
                  `native-result-${request.intent.round}`,
                  JSON.stringify(result),
                ),
              );
              scripted.emit("turn/completed", turnCompleted(scripted.turnId));
            };
            const gate = typeof completionGate === "function"
              ? completionGate(starts.length - 1)
              : completionGate;
            if (gate === undefined) {
              complete();
            } else {
              void gate.then(complete, () => {
                scripted.emit(
                  "turn/completed",
                  turnCompleted(scripted.turnId, "failed"),
                );
              });
            }
          };
          const reviewer = makeReviewer(session, {
            sessionCwd: target,
            now: () => rig.clock.now(),
          });
          return await reviewer.prepare(input);
        },
      },
      async restoreCandidate({ taskId, base, head }) {
        const current = (await rig.snapshot()).work.find((work) =>
          work.id === taskId
        );
        const kept = current?.target.candidateState?.preserved;
        if (
          !kept || kept.base !== base ||
          github.candidateRefs.get(kept.ref) !== head
        ) {
          return portError("unavailable", "preserved head unavailable");
        }
        await git("switch", "-q", "--detach", head);
        events.push(`restore:${head}`);
        return portOk(undefined);
      },
    });
    const remoteReviews = new DurableReviewStore();
    const identity = {
      node_id: "TEST_REPOSITORY",
      name: REPO.name,
      owner: { login: REPO.owner },
    };
    const repoPath = `/repos/${REPO.owner}/${REPO.name}`;
    const http: HttpTransportV1 = async (request) => {
      const path = new URL(request.url).pathname;
      if (path === `${repoPath}/issues/${ISSUE_NUMBER}`) {
        return jsonResponse(200, issueWire(sourceIssue));
      }
      if (path.startsWith(`${repoPath}/git/commits/`)) {
        const sha = asGitSha(path.split("/").at(-1)!);
        const tree = await readCommitTree(sha);
        assert.ok(tree.ok);
        return jsonResponse(200, { sha, tree: { sha: tree.value } });
      }
      if (path === `${repoPath}/git/ref/heads/${BRANCH}`) {
        return jsonResponse(200, {
          ref: REF,
          object: { sha: github.candidateRefs.get(REF) },
        });
      }
      const suffix = path.slice(`${repoPath}/pulls/`.length);
      const [number, action, id, detail] = suffix.split("/");
      const pr = github.candidatePullRequests.get(Number(number));
      if (!path.startsWith(`${repoPath}/pulls/`) || !pr) {
        return jsonResponse(404, {});
      }
      if (action === undefined) {
        return jsonResponse(
          200,
          pullWire({
            number: pr.number,
            body: pr.body,
            node_id: "TEST_PULL",
            draft: false,
            state: pr.state === "open" ? "open" : "closed",
            merged: pr.state === "merged",
            merge_commit_sha: pr.mergeSha,
            head: { ref: pr.headRef, sha: pr.head, repo: identity },
            base: { ref: pr.baseRef, sha: pr.base, repo: identity },
            user: { login: REVIEWER, type: "Bot", node_id: "TEST_BOT" },
          }),
        );
      }
      if (action === "comments") return jsonResponse(200, []);
      if (action === "reviews" && !commentPublication) {
        return jsonResponse(503, {});
      }
      const observed = remoteReviews.reviews.get(Number(id));
      if (request.method === "GET" && observed?.state === "commented") {
        if (!commentReads) return jsonResponse(500, {});
        events.push(`comment-read:${observed.head}`);
      }
      const response = await remoteReviews.handle(request);
      if (
        request.method === "POST" && detail === "events" &&
        observed?.state === "commented"
      ) {
        observed.submittedAt = rig.clock.now();
        const journal = await parseReviewJournalBody(observed.body ?? "");
        assert.equal(journal.phase, "ready");
        if (journal.phase === "ready" && journal.execution !== null) {
          comments.set(observed.id, {
            head: observed.head,
            resultId: journal.execution.resultId,
          });
        }
        events.push(`comment:${observed.head}`);
        return jsonResponse(200, reviewJson(observed));
      }
      return response;
    };
    const client = new GitHubPrAssociationsClient({
      repository: REPO,
      apiBaseUrl: API,
      http,
      auth: new FakeAuthProvider(),
      cooldownGate: new FakeCooldownGate(),
      clock: rig.clock,
    }, null);
    const reviewService = new GitHubCodexReviewTransport({
      client,
      clock: rig.clock,
      repository: REPO,
      ownerRunId: "fixture-publisher-run",
      publisher: REVIEWER,
      snapshot: change,
      reviewer: {
        prepare: () =>
          Promise.resolve(portError("invalid", "unexpected second review")),
      },
    });
    const publish = createIssueCandidateVerdictPublisher({
      client,
      reviewService,
      repository: REPO,
      controllerRevision: SHA1,
      baseBranch: "development",
      trustedPrAuthor: REVIEWER,
      publisher: REVIEWER,
      findingCap: DEFAULT_FINDING_CAP,
      clock: rig.clock,
      store,
    });
    const review: IssueCandidateReviewPortV1 = {
      async run(input) {
        requests.set(input.intent.requestId, input);
        const ready = await service.run(input);
        if (ready.ok) {
          events.push(`ready:${input.intent.binding.head}`);
          if (
            starts.length === 1 && options.moveBaseBeforePublication === true
          ) baseTip = movedBase;
        }
        return ready;
      },
      publish,
      restore: service.restore.bind(service),
    };
    const githubPort: FakeGithub & GitHubPort = github;
    if (completionGate !== undefined) {
      review.acquireCheckout = () => {
        const acquired = service.acquireCheckout();
        if (!acquired.ok) return acquired;
        return portOk({
          submit: (input) => {
            requests.set(input.intent.requestId, input);
            events.push(`submit:${input.intent.binding.head}`);
            return acquired.value.submit(input);
          },
          [Symbol.dispose]: () => acquired.value[Symbol.dispose](),
        });
      };
      review.owns = service.owns.bind(service);
      review.nextCompletion = service.nextCompletion.bind(service);
      githubPort.onReviewCompletion = (listener) =>
        service.onCompletion((requestId) => {
          events.push(`completion:${requestId}`);
          listener(requestId);
        });
      github.drainReviews = async (input) => {
        github.drains.push(input);
        return portOk(await service.drain(input));
      };
    }
    const readRef = github.readRef.bind(github);
    const create = github.createPullRequest.bind(github);
    const push = github.pushHead.bind(github);
    Object.assign(github, {
      issueCandidateReview: review,
      publicationIdentity: REVIEWER,
      readCommitTree,
      readRef(ref: string) {
        if (ref === "refs/heads/development") {
          return Promise.resolve(portOk({ ref, sha: baseTip }));
        }
        return readRef(ref);
      },
      readChecks(head: GitSha) {
        events.push(`ci:${head}`);
        return Promise.resolve(
          portOk({ head, checks: checks.get(head) ?? [] }),
        );
      },
      async createPullRequest(request: Parameters<typeof create>[0]) {
        events.push(`create:${request.expectedHeadRef}`);
        const result = await create(request);
        if (result.ok && result.value.number !== null) {
          const pr = github.candidatePullRequests.get(result.value.number)!;
          github.candidatePullRequests.set(pr.number, {
            ...pr,
            author: REVIEWER,
            base: baseTip,
          });
          if (baseTip !== request.expectedBase) {
            return portError("conflict", "pull request base moved");
          }
        }
        return result;
      },
      pushHead(...args: Parameters<typeof push>) {
        events.push(`push:${args[1]}`);
        return push(...args);
      },
    });

    const operationKey = implementationIntentKey(IMPLEMENTATION);
    const ref = await candidatePreservationRef(REPO, TASK_ID, operationKey);
    const candidate = { operationKey, ref, base, head };
    const fromTask = options.startFromTask === true;
    const priorRounds = options.priorReviewRounds ?? 0;
    if (!fromTask && !options.legacyUnpreserved) {
      github.candidateRefs.set(ref, head);
    }
    const record = workRecord(TASK_ID, {
      source: { kind: "issue", id: String(ISSUE_NUMBER), revision: SHA1 },
      related: { incidentId: null, issueNumber: ISSUE_NUMBER },
      failingRevision: null,
      controller: { sha: SHA2 },
      target: {
        base,
        branch: fromTask ? null : BRANCH,
        checkpoint: null,
        head: fromTask ? null : head,
        pr: null,
        ...(fromTask || options.legacyUnpreserved ? {} : {
          candidateState: { publishedHead: null, preserved: candidate },
        }),
      },
      counters: {
        attempts: fromTask ? 0 : 1,
        retries: 0,
        reviewRounds: priorRounds,
      },
    });
    const produced = reservation(IMPLEMENTATION, {
      taskId: TASK_ID,
      head: base,
      outcome: "submitted",
      purpose: "implementation",
      createdAt: T0 - 1000,
      settledAt: T0 - 500,
    });
    const priorReviews = await Promise.all(
      Array.from({ length: priorRounds }, async (_, index) => {
        const identity = {
          repository: REPO,
          taskId: TASK_ID,
          head: base,
          attempt: index + 1,
          purpose: "review_request" as const,
        };
        const at = T0 - 8 * 24 * 60 * 60_000 + index * 1000;
        return reservation(await deriveReservationId(identity), {
          ...identity,
          outcome: "submitted",
          createdAt: at,
          settledAt: at + 500,
        });
      }),
    );
    const first = await rig.store.writeRepair(
      seededSnapshot([record], {
        reservations: fromTask ? priorReviews : [produced, ...priorReviews],
      }),
      null,
    );
    assert.ok(first.ok && first.value.status === "applied");
    const configs = repairConfigs({
      sessionBound: { maxDurationMs: 240_000, maxOutputChars: 200_000 },
    });
    const budget = new RollingStartBudget({
      clock: rig.clock,
      state: rig.store,
      configs,
    });
    const run = () =>
      runRepairCycle({
        clock: rig.clock,
        state: rig.store,
        configs,
        controllerSha: SHA1,
        github,
        githubCooldown: rig.githubCooldown,
        incidents: rig.incidents,
        replay: rig.replay,
        model: rig.model,
        budget,
        ciMinutes: INACTIVE_CI_MINUTES,
        issueReviewFirst: true,
      }, { deadline: rig.clock.now() + 60 * 60_000, stepLimit: 16 });
    const runPass = async () => {
      const outcome = await run();
      assert.ok(
        outcome.status === "idle" ||
          (outcome.status === "margin" &&
            outcome.detail ===
              "all eligible work is deferred (cooldown or run bounds)"),
        JSON.stringify(outcome),
      );
    };

    return {
      ...rig,
      github: githubPort,
      configs,
      budget,
      run,
      base,
      head,
      tree,
      corrected,
      correctedTree,
      movedBase,
      refreshed: freshHead,
      refreshedTree,
      taskDigest,
      taskId: TASK_ID,
      issueNumber: ISSUE_NUMBER,
      branch: BRANCH,
      ref: REF,
      events,
      starts,
      checks,
      comments,
      refreshes,
      acquireReviewCheckout,
      setCommentReads(value: boolean) {
        commentReads = value;
      },
      setCommentPublication(value: boolean) {
        commentPublication = value;
      },
      setTaskBody(body: string) {
        sourceIssue.body = body;
        return reviewTaskStatementDigest({
          issueNumber: sourceIssue.number,
          title: sourceIssue.title,
          body,
        });
      },
      runPass,
      async elapsed() {
        rig.clock.advance(30 * 60_000 + 1);
        await runPass();
      },
      checkNeverStarted(candidate: GitSha) {
        checks.set(candidate, [{
          ...check("validate", candidate, "failure"),
          neverStarted: true,
        }]);
      },
      async readyRow(binding: IssueCandidateBindingV1) {
        return await store.read(
          REPO,
          await issueCandidateKey(binding),
          "ready",
        );
      },
      async boundRow(binding: IssueCandidateBindingV1) {
        return await store.read(
          REPO,
          await issueCandidateKey(binding),
          "bound",
        );
      },
    };
  } catch (error) {
    await rig.ctx.cleanup();
    throw error;
  }
}

export function chargedReviews(snapshot: RepairStateSnapshotV1) {
  return snapshot.reservations.filter((reservation) =>
    reservation.purpose === "review_request" &&
    reservation.outcome === "submitted"
  );
}
