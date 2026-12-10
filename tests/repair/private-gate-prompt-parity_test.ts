import assert from "node:assert/strict";
import { asWorkItemId } from "../../src/contracts/brands.ts";
import type { RepositoryConfigV1 } from "../../src/contracts/repository-config.ts";
import { createLocalRepositoryConfig } from "../../src/host/local-config.ts";
import {
  modelTargetConfigV1,
  protectedPathsFor,
} from "../../src/host/local-model.ts";
import { createTargetConfigV1 } from "../../src/host/targets.ts";
import { CodexImplementationPort } from "../../src/repair/model-port.ts";
import { ownerLandingTouch } from "../../src/repair/owner-landing.ts";
import { REPO, SHA1, SHA3 } from "../state/helpers.ts";
import { CHECKOUT, FakeCodexSession } from "./model-port-helpers.ts";

const LITERAL =
  "Required CI checks failed on this candidate while the same checks passed on its base " +
  "[V1 classification tag only. Gate evidence follows.]\n" +
  "Preserve this native finding exactly.";
const AUTHORITY_PATH = "src/host/private-gate-token.ts";
const TEMPLATE = createLocalRepositoryConfig();
const SELF = TEMPLATE.repository;
const CONFIGS = [
  createTargetConfigV1(TEMPLATE, {
    ...SELF,
    slug: `${SELF.owner}/${SELF.name}`,
  }, "development"),
  createTargetConfigV1(TEMPLATE, {
    ...REPO,
    slug: "ubiquity/ai.ubq.fi",
  }, "development"),
  createTargetConfigV1(TEMPLATE, {
    owner: "fixture",
    name: "project",
    slug: "fixture/project",
  }, "main"),
];
const MODEL_CONFIGS = CONFIGS.map((config) =>
  modelTargetConfigV1(config, TEMPLATE)
);

async function promptFor(
  configs: readonly Pick<RepositoryConfigV1, "repository" | "protectedPaths">[],
  repository: RepositoryConfigV1["repository"],
): Promise<string> {
  const session = new FakeCodexSession();
  const port = new CodexImplementationPort({
    openSession: () => Promise.resolve(session),
    checkoutDir: CHECKOUT,
    checkout: {
      resolve: () =>
        Promise.resolve({
          head: SHA3,
          checkpointSha: null,
          changedPaths: ["src/app.ts"],
        }),
    },
    modelProvider: "sentinel-host",
    protectedPaths: protectedPathsFor(configs, repository),
  });
  const result = await port.runModel({
    taskId: asWorkItemId("issue-4"),
    repository,
    base: SHA1,
    checkoutBase: SHA3,
    issue: {
      number: 4,
      title: "Fix display",
      body: "Show the expected title.",
    },
    evidence: [],
    reviewFindings: [{ severity: "P0", path: "src/app.ts", message: LITERAL }],
    model: "gpt-reserve",
    reasoning: "max",
    maxDurationMs: 5_000,
    maxOutputChars: 12_345,
  });
  assert.ok(result.ok, JSON.stringify(result));
  const thread = session.sent.find(({ method }) => method === "thread/start");
  const turn = session.sent.find(({ method }) => method === "turn/start");
  const instructions = (thread?.params as { baseInstructions: string })
    .baseInstructions;
  const text = (turn?.params as { input: { text: string }[] }).input[0].text;
  assert.ok(instructions.includes(LITERAL));
  assert.equal(text, instructions);
  return instructions;
}

Deno.test("unenrolled native correction prompts preserve the full baseline bytes", async (t) => {
  // SHA-256 of captured thread and turn text for the same requests after the
  // 2026-12-10 private Actions rate table became a protected self path.
  const baseline = [
    "2fd5d96314532c23fe7dd3ef423a275fdfd7f50478516c7640bd81c7d3d6d923",
    "2fec892e6285325ccc081750f72b08b7986bffe521d5696ae2da1f8833996ae3",
    "5e2f76eefd54cd330c0c74412a9da97810f51d86f2f36f5aa3552ff6a571b109",
  ];
  for (const [index, { repository }] of CONFIGS.entries()) {
    await t.step(`${repository.owner}/${repository.name}`, async () => {
      const prompt = await promptFor(MODEL_CONFIGS, repository);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(prompt),
      );
      assert.equal(new Uint8Array(digest).toHex(), baseline[index]);
    });
  }
});

Deno.test("gate authority requires self owner landing and preserves explicit prompt paths", async () => {
  const [self, gateway, generic] = CONFIGS;
  assert.deepEqual(ownerLandingTouch(self, [AUTHORITY_PATH], self.repository), {
    kind: "owner",
    paths: [AUTHORITY_PATH],
  });
  assert.ok(self.protectedPaths.includes(AUTHORITY_PATH));
  assert.ok(!gateway.protectedPaths.includes(AUTHORITY_PATH));
  assert.ok(!generic.protectedPaths.includes(AUTHORITY_PATH));
  const copy = { ...self, protectedPaths: [...self.protectedPaths] };
  assert.equal(
    await promptFor([modelTargetConfigV1(copy, TEMPLATE)], copy.repository),
    await promptFor(MODEL_CONFIGS, self.repository),
  );
  const explicit = [AUTHORITY_PATH, "custom/guard.ts"];
  const custom = { ...TEMPLATE, protectedPaths: explicit };
  const customGateway = createTargetConfigV1(custom, {
    ...REPO,
    slug: "ubiquity/ai.ubq.fi",
  }, "development");
  const customSelf = modelTargetConfigV1(self, custom);
  for (const config of [custom, customSelf, customGateway]) {
    const prompt = await promptFor([config], config.repository);
    for (const path of explicit) {
      assert.ok(prompt.includes(JSON.stringify(path)));
    }
  }
});
