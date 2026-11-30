import assert from "node:assert/strict";
import {
  HOSTED_CONTROLLER_PROFILES,
  PUBLIC_CONTROLLER_PROFILE,
} from "../../src/contracts/hosted-controller-deployment.ts";
import {
  PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR,
  readPrivateGateEnrollmentV1,
} from "../../src/contracts/private-gate-enrollment.ts";

const privateProfile = HOSTED_CONTROLLER_PROFILES.find((item) =>
  item.role === "private"
)!;
const target = { owner: "example", name: "target" };
const other = { owner: "example", name: "peer" };
const first = {
  target: { fullName: "example/target", id: 17 },
  gate: {
    fullName: privateProfile.deployment.owner + "/gate-placeholder",
    id: 31,
  },
  workflowPath: ".github/workflows/test.yml",
  workflowBlob: "a".repeat(40),
  event: "workflow_dispatch",
  dispatchCoversPullRequest: true,
  expectedJobs: ["verify"],
  ciPaths: [],
};
const peer = {
  ...first,
  target: { fullName: "example/peer", id: 18 },
  gate: {
    fullName: privateProfile.deployment.owner + "/peer-placeholder",
    id: 32,
  },
};
const raw = (...targets: unknown[]) => JSON.stringify({ version: 1, targets });

Deno.test("private gate enrollment works with concurrent base writers", () => {
  const registry = readPrivateGateEnrollmentV1(
    privateProfile,
    raw({ ...first, exclusiveBaseWriterWindow: false }, peer),
  );
  assert.deepEqual(registry.lookup(target), first);
  assert.deepEqual(registry.lookup(other), peer);
  assert.deepEqual(registry.errors, []);
});

Deno.test("private gate enrollment is off when absent and public controllers refuse supplied data without disclosing it", () => {
  for (const profile of HOSTED_CONTROLLER_PROFILES) {
    for (const input of [null, undefined, ""]) {
      const empty = readPrivateGateEnrollmentV1(profile, input);
      assert.deepEqual(empty.errors, []);
      assert.equal(empty.lookup(target), null);
      assert.deepEqual(empty.enrollments, []);
    }
  }
  for (const input of [raw(first), "malformed and private"]) {
    const publicRegistry = readPrivateGateEnrollmentV1(
      PUBLIC_CONTROLLER_PROFILE,
      input,
    );
    assert.deepEqual(publicRegistry.errors, [
      "private gate enrollment refused on public controller",
    ]);
    assert.equal(publicRegistry.lookup(target), null);
    assert.deepEqual(publicRegistry.enrollments, []);
  }
});

Deno.test("private gate enrollment binds the coverage assertion to a workflow blob and selects only named targets", () => {
  const accepted = readPrivateGateEnrollmentV1(privateProfile, raw(first));
  assert.deepEqual(accepted.lookup(target), first);
  assert.deepEqual(
    accepted.lookup({ owner: "EXAMPLE", name: "target" }),
    first,
  );
  assert.equal(accepted.lookup(other), null);
  for (
    const row of [
      { ...first, dispatchCoversPullRequest: false },
      { ...first, expectedJobs: undefined, ciPaths: ["scripts/ci"] },
    ]
  ) {
    const configured = readPrivateGateEnrollmentV1(privateProfile, raw(row));
    assert.equal(configured.errors.length, 0);
    assert.equal(typeof configured.lookup(target), "object");
  }
});

Deno.test("one invalid private enrollment row faults every target under either row order", () => {
  const unrelated = { owner: "example", name: "unrelated" };
  for (
    const invalid of [
      null,
      { ...first, target: { id: first.target.id } },
      { ...first, target: { ...first.target, fullName: "broken" } },
      { ...first, ciPaths: undefined },
      { ...first, workflowBlob: "main" },
      { ...first, dispatchCoversPullRequest: undefined },
      { ...first, event: "push" },
      { ...first, gate: first.target },
      {
        ...first,
        gate: { ...first.gate, fullName: "unexpected/gate-placeholder" },
      },
      {
        ...first,
        gate: { ...first.gate, fullName: privateProfile.repository },
      },
      { ...first, expectedJobs: ["validate", "validate"] },
      { ...first, ciPaths: ["../other"] },
      { ...first, expectedJobs: [] },
      { ...first, target: { ...first.target, id: peer.target.id } },
      { ...first, gate: { ...first.gate, id: peer.gate.id } },
      peer,
    ]
  ) {
    for (const targets of [[invalid, peer], [peer, invalid]]) {
      const registry = readPrivateGateEnrollmentV1(
        privateProfile,
        raw(...targets),
      );
      assert.equal(registry.documentFault, true);
      assert.deepEqual(registry.errors, [
        PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR,
      ]);
      for (const repository of [target, other, unrelated]) {
        assert.equal(registry.lookup(repository), "invalid");
      }
      assert.deepEqual(registry.enrollments, []);
    }
  }
});
