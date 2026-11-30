import assert from "node:assert/strict";
import { portOk } from "../../src/contracts/ports.ts";
import {
  type BaseTaskReviewOptionsV1,
  BaseTaskReviewService,
} from "../../src/github/base-review-service.ts";
import { GitReviewSnapshot } from "../../src/github/review-snapshot.ts";
import { holdIssueCandidate } from "../../src/repair/issue-candidate-markers.ts";
import {
  agentMessage,
  makeReviewer,
  ScriptedCodexSession,
  turnCompleted,
} from "../github/codex-reviewer-helpers.ts";
import { REVIEWER } from "../github/helpers.ts";
import { REPO } from "../state/helpers.ts";
import { check } from "./ci-first-rig.ts";
import { exactOpenPr } from "./loop-candidate-fixtures.ts";
import { chargedReviews, reviewFirstRig } from "./review-first-rig.ts";

for (
  const { baseVerdict, retired, numbered } of [
    {
      baseVerdict: "already_satisfied_at_base",
      retired: false,
      numbered: false,
    },
    { baseVerdict: "not_fulfilled", retired: false, numbered: false },
    {
      baseVerdict: "already_satisfied_at_base",
      retired: true,
      numbered: false,
    },
    {
      baseVerdict: "already_satisfied_at_base",
      retired: false,
      numbered: "successor",
    },
    {
      baseVerdict: "already_satisfied_at_base",
      retired: false,
      numbered: "same-head",
    },
  ] as const
) {
  const caseName = retired
    ? "review first: the exact retired PR permits independent base satisfaction"
    : numbered === "successor"
    ? "review first: a numbered open PR permits attestation of an unpublished correction"
    : numbered === "same-head"
    ? "review first: a numbered open PR permits attestation of its current preserved head"
    : `review first: changed candidate satisfaction requires a separate ${baseVerdict} base verdict`;
  Deno.test(caseName, async () => {
    const rig = await reviewFirstRig("review-first-candidate-base", {
      verdict: numbered ? "accepted" : "already_satisfied",
      ...(numbered === "successor"
        ? { laterVerdicts: ["p0", "already_satisfied"] }
        : numbered === "same-head"
        ? { laterVerdicts: ["already_satisfied"] }
        : {}),
    });
    try {
      let pr: number | null = null;
      let taskDigest = rig.taskDigest;
      const candidateReviews = numbered === "successor" ? 3 : numbered ? 2 : 1;
      if (numbered) {
        rig.setCommentPublication(false);
        await rig.runPass();
        const opened = await rig.snapshot();
        pr = opened.work[0]?.target.pr ?? null;
        assert.ok(pr);
        assert.equal(rig.github.candidatePullRequests.get(pr)?.state, "open");
        assert.equal(rig.github.candidatePullRequests.get(pr)?.head, rig.head);
        taskDigest = await rig.setTaskBody(
          "Show the title on the landing page using the committed application.",
        );
      }
      const branch = "refs/heads/development";
      const read = rig.github.readRef.bind(rig.github);
      rig.github.readRef = (ref) =>
        ref === branch && (!numbered || rig.starts.length >= candidateReviews)
          ? Promise.resolve(portOk({ ref, sha: rig.movedBase }))
          : read(ref);
      const originalIssue = await rig.github.readIssue(rig.issueNumber);
      assert.ok(originalIssue.ok && originalIssue.value);
      let issue = {
        ...originalIssue.value,
        relations: { openBlockers: [], subIssueCount: 0 },
      };
      let green = false;
      let starts = 0;
      let closes = 0;
      let closedReads = 0;
      const comments = new Map<
        number,
        { id: number; body: string; author: string }
      >();
      const client: BaseTaskReviewOptionsV1["client"] = {
        readIssue(number) {
          assert.equal(number, rig.issueNumber);
          if (issue.state === "closed") closedReads++;
          return Promise.resolve(portOk(issue));
        },
        readRef: (ref) => rig.github.readRef(ref),
        readChecks(head) {
          assert.equal(head, rig.movedBase);
          return Promise.resolve(portOk({
            head,
            checks: green ? [check("validate", head, "success")] : [],
          }));
        },
        readBaseReviewChecks(head, names) {
          assert.equal(head, rig.movedBase);
          return Promise.resolve(portOk({
            head,
            checks: green
              ? names.map((name) => check(name, head, "success"))
              : [],
          }));
        },
        createBaseReviewComment(number, body) {
          assert.equal(number, rig.issueNumber);
          const comment = { id: comments.size + 1, body, author: REVIEWER };
          comments.set(comment.id, comment);
          return Promise.resolve(portOk(comment));
        },
        readBaseReviewComment(number, id) {
          assert.equal(number, rig.issueNumber);
          const comment = comments.get(id);
          assert.ok(comment);
          return Promise.resolve(portOk(comment));
        },
        closeIssue(number) {
          assert.equal(number, rig.issueNumber);
          closes++;
          issue = { ...issue, state: "closed", closedAt: rig.clock.now() };
          return Promise.resolve(portOk(issue));
        },
      };
      const git = new GitReviewSnapshot({
        repositoryDir: `${rig.ctx.tmp}/target`,
        trustedPath: "/usr/local/bin:/usr/bin:/bin",
      });
      const baseTaskReview = new BaseTaskReviewService({
        client,
        repository: REPO,
        baseBranch: "development",
        publisher: REVIEWER,
        clock: rig.clock,
        state: rig.store,
        ownerRunId: "fixture-base-review",
        provider: "openai",
        snapshot: {
          capture(input) {
            assert.deepEqual(input, {
              base: rig.movedBase,
              head: rig.movedBase,
            });
            return git.capture(input);
          },
        },
        reviewer: {
          prepare(input) {
            assert.equal(input.snapshot.files.length, 0);
            assert.equal(input.snapshot.head, rig.movedBase);
            assert.equal(input.task?.digest, taskDigest);
            const session = new ScriptedCodexSession();
            session.plan = () => starts++;
            session.live = (native) => {
              native.emit(
                "item/completed",
                agentMessage(
                  native.turnId,
                  "base-result",
                  JSON.stringify({
                    verdict: "clean",
                    summary: "Independently checked the configured base.",
                    findings: [],
                    taskAcceptance: {
                      issueNumber: rig.issueNumber,
                      taskDigest,
                      verdict: baseVerdict,
                      evidence: [
                        "The base fixture was independently reviewed.",
                      ],
                    },
                  }),
                ),
              );
              native.emit("turn/completed", turnCompleted(native.turnId));
            };
            return makeReviewer(session, {
              now: () => rig.clock.now(),
              sessionCwd: Deno.cwd(),
            }).prepare(input);
          },
        },
      });
      Object.assign(rig.github, { baseTaskReview });

      if (retired) {
        const previous = await rig.store.readRepair();
        assert.ok(previous.ok && previous.value.status === "found");
        const { head: stateHead, snapshot } = previous.value;
        const work = snapshot.work[0]!;
        const retiredPr = 17;
        const closed = {
          ...exactOpenPr(retiredPr, rig.head, rig.branch),
          base: rig.base,
          author: REVIEWER,
          body: `Resolves #${rig.issueNumber}`,
          state: "closed" as const,
        };
        rig.github.candidateRefs.set(rig.ref, rig.head);
        const candidateState = work.target.candidateState!;
        const seeded = await rig.store.writeRepair({
          ...snapshot,
          stateHead,
          sequence: snapshot.sequence + 1,
          work: [holdIssueCandidate({
            ...work,
            target: {
              ...work.target,
              retiredOwnPr: retiredPr,
              candidateState: { ...candidateState, publishedHead: rig.head },
            },
          }, rig.clock.now())],
        }, stateHead);
        assert.ok(seeded.ok && seeded.value.status === "applied");

        const openDraft = { ...closed, state: "open" as const, draft: true };
        const wrongHead = { ...closed, head: rig.corrected };
        const foreign = { ...closed, author: "foreign-author" };
        const older = { ...closed, number: retiredPr - 1 };
        for (
          const { pull, branchHead } of [
            { pull: openDraft, branchHead: rig.head },
            { pull: wrongHead, branchHead: rig.head },
            { pull: foreign, branchHead: rig.head },
            { pull: older, branchHead: rig.head },
            { pull: closed, branchHead: rig.corrected },
          ]
        ) {
          rig.github.candidatePullRequests.clear();
          rig.github.candidatePullRequests.set(pull.number, pull);
          rig.github.candidateRefs.set(rig.ref, branchHead);
          await rig.elapsed();
          const held = await rig.snapshot();
          assert.equal(held.work[0]?.target.pr, null);
          assert.equal(chargedReviews(held).length, 1);
          assert.equal(starts, 0);
          assert.equal(closes, 0);
        }
        rig.github.candidateRefs.set(rig.ref, rig.head);
        rig.github.candidatePullRequests.clear();
        rig.github.candidatePullRequests.set(retiredPr, closed);
      }

      if (numbered) {
        for (
          let pass = 0;
          pass < 4 && rig.starts.length < candidateReviews;
          pass++
        ) {
          await rig.elapsed();
        }
      } else {
        await rig.runPass();
      }
      const held = await rig.snapshot();
      const target = held.work[0]!.target;
      const reviewedHead = numbered === "successor" ? rig.corrected : rig.head;
      assert.equal(rig.starts.length, candidateReviews);
      assert.equal(held.work[0]?.target.pr, pr);
      assert.equal(rig.starts.at(-1)?.binding.head, reviewedHead);
      assert.equal(target.candidateState?.preserved?.head, reviewedHead);
      assert.equal(target.base, rig.base);
      if (numbered) {
        assert.equal(
          rig.model.requests.length,
          numbered === "successor" ? 1 : 0,
        );
        if (numbered === "successor") {
          assert.equal(rig.model.requests[0]?.checkoutBase, rig.head);
        }
        assert.equal(target.candidateState?.publishedHead, rig.head);
      }
      assert.equal(held.work[0]?.nextStep, "work");
      assert.equal(held.work[0]?.wait?.reason, "manual");
      assert.equal(held.work[0]?.wait?.until, null);
      assert.equal(chargedReviews(held).length, candidateReviews);
      assert.equal(starts, 0);
      assert.equal(closes, 0);

      green = true;
      if (numbered) {
        // The fixture's rolling budget includes the preceding correction.
        await rig.elapsed();
      } else {
        await rig.runPass();
      }
      assert.equal(starts, 1);
      assert.equal(closes, 0);
      await rig.runPass();
      const finished = await rig.snapshot();
      assert.equal(starts, 1);
      assert.deepEqual(finished.work[0]?.target, target);
      assert.equal(chargedReviews(finished).length, candidateReviews + 1);
      assert.equal(rig.github.pushes.length, numbered ? 1 : 0);
      assert.equal(
        rig.github.candidatePullRequests.size,
        retired || numbered ? 1 : 0,
      );
      if (numbered) {
        assert.ok(pr);
        const open = finished.work[0]!;
        assert.equal(open.nextStep, "blocked");
        assert.match(open.blocker?.message ?? "", /open PR requires/);
        assert.equal(rig.github.candidatePullRequests.get(pr)?.state, "open");
        assert.equal(rig.github.candidatePullRequests.get(pr)?.head, rig.head);
        assert.equal(held.reviews.length, 0);
        assert.equal(finished.reviews.length, 0);
        const baseOnly = open.evidence.find((entry) =>
          entry.ref.startsWith("artifact:base-review/")
        );
        assert.ok(baseOnly);
        const closure = await baseTaskReview.close({
          record: open,
          ref: baseOnly.ref,
          deadline: rig.clock.now() + 60_000,
        });
        assert.ok(!closure.ok);
        assert.equal(
          closure.error.detail,
          "base review cannot close an issue with a PR",
        );
        assert.equal(closes, 0);
        await rig.elapsed();
        assert.equal(starts, 1);
        assert.deepEqual(
          (await rig.snapshot()).reservations,
          finished.reservations,
        );
      } else if (baseVerdict === "already_satisfied_at_base") {
        assert.equal(finished.work[0]?.nextStep, "done");
        assert.equal(closes, 1);
        assert.ok(closedReads > 0);
      } else {
        assert.equal(finished.work[0]?.nextStep, "blocked");
        assert.match(
          finished.work[0]?.blocker?.message ?? "",
          /base review did not confirm/,
        );
        assert.equal(closes, 0);
      }
    } finally {
      await rig.ctx.cleanup();
    }
  });
}
