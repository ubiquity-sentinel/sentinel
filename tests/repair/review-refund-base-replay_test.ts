import assert from "node:assert/strict";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-receipt.ts";
import type { BaseTaskReviewPortV1 } from "../../src/github/base-review-evidence.ts";
import {
  reviewCheckoutBusyProofRef,
  reviewCheckoutBusyRefusal,
} from "../../src/github/reviewer-policy.ts";
import { ATTEMPT_DETAIL_NO_CHANGE } from "../../src/repair/attempt-policy.ts";
import { BASE_REVIEW_HOLD_MS } from "../../src/repair/base-satisfaction-marker.ts";
import { reservation, SHA1, T0, workRecord } from "../state/helpers.ts";
import {
  issueRecord,
  makeMemoryRig,
  RelationsFakeGithub,
  seededSnapshot,
} from "./loop-rig.ts";

for (const exactProof of [true, false]) {
  Deno.test(`base review refund replay: ${exactProof ? "an exact refund leaves the saved retry unused" : "a foreign refund proof leaves the saved retry consumed"} and peers advance`, async () => {
    const github = new RelationsFakeGithub({ baseSha: SHA1 });
    const rig = makeMemoryRig(github);
    const issue = issueRecord(31, {
      relations: { openBlockers: [], subIssueCount: 0 },
    });
    const peerIssue = issueRecord(62, {
      relations: { openBlockers: [], subIssueCount: 0 },
    });
    github.latest.set(issue.number, issue);
    github.latest.set(peerIssue.number, peerIssue);
    const statement = {
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
    };
    const task = {
      ...statement,
      digest: await reviewTaskStatementDigest(statement),
    };
    const producer = "a".repeat(64);
    const admission = "b".repeat(64);
    const until = T0 + BASE_REVIEW_HOLD_MS;
    const interrupted = workRecord("issue-31", {
      source: { kind: "issue", id: "31", revision: SHA1 },
      related: { incidentId: null, issueNumber: 31 },
      counters: { attempts: 1, retries: 0, reviewRounds: 1 },
      wait: { reason: "backoff", since: T0, until },
      intent: {
        kind: "issue_closure",
        key: `base-review:${producer}:${task.digest}`,
        startedAt: T0,
        branch: null,
        expectedHead: SHA1,
        observedBase: SHA1,
        pr: null,
        requestId: admission,
        resultId: null,
        failure: {
          kind: "base_review",
          detail: ATTEMPT_DETAIL_NO_CHANGE,
          atMs: T0 - BASE_REVIEW_HOLD_MS,
          attempts: 2,
        },
      },
      updatedAt: T0,
    });
    const peer = workRecord("issue-62", {
      source: { kind: "issue", id: "62", revision: SHA1 },
      related: { incidentId: null, issueNumber: 62 },
      updatedAt: T0,
    });
    const refund = reservation(admission, {
      taskId: interrupted.id,
      purpose: "review_request",
      outcome: "confirmed_not_submitted",
      settledAt: T0,
      proofRef: reviewCheckoutBusyProofRef(exactProof ? admission : producer),
    });
    const saved = await rig.state.writeRepair(
      seededSnapshot([interrupted, peer], {
        reservations: [
          reservation(producer, {
            taskId: interrupted.id,
            outcome: "submitted",
            settledAt: T0,
          }),
          refund,
        ],
      }),
      null,
    );
    assert.ok(saved.ok && saved.value.status === "applied");
    const admissions: string[] = [];
    Object.assign(github, {
      baseTaskReview: {
        inspect: () => Promise.resolve(portOk(task)),
        run: (request) => {
          admissions.push(request.admission);
          assert.equal(request.record.wait?.until, until);
          if (admissions.length === 1) {
            return Promise.resolve(reviewCheckoutBusyRefusal());
          }
          return Promise.resolve(portError("unavailable", "lost verdict"));
        },
        close: () => Promise.reject(new Error("no proved review for closure")),
      } satisfies BaseTaskReviewPortV1,
    });

    const outcome = await rig.run();
    assert.notEqual(outcome.status, "state_error", JSON.stringify(outcome));
    const recovered = await rig.snapshot();
    assert.deepEqual(
      recovered.reservations.find(({ id }) => id === admission),
      refund,
    );
    assert.ok(recovered.work.find(({ id }) => id === peer.id)?.target.branch);
    assert.equal(admissions.length, exactProof ? 1 : 0);
    if (exactProof) {
      const busy = recovered.reservations.find(({ id }) =>
        id === admissions[0]
      );
      assert.notEqual(busy?.id, admission);
      assert.equal(busy?.attempt, 2);
      assert.equal(busy.outcome, "confirmed_not_submitted");
      assert.equal(
        recovered.work.find(({ id }) => id === interrupted.id)?.intent
          ?.requestId,
        busy.id,
      );

      const continued = await rig.run();
      assert.notEqual(
        continued.status,
        "state_error",
        JSON.stringify(continued),
      );
      assert.equal(admissions.length, 2);
      const final = await rig.snapshot();
      const retry = final.reservations.find(({ id }) => id === admissions[1]);
      assert.notEqual(retry?.id, admission);
      assert.notEqual(retry?.id, busy.id);
      assert.equal(retry?.attempt, 3);
      assert.equal(retry?.outcome, "ambiguous");
    }
  });
}
