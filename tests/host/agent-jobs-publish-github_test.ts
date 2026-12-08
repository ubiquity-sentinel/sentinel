/**
 * The on-demand publisher's target-visibility read: only a transient read
 * failure may be retried, and every refusal names the final HTTP status.
 */
import assert from "node:assert/strict";
import { HOSTED_CONTROLLER_PROFILE } from "../../src/contracts/hosted-controller-deployment.ts";
import {
  AgentJobPublicationRefusal,
  githubAgentJobsMutationApi,
} from "../../ops/agent-jobs-publish-github.ts";

const REPOSITORY = "ubiquity/ai.ubq.fi";

function mutationApi(
  fetchResponse: typeof fetch,
  sleeps: number[],
) {
  return githubAgentJobsMutationApi(
    "fixture-token",
    fetchResponse,
    HOSTED_CONTROLLER_PROFILE,
    (milliseconds) => {
      sleeps.push(milliseconds);
      return Promise.resolve();
    },
  );
}

function publicTarget() {
  return Response.json({
    full_name: REPOSITORY,
    private: false,
    visibility: "public",
  });
}

Deno.test("agent job target read retries network and transient HTTP failures then publishes", async () => {
  const responses = [
    new TypeError("connection reset"),
    new Response(null, { status: 429 }),
    Response.json(
      { message: "You have exceeded a secondary rate limit." },
      { status: 403 },
    ),
    publicTarget(),
  ];
  let reads = 0;
  const sleeps: number[] = [];
  const api = mutationApi((_input, options) => {
    assert.equal(options?.method, "GET");
    const next = responses[reads++];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }, sleeps);

  await api.assertTarget(REPOSITORY);

  assert.equal(reads, responses.length);
  assert.deepEqual(sleeps, [500, 1_000, 2_000]);
});

Deno.test("agent job target read refuses a persistent transient failure with its final status", async () => {
  let reads = 0;
  const sleeps: number[] = [];
  const api = mutationApi(() => {
    reads++;
    return Promise.resolve(new Response(null, { status: 503 }));
  }, sleeps);

  await assert.rejects(api.assertTarget(REPOSITORY), (error: unknown) => {
    assert.ok(error instanceof AgentJobPublicationRefusal);
    assert.match(error.message, /HTTP 503/);
    return true;
  });
  assert.equal(reads, 4);
  assert.deepEqual(sleeps, [500, 1_000, 2_000]);
});

Deno.test("agent job target read does not retry a definitive refusal", async (t) => {
  for (
    const [name, response, status] of [
      ["404", () => new Response(null, { status: 404 }), 404],
      [
        "private",
        () =>
          Response.json({
            full_name: REPOSITORY,
            private: true,
            visibility: "private",
          }),
        200,
      ],
      [
        "archived",
        () =>
          Response.json({
            full_name: REPOSITORY,
            private: false,
            visibility: "public",
            archived: true,
          }),
        200,
      ],
      [
        "mismatched name",
        () =>
          Response.json({
            full_name: "ubiquity/other",
            private: false,
            visibility: "public",
          }),
        200,
      ],
    ] as const
  ) {
    await t.step(name, async () => {
      let reads = 0;
      const sleeps: number[] = [];
      const api = mutationApi(() => {
        reads++;
        return Promise.resolve(response());
      }, sleeps);

      await assert.rejects(api.assertTarget(REPOSITORY), (error: unknown) => {
        assert.ok(error instanceof AgentJobPublicationRefusal);
        assert.match(error.message, new RegExp(`HTTP ${status}`));
        return true;
      });
      assert.equal(reads, 1);
      assert.deepEqual(sleeps, []);
    });
  }
});
