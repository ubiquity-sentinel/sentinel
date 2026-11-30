/** Native review sessions for the real progressive matrix consumer fixture. */
import assert from "node:assert/strict";
import { asGitSha, type GitSha } from "../../src/contracts/brands.ts";
import {
  issueCandidateKey,
  type IssueCandidateReviewPortV1,
  type IssueCandidateReviewStoreV1,
} from "../../src/contracts/issue-candidate-review.ts";
import {
  type Clock,
  portError,
  portOk,
  type StateReadView,
} from "../../src/contracts/ports.ts";
import type { RepositoryConfigV1 } from "../../src/contracts/repository-config.ts";
import { CandidateReviewService } from "../../src/github/candidate-review-service.ts";
import { reviewRecordId } from "../../src/github/review-normalize.ts";
import { GitReviewSnapshot } from "../../src/github/review-snapshot.ts";
import { reviewReceiptId } from "../../src/repair/keys.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import { completedReceipt } from "../repair/loop-review-fixtures.ts";
import type { FakeGithub } from "../repair/helpers.ts";
import { gitRun } from "../state/helpers.ts";

interface ReviewFixture {
  config: RepositoryConfigV1;
  state: StateReadView & {
    issueCandidateReviews?: IssueCandidateReviewStoreV1;
  };
  clock: Clock;
  controllerSha: GitSha;
  github: FakeGithub;
  source: string;
  checkout: string;
  custody: string;
  env: Record<string, string>;
  finish?: Promise<void>;
  onStart?: () => void;
  publish?: IssueCandidateReviewPortV1["publish"];
}

const fixtureMethods = new WeakMap<FakeGithub, {
  create: FakeGithub["createPullRequest"];
  preserve: FakeGithub["preserveCandidate"];
  createWrapper: FakeGithub["createPullRequest"];
  preserveWrapper: FakeGithub["preserveCandidate"];
}>();

