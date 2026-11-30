import assert from "node:assert/strict";
import { canonicalStringifySha256 } from "../../src/contracts/canonical.ts";
import { portError, portOk } from "../../src/contracts/ports.ts";
import { reviewTaskStatementDigest } from "../../src/contracts/review-task-acceptance.ts";
import {
  baseReviewEvidenceRef,
  type BaseTaskReviewPortV1,
} from "../../src/github/base-review-evidence.ts";
import type { ReviewResultV1 } from "../../src/github/review-result-contracts.ts";
import { holdIssueCandidate } from "../../src/repair/issue-candidate-markers.ts";
import { REVIEWER } from "../github/helpers.ts";
import { exactOpenPr } from "./loop-candidate-fixtures.ts";
import { acceptedObservation } from "./loop-review-fixtures.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

for (const scenario of ["unpublished", "retired PR", "numbered PR"] as const) {
  Deno.test(`review first parks an already-satisfied candidate (${scenario})`, async () => {
    const rig = await reviewFirstRig("review-first-candidate-base", {
      verdict: "already_satisfied",
    });
    try {
      const published = scenario !== "unpublished";
      const numbered = scenario === "numbered PR";
      const pull = {
        ...exactOpenPr(17, rig.head, rig.branch, rig.base),
        author: REVIEWER,
        body: `Resolves #${rig.issueNumber}`,
      };
      const read = await rig.store.readRepair();
      assert.ok(read.ok && read.value.status === "found");
      const { head: stateHead, snapshot } = read.value;
      const original = snapshot.work[0]!;
      const target = published
        ? {
          ...original.target,
          ...(numbered ? { pr: pull.number } : { retiredOwnPr: pull.number }),
          candidateState: {
            ...original.target.candidateState!,
            publishedHead: rig.head,
          },
        }
        : original.target;
      if (published) {
        rig.github.candidateRefs.set(rig.ref, rig.head);
        rig.github.candidatePullRequests.set(pull.number, {
          ...pull,
          state: numbered ? "open" : "closed",
        });
        const written = await rig.store.writeRepair({
          ...snapshot,
          stateHead,
          sequence: snapshot.sequence + 1,
          work: [holdIssueCandidate({ ...original, target }, rig.clock.now())],
        }, stateHead);
        assert.ok(written.ok && written.value.status === "applied");
      }

      let baseReviews = 0;
      let standingReviews = 0;
      let prClosures = 0;
      if (numbered) {
        // This verdict is eligible for the ordinary historical-block recovery.
        // A new candidate park must never enter that closure path.
        const standing = acceptedObservation(rig.head, {
          issueNumber: rig.issueNumber,
          taskDigest: rig.taskDigest,
          verdict: "already_satisfied_at_base",
          evidence: ["The configured base implements the task."],
        }, rig.clock.now());
        rig.github.observeReview = () => {
          standingReviews++;
          return Promise.resolve(portOk({
            ...standing,
            observedBase: rig.base,
            reviewer: rig.github.reviewerIdentity,
          }));
        };
        Object.assign(rig.github, {
          closeAlreadySatisfiedTask() {
            prClosures++;
            return Promise.resolve(portOk("closed" as const));
          },
        });
      }
      const baseTaskReview: BaseTaskReviewPortV1 = {
        async inspect() {
          const issue = await rig.github.readIssue(rig.issueNumber);
          assert.ok(issue.ok && issue.value);
          const { number: issueNumber, title, body } = issue.value;
          const task = { issueNumber, title, body };
          return portOk({
            ...task,
            digest: await reviewTaskStatementDigest(task),
          });
        },
        async run({ record, task, admission }) {
          baseReviews++;
          // An unavailable verdict previously caused another base-only start.
          if (!published) return portError("unavailable", "native result lost");
          const result: ReviewResultV1 = {
            verdict: "clean",
            summary: "Checked the task at base.",
            findings: [],
            taskAcceptance: {
              issueNumber: task.issueNumber,
              taskDigest: task.digest,
              verdict: "already_satisfied_at_base",
              evidence: ["The configured base implements the task."],
            },
          };
          return portOk({
            result,
            ref: baseReviewEvidenceRef({
              issueNumber: task.issueNumber,
              base: record.target.base,
              taskDigest: task.digest,
              admission,
              resultComment: 1,
              resultDigest: await canonicalStringifySha256(result),
              executionComment: 2,
              executionDigest: "0".repeat(64),
            }),
          });
        },
        close: () => rig.github.closeIssue(rig.issueNumber),
      };
      Object.assign(rig.github, { baseTaskReview });

      await rig.runPass();
      const parked = await rig.snapshot();
      if (scenario === "retired PR") {
        rig.github.candidatePullRequests.set(pull.number, pull);
      }
      await rig.elapsed();
      const replayed = await rig.snapshot();
      await rig.setTaskBody("Display the title in the account overview.");
      await rig.elapsed();
      const edited = await rig.snapshot();

      assert.deepEqual({
        blockers: [parked, replayed, edited].map((state) => {
          const work = state.work[0]!;
          return [work.nextStep, work.blocker?.message];
        }),
        baseReviews,
        standingReviews,
        prClosures,
        issueClosures: rig.github.calls.filter((call) =>
          call.startsWith("closeIssue:")
        ).length,
      }, {
        blockers: Array(3).fill([
          "blocked",
          "changed candidate review found the task already satisfied on its base",
        ]),
        baseReviews: 0,
        standingReviews: 0,
        prClosures: 0,
        issueClosures: 0,
      });
      assert.equal(parked.work[0]?.intent, null);
      assert.deepEqual(parked.work[0]?.target, target);
      assert.deepEqual(replayed.work[0], parked.work[0]);
      assert.deepEqual(edited.work[0], parked.work[0]);
      assert.deepEqual(replayed.reservations, parked.reservations);
      assert.deepEqual(edited.reservations, parked.reservations);
      assert.equal(edited.reservations.length, 2);
      assert.equal(chargedReviews(edited).length, 1);
      assert.equal(rig.starts.length, 1);
      assert.equal(rig.starts[0]?.binding.head, rig.head);
      assert.equal(rig.model.requests.length, 0);
      assert.equal(rig.github.pushes.length, 0);
      assert.equal(rig.github.candidatePullRequests.size, published ? 1 : 0);
      if (published) {
        assert.deepEqual(
          rig.github.candidatePullRequests.get(pull.number),
          pull,
        );
      }
      assert.deepEqual(edited.reviews, []);
      assert.deepEqual(edited.releaseRequests, []);
    } finally {
      await rig.ctx.cleanup();
    }
  });
}
