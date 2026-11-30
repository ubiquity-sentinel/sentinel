import assert from "node:assert/strict";
import type { HostedAutonomyGitHubV1 } from "../../ops/hosted-autonomy-types.ts";
import { makeTrainWorld } from "./delivery-train-rig.ts";
import {
  BASE,
  FOREIGN_REPO,
  foreignPullFacts,
  foreignReceipt,
  foreignRecord,
  HEAD,
  MERGE,
} from "./hosted-autonomy-fixtures.ts";
import { makeRig, repairSnapshot, run } from "./hosted-autonomy-rig.ts";

const MEMBERS = [
  { file: "first.txt", content: "first\n" },
  { file: "second.txt", content: "second\n" },
];

function enrolled(surface: HostedAutonomyGitHubV1): HostedAutonomyGitHubV1 {
  return {
    ...surface,
    privateGate: {
      evaluate: () => {
        throw new Error(
          "an off-tip train member is not a current gate subject",
        );
      },
    },
  };
}

Deno.test("launcher excludes an enrolled repository from fresh trains and keeps peer delivery active", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "private-gate-new-train-" });
  const world = await makeTrainWorld(tmp, MEMBERS);
  const peer = { owner: "example-org", name: "peer-target", installationId: 8 };
  const peerRecord = foreignRecord({
    repository: peer,
    id: "issue-example-org-peer-target-120",
  });
  const peerReceipt = foreignReceipt({
    repository: peer,
    id: `review-receipt:${"a".repeat(64)}`,
  });
  const { rig, github } = await makeRig("private-gate-new-train", {
    repair: repairSnapshot(
      [...world.members.map((member) => member.record), peerRecord],
      [...world.members.map((member) => member.receipt), peerReceipt],
    ),
  });
  try {
    const pilotSurface = enrolled(world.surface(github));
    let peerMerges = 0;
    const peerSurface: HostedAutonomyGitHubV1 = {
      ...github,
      readBaseTip: () => Promise.resolve(BASE),
      readPull: () =>
        Promise.resolve(
          peerMerges > 0
            ? foreignPullFacts({
              parents: [BASE, HEAD],
              mergedBy: "ubiquity-sentinel[bot]",
            })
            : foreignPullFacts({
              state: "open",
              merged: false,
              mergeCommitSha: null,
            }),
        ),
      merge: () => {
        peerMerges++;
        return Promise.resolve({ merged: true, sha: MERGE });
      },
    };
    const result = await run(rig, undefined, {
      githubFor: (repository) =>
        repository.name === FOREIGN_REPO.name
          ? pilotSurface
          : repository.name === peer.name
          ? peerSurface
          : null,
      deliveryTrain: {
        journal: world.journal,
        composerFor: (repo) =>
          repo.name === FOREIGN_REPO.name
            ? world.trainDeps.composerFor(repo)
            : null,
      },
    });
    assert.equal(peerMerges, 1, result.actions.join("\n"));
    assert.deepEqual(world.merges, []);
    assert.equal((await world.ledger()).train, null);
    assert.deepEqual(await world.trainRefs(), []);
    assert.equal(world.ciReads.size, 0);
  } finally {
    await Deno.remove(rig.tmp, { recursive: true });
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("enrolled launcher retires resumed trains and books the exact applied prefix", async (t) => {
  for (
    const { alreadyLanded, dropsBinding, wrongTree = false } of [
      { alreadyLanded: false, dropsBinding: false },
      { alreadyLanded: true, dropsBinding: false },
      { alreadyLanded: false, dropsBinding: true },
      { alreadyLanded: true, dropsBinding: true },
      { alreadyLanded: true, dropsBinding: true, wrongTree: true },
    ]
  ) {
    await t.step(
      (alreadyLanded ? "applied pending merge" : "open pending merge") +
        (dropsBinding ? " with binding dropped after classification" : "") +
        (wrongTree ? " and a mismatching tree" : ""),
      async () => {
        const tmp = await Deno.makeTempDir({
          prefix: "private-gate-resumed-train-",
        });
        const world = await makeTrainWorld(tmp, MEMBERS);
        world.ci = () => "pending";
        const { rig, github } = await makeRig("private-gate-resumed-train", {
          repair: repairSnapshot(
            world.members.map((member) => member.record),
            world.members.map((member) => member.receipt),
          ),
        });
        try {
          const surface = world.surface(github);
          await run(rig, surface, { deliveryTrain: world.trainDeps });
          const read = await world.journal.read(FOREIGN_REPO);
          assert.ok(read?.ledger.train);
          assert.equal(read.ledger.train.phase, "published");
          assert.equal((await world.trainRefs()).length, 1);
          const journaled = await world.journal.write({
            repository: FOREIGN_REPO,
            expectedHead: read.head,
            ledger: {
              ...read.ledger,
              train: {
                ...read.ledger.train,
                phase: "merging",
                pendingMerge: 0,
              },
            },
          });
          assert.equal(journaled?.status, "applied");
          const first = world.members[0];
          const landing = alreadyLanded
            ? await surface.merge(first.pr, first.head)
            : null;
          world.ci = () => true;
          const retirement = enrolled(surface);
          let gatedLandings = 0;
          retirement.privateGate!.recordLanding = () => {
            gatedLandings++;
            throw new Error(
              "ordinary train settlement called the gated journal",
            );
          };
          if (wrongTree) {
            retirement.readCommitTree = (sha) =>
              sha === landing?.sha
                ? Promise.resolve(BASE)
                : surface.readCommitTree!(sha);
          }
          if (dropsBinding) {
            const gate = retirement.privateGate;
            let firstRead = true;
            Object.defineProperty(retirement, "privateGate", {
              get() {
                const bound = firstRead;
                firstRead = false;
                return bound ? gate : undefined;
              },
            });
            retirement.hasAllChecksGreen = (sha) =>
              world.members.some((member) => member.head === sha)
                ? Promise.resolve(false)
                : surface.hasAllChecksGreen!(sha);
          }
          const result = await run(rig, retirement, {
            deliveryTrain: world.trainDeps,
          });
          const settled = await world.ledger();
          assert.equal(settled.train, null);
          assert.deepEqual(await world.trainRefs(), []);
          assert.deepEqual(world.merges, alreadyLanded ? [first.pr] : []);
          assert.deepEqual(
            settled.landings.map((entry) => [entry.recordId, entry.revision]),
            alreadyLanded && !wrongTree ? [[first.id, landing?.sha]] : [],
          );
          assert.equal(gatedLandings, 0);
          assert.equal(
            result.actions.includes(
              `delivery:${first.id}:landed_without_gate_receipt`,
            ),
            alreadyLanded && !wrongTree,
            result.actions.join("\n"),
          );
          if (wrongTree) {
            assert(
              result.actions.some((line) => line.includes("merged_off_train")),
            );
            assert.deepEqual(rig.closed, []);
          }
        } finally {
          await Deno.remove(rig.tmp, { recursive: true });
          await Deno.remove(tmp, { recursive: true });
        }
      },
    );
  }
});