export function matrixTargetReview(fixture: ReviewFixture) {
  const { clock, config, github, state, source, checkout, custody, env } =
    fixture;
  const store = state.issueCandidateReviews;
  assert.ok(
    store,
    "the real hosted repair state exposes candidate review storage",
  );
  const finish = fixture.finish ?? Promise.resolve();
  const starts: {
    requestId: string;
    head: GitSha;
    session: ScriptedCodexSession;
    paths: string[];
  }[] = [];
  const completions: string[] = [];
  const comments: { pr: number; head: GitSha }[] = [];
  const git = async (dir: string, ...args: string[]) => {
    const result = await gitRun(dir, args, env);
    assert.ok(result.ok, result.stderr);
    return result.stdout.trim();
  };
  const readCommitTree = async (head: GitSha) =>
    portOk(asGitSha(await git(custody, "rev-parse", `${head}^{tree}`)));
  let available = true;
  const service = new CandidateReviewService({
    repository: config.repository,
    baseBranch: config.baseBranch,
    controllerRevision: fixture.controllerSha,
    ownerRunId: "matrix-fixture-review-owner",
    clock,
    state,
    store,
    client: {
      readIssue: github.readIssue.bind(github),
      readPullRequest: github.readPullRequest.bind(github),
      readCommitTree,
    },
    snapshot: new GitReviewSnapshot({
      repositoryDir: checkout,
      trustedPath: env.PATH,
    }),
    acquireReviewCheckout() {
      if (!available) return null;
      available = false;
      return () => {
        available = true;
      };
    },
    async restoreCandidate({ taskId, head, base }) {
      const read = await state.readRepair();
      assert.ok(read.ok && read.value.status === "found");
      const record = read.value.snapshot.work.find((row) => row.id === taskId);
      const proof = record?.target.candidateState?.preserved;
      if (!proof || proof.head !== head || proof.base !== base) {
        return portError(
          "unavailable",
          "matrix fixture preservation does not match",
        );
      }
      await Deno.mkdir(checkout, { recursive: true });
      await git(checkout, "init", "-q");
      await git(checkout, "fetch", "-q", "--no-tags", custody, proof.ref);
      assert.equal(await git(checkout, "rev-parse", "FETCH_HEAD"), head);
      await git(checkout, "switch", "-q", "--detach", head);
      return portOk(undefined);
    },
    reviewer: {
      async prepare(request) {
        const { task, snapshot } = request;
        assert.ok(task);
        assert.equal(await git(checkout, "rev-parse", "HEAD"), snapshot.head);
        const paths = snapshot.files.map(({ path }) => path);
        assert.ok(paths.length > 0);
        const session = new ScriptedCodexSession();
        session.plan = (scripted) => {
          starts.push({
            requestId: request.requestId,
            head: snapshot.head,
            session,
            paths,
          });
          fixture.onStart?.();
          const result = {
            verdict: "clean",
            summary: "The candidate implements the admitted target task.",
            findings: [],
            taskAcceptance: {
              issueNumber: task.issueNumber,
              taskDigest: task.digest,
              verdict: "fulfilled",
              evidence: ["Read the exact committed candidate diff."],
            },
          };
          void finish.then(() => {
            scripted.emit(
              "item/completed",
              agentMessage(
                scripted.turnId,
                "verified-native-result",
                JSON.stringify(result),
              ),
            );
            scripted.emit("turn/completed", turnCompleted(scripted.turnId));
          });
        };
        return await makeReviewer(session, {
          sessionCwd: checkout,
          now: () => clock.now(),
        }).prepare(request);
      },
    },
  });
  const prior = fixtureMethods.get(github);
  const create = prior?.createWrapper === github.createPullRequest
    ? prior.create
    : github.createPullRequest.bind(github);
  const preserve = prior?.preserveWrapper === github.preserveCandidate
    ? prior.preserve
    : github.preserveCandidate.bind(github);
  const review: IssueCandidateReviewPortV1 = {
    run: service.run.bind(service),
    acquireCheckout: service.acquireCheckout.bind(service),
    owns: service.owns.bind(service),
    nextCompletion: service.nextCompletion.bind(service),
    restore: service.restore.bind(service),
    async publish(publication) {
      const { record, ready, operationKey } = publication;
      const number = record.target.pr;
      assert.ok(number !== null);
      const pull = await github.readPullRequest(number);
      assert.ok(pull.ok && pull.value?.state === "open");
      assert.equal(pull.value.head, ready.binding.head);
      assert.equal(pull.value.body, `Resolves #${ready.binding.issueNumber}`);
      const current = await store.read(
        config.repository,
        await issueCandidateKey(ready.binding),
        "ready",
      );
      assert.ok(current.ok);
      assert.deepEqual(current.value, ready);
      const result = fixture.publish
        ? await fixture.publish(publication)
        : portOk({
          reviewId: number,
          receipt: completedReceipt(
            number,
            ready.binding.head,
            ready.binding.base,
            {
              id: await reviewReceiptId(operationKey, ready.binding.head),
              requestId: reviewRecordId(operationKey),
              resultId: ready.execution.resultId,
              repository: config.repository,
              summary: ready.result.summary,
              taskAcceptance: ready.result.taskAcceptance,
              submittedAt: ready.requestedAt,
              completedAt: ready.completedAt,
              observedAt: clock.now(),
            },
          ),
        });
      if (result.ok) comments.push({ pr: number, head: ready.binding.head });
      return result;
    },
  };
  Object.assign(github, {
    issueCandidateReview: review,
    publicationIdentity: github.reviewerIdentity,
    readCommitTree,
    async preserveCandidate(request: Parameters<typeof preserve>[0]) {
      const { ref, head, base } = request.candidate;
      const permission = await preserve(request);
      if (!permission.ok) return permission;
      await git(source, "merge-base", "--is-ancestor", base, head);
      const prior = github.candidateRefs.get(ref);
      assert.ok(prior === undefined || prior === head);
      await Deno.mkdir(custody, { recursive: true });
      const metadata = await Promise.all(["HEAD", ".git"].map(async (entry) => {
        try {
          await Deno.stat(custody + "/" + entry);
          return true;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
          return false;
        }
      }));
      if (!metadata.some(Boolean)) {
        await git(custody, "init", "-q", "--bare");
      }
      const observed = await gitRun(custody, [
        "show-ref",
        "--verify",
        "--hash",
        ref,
      ], env);
      if (!observed.ok) {
        assert.ok(
          observed.code === 1 || observed.code === 128,
          observed.stderr,
        );
        await git(custody, "fetch", "-q", "--no-tags", source, head);
        await git(custody, "update-ref", ref, head, "0".repeat(40));
      } else {
        assert.equal(observed.stdout.trim(), head);
      }
      assert.equal(await git(custody, "rev-parse", ref), head);
      github.candidateRefs.set(ref, head);
      return permission;
    },
    async createPullRequest(request: Parameters<typeof create>[0]) {
      const result = await create(request);
      if (result.ok && result.value.number !== null) {
        const pull = github.candidatePullRequests.get(result.value.number);
        assert.ok(pull);
        github.candidatePullRequests.set(pull.number, {
          ...pull,
          author: github.reviewerIdentity,
        });
      }
      return result;
    },
    onReviewCompletion(listener: (key: string) => void) {
      return service.onCompletion((key) => {
        completions.push(key);
        listener(key);
      });
    },
    async drainReviews(request: Parameters<FakeGithub["drainReviews"]>[0]) {
      github.drains.push(request);
      return portOk(await service.drain(request));
    },
  });
  fixtureMethods.set(github, {
    create,
    preserve,
    createWrapper: github.createPullRequest,
    preserveWrapper: github.preserveCandidate,
  });
  return { service, starts, completions, comments };
}
