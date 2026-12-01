import assert from "node:assert/strict";
import { createLocalRepositoryConfig } from "../../src/host/local-config.ts";
import {
  ownerLandingTouch,
  publicationProtectedPaths,
  sentinelNeverMerges,
} from "../../src/repair/owner-landing.ts";

const protectedPaths = [
  "ops/hosted-autonomy-private-gate-train.ts",
  "src/host/private-gate-observation.ts",
  "src/host/private-gate-settlement.ts",
];

Deno.test("enrolled landing authority changes require Sentinel owner landing", async (t) => {
  const configured = createLocalRepositoryConfig();
  const { repository } = configured;
  for (const path of protectedPaths) {
    await t.step(path, () => {
      assert.deepEqual(ownerLandingTouch(configured, [path], repository), {
        kind: "owner",
        paths: [path],
      });
      assert.equal(sentinelNeverMerges(configured, repository, [path]), true);
      assert(
        publicationProtectedPaths(configured.protectedPaths, repository, null)
          .includes(path),
      );
      assert(!configured.protectedPaths.includes(path));
    });
  }
});
