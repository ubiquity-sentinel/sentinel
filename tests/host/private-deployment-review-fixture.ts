/** Real verdict publication over a target-local scripted App REST surface. */
import assert from "node:assert/strict";
import type { GitSha } from "../../src/contracts/brands.ts";
import type { IssueCandidateReviewStoreV1 } from "../../src/contracts/issue-candidate-review.ts";
import type { Clock } from "../../src/contracts/ports.ts";
import type { RepositoryConfigV1 } from "../../src/contracts/repository-config.ts";
import { createIssueCandidateVerdictPublisher } from "../../src/github/candidate-verdict-publication.ts";
import { GitHubPrAssociationsClient } from "../../src/github/client-pr-associations.ts";
import { GitHubCodexReviewTransport } from "../../src/github/codex-review-transport.ts";
import type { HttpTransportV1 } from "../../src/github/http.ts";
import { DEFAULT_FINDING_CAP } from "../../src/github/port-contracts.ts";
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
import { checked, type TargetGithub } from "./matrix-actions-fixtures.ts";

export function deploymentReviewFixture(options: {
  github: TargetGithub;
  config: RepositoryConfigV1;
  controllerSha: GitSha;
  clock: Clock;
  store: IssueCandidateReviewStoreV1;
  custody: string;
  env: Record<string, string>;
}) {
  const { github, config, clock, store, custody, env } = options;
  const repository = config.repository;
  const repoPath = `/repos/${repository.owner}/${repository.name}`;
  const repoIdentity = {
    node_id: `FIXTURE:${repository.owner}/${repository.name}`,
    name: repository.name,
    owner: { login: repository.owner },
  };
  assert.equal(github.reviewerIdentity, REVIEWER);
  const remote = new DurableReviewStore();
  const http: HttpTransportV1 = async (request) => {
    const path = new URL(request.url).pathname;
    assert.ok(path.startsWith(`${repoPath}/`), path);
    const endpoint = path.slice(repoPath.length);
    const pull = /^\/pulls\/(\d+)$/.exec(endpoint);
    const issue = /^\/issues\/(\d+)$/.exec(endpoint);
    const comments = /^\/pulls\/\d+\/comments$/.test(endpoint);
    const tree = /^\/git\/commits\/([a-f0-9]{40})$/.exec(endpoint);
    const ref = /^\/git\/ref\/(heads\/.+)$/.exec(endpoint);
    if (request.method === "GET" && pull !== null) {
      const read = await github.readPullRequest(Number(pull[1]));
      assert.ok(read.ok && read.value);
      const row = read.value;
      return jsonResponse(
        200,
        pullWire({
          number: row.number,
          title: row.title,
          body: row.body,
          node_id: `FIXTURE_PULL:${row.number}`,
          state: row.state === "open" ? "open" : "closed",
          draft: false,
          merged: row.state === "merged",
          head: { ref: row.headRef, sha: row.head, repo: repoIdentity },
          base: { ref: row.baseRef, sha: row.base, repo: repoIdentity },
          user: { login: row.author, type: "Bot", node_id: "FIXTURE_APP" },
        }),
      );
    }
    if (request.method === "GET" && issue !== null) {
      const read = await github.readIssue(Number(issue[1]));
      assert.ok(read.ok && read.value);
      return jsonResponse(
        200,
        issueWire({
          number: read.value.number,
          title: read.value.title,
          body: read.value.body,
          state: read.value.state,
        }),
      );
    }
    if (request.method === "GET" && comments) return jsonResponse(200, []);
    if (request.method === "GET" && tree !== null) {
      const sha = await checked(
        custody,
        ["rev-parse", `${tree[1]}^{tree}`],
        env,
      );
      return jsonResponse(200, { sha: tree[1], tree: { sha } });
    }
    if (request.method === "GET" && ref !== null) {
      const name = `refs/${decodeURIComponent(ref[1]!)}`;
      const read = await github.readRef(name);
      assert.ok(read.ok && read.value);
      return jsonResponse(200, { ref: name, object: { sha: read.value.sha } });
    }
    const response = await remote.handle(request);
    const event = /^\/pulls\/\d+\/reviews\/(\d+)\/events$/.exec(endpoint);
    if (request.method === "POST" && event !== null) {
      const review = remote.reviews.get(Number(event[1]));
      assert.ok(review && review.state === "commented");
      review.submittedAt = clock.now();
      return jsonResponse(200, reviewJson(review));
    }
    return response;
  };
  const client = new GitHubPrAssociationsClient({
    repository,
    apiBaseUrl: API,
    http,
    auth: new FakeAuthProvider(),
    cooldownGate: new FakeCooldownGate(),
    clock,
  }, null);
  const reviewService = new GitHubCodexReviewTransport({
    client,
    repository,
    publisher: REVIEWER,
    clock,
    ownerRunId: "fixture-app-publisher",
    snapshot: {
      capture: () => assert.fail("COMMENT publication cannot capture"),
    },
    reviewer: {
      prepare: () => assert.fail("COMMENT publication cannot infer"),
    },
  });
  return {
    remote,
    publish: createIssueCandidateVerdictPublisher({
      client,
      reviewService,
      repository,
      controllerRevision: options.controllerSha,
      baseBranch: config.baseBranch,
      trustedPrAuthor: REVIEWER,
      publisher: REVIEWER,
      findingCap: DEFAULT_FINDING_CAP,
      clock,
      store,
    }),
  };
}
