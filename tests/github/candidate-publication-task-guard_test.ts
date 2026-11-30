import assert from "node:assert/strict";
import { reviewFirstRig } from "../repair/review-first-rig.ts";
import { REPO } from "../state/helpers.ts";
import {
  FakeCooldownGate,
  FakeGitExecutor,
  httpRespond,
  makePort,
  pullWire,
  refWire,
  REVIEWER,
  ScriptedHttpTransport,
} from "./helpers.ts";

type Rig = Awaited<ReturnType<typeof reviewFirstRig>>;

function observePush(rig: Rig, preflight: () => Promise<void>) {
  const git = new FakeGitExecutor();
  const cooldownGate = new FakeCooldownGate();
  const before = cooldownGate.beforeRequest.bind(cooldownGate);
  cooldownGate.beforeRequest = async (installation) => {
    const allowed = await before(installation);
    if (git.remoteReads.length > 0) await preflight();
    return allowed;
  };
  const { port } = makePort({ repository: REPO, git, cooldownGate });
  const written: string[] = [];
  const write = git.push.bind(git);
  git.push = (...args) => {
    written.push(rig.starts.at(-1)!.binding.taskDigest);
    return write(...args);
  };
  const publish = rig.github.pushHead.bind(rig.github);
  rig.github.pushHead = async (...args) => {
    const result = await port.pushHead(...args);
    return result.ok ? publish(...args) : result;
  };
  return written;
}

function observeCreate(rig: Rig, preflight: () => Promise<void>) {
  const http = new ScriptedHttpTransport([
    {
      ...httpRespond(
        "GET",
        `/git/ref/heads/${rig.branch}`,
        200,
        refWire(rig.head, rig.ref),
      ),
      repeat: true,
    },
    { ...httpRespond("GET", "/pulls?head=", 200, []), repeat: true },
    {
      ...httpRespond(
        "POST",
        `/repos/${REPO.owner}/${REPO.name}/pulls`,
        201,
        pullWire({
          number: 12,
          head: { ref: rig.branch, sha: rig.head },
          base: { ref: "development", sha: rig.base },
          user: { login: REVIEWER },
          body: `Resolves #${rig.issueNumber}`,
        }),
      ),
      repeat: true,
    },
  ]);
  const written: string[] = [];
  const { port } = makePort({
    repository: REPO,
    trustedPrAuthor: REVIEWER,
    http: async (request) => {
      if (request.method === "GET" && request.url.includes("/pulls?head=")) {
        await preflight();
      }
      if (request.method === "POST") {
        written.push(rig.starts.at(-1)!.binding.taskDigest);
      }
      return http.fetch(request);
    },
  });
  const publish = rig.github.createPullRequest.bind(rig.github);
  rig.github.createPullRequest = async (...args) => {
    const result = await port.createPullRequest(...args);
    return result.ok ? publish(...args) : result;
  };
  return written;
}

for (
  const [effect, observe] of [["push", observePush], [
    "PR POST",
    observeCreate,
  ]] as const
) {
  for (const change of [true, false]) {
    Deno.test(`candidate ${effect} ${change ? "refuses preflight task edit" : "with unchanged task succeeds"}`, async () => {
      const rig = await reviewFirstRig("candidate-publication-preflight");
      try {
        let reached = false;
        let edited: string | null = null;
        const written = observe(rig, async () => {
          if (reached) return;
          reached = true;
          if (change) {
            edited = await rig.setTaskBody(
              "Display the title in the account overview.",
            );
          }
        });
        await rig.runPass();
        assert.ok(reached, "reached the adapter's final preflight");
        if (change) {
          assert.ok(edited && edited !== rig.taskDigest);
          assert.ok(
            !written.includes(rig.taskDigest),
            "adapter published the old verdict",
          );
          if (rig.starts.length === 1) await rig.elapsed();
          assert.deepEqual(
            rig.starts.map(({ binding }) => binding.taskDigest),
            [rig.taskDigest, edited],
          );
        }
        assert.deepEqual(written, [edited ?? rig.taskDigest]);
        assert.equal(rig.github.candidatePullRequests.size, 1);
        const snapshot = await rig.snapshot();
        assert.equal(snapshot.work[0]?.intent, null);
        assert.equal(
          snapshot.reviews[0]?.taskAcceptance?.taskDigest,
          written[0],
        );
      } finally {
        await rig.ctx.cleanup();
      }
    });
  }
}
