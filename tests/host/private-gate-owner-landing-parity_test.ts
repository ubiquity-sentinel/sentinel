import assert from "node:assert/strict";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import { HOSTED_CONTROLLER_DEPLOYMENTS } from "../../src/contracts/hosted-controller-deployment.ts";
import { createLocalRepositoryConfig } from "../../src/host/local-config.ts";
import {
  ownerLandingTouch,
  type OwnerLandingTouchV1,
  sentinelNeverMerges,
} from "../../src/repair/owner-landing.ts";

type Classification = [OwnerLandingTouchV1, boolean];
type OracleRow = string | [string, Classification, Classification?];
const ordinary: Classification = [{ kind: "none" }, false];

// Computed with the classifier and role identities at 02214e3b7f. The
// archived rows keep this test independent of history in shallow checkouts.
const digests = {
  public: "98bf21ee007490915a5587757c1a9b1dccfcbb20e092da1b283887b051ea1669",
  private: "a741bf7403c48ca19b1e72d4856cdfde180008afbcbfe47f4f94a3489438c138",
};

Deno.test("unenrolled owner landing and never-merge match the pinned tree in both profiles", async (t) => {
  const inventory = await Deno.readTextFile(
    new URL(
      "../fixtures/private-gate-owner-landing-oracle.txt",
      import.meta.url,
    ),
  );
  const rows = inventory.trimEnd().split("\n").map((line) =>
    JSON.parse(line) as OracleRow
  );
  const git = await new Deno.Command("git", {
    args: ["ls-files", "-z"],
  }).output();
  assert.equal(git.code, 0, new TextDecoder().decode(git.stderr));
  const surviving = new Set(new TextDecoder().decode(git.stdout).split("\0"));
  const config = createLocalRepositoryConfig();
  for (
    const { role, deployment: repository } of HOSTED_CONTROLLER_DEPLOYMENTS
  ) {
    await t.step(role, async () => {
      const archived = rows.map((row) => {
        if (typeof row === "string") return [row, ordinary] as const;
        const [path, publicResult, privateResult = ordinary] = row;
        return [
          path,
          role === "public" ? publicResult : privateResult,
        ] as const;
      });
      assert.equal(await canonicalStringifySha256(archived), digests[role]);
      const expected = archived.filter(([path]) => surviving.has(path));
      assert(expected.length > 0);
      const actual = expected.map(([path]) => [
        path,
        [
          ownerLandingTouch(config, [path], repository),
          sentinelNeverMerges(config, repository, [path]),
        ],
      ]);
      assert.equal(
        await canonicalStringifySha256(actual),
        expected.length === archived.length
          ? digests[role]
          : await canonicalStringifySha256(expected),
      );
    });
  }
});
