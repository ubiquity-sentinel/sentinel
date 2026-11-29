import assert from "node:assert/strict";
import {
  checkReviewTaskStatement,
  isBoundedTaskText,
  REVIEW_TASK_DIGEST_DETAIL,
  REVIEW_TASK_SHAPE_DETAIL,
  reviewTaskAcceptanceRefusal,
  reviewTaskStatementDigest,
  TASK_ACCEPTANCE_DIGEST_DETAIL,
} from "../../src/contracts/review-task-acceptance.ts";

async function statement(title: string, body: string) {
  const text = { issueNumber: 1, title, body };
  return { ...text, digest: await reviewTaskStatementDigest(text) };
}

Deno.test("source statements reject bare CR and other forbidden controls in either field", async () => {
  const controls = Array.from({ length: 32 }, (_, code) => code)
    .filter((code) => code !== 9 && code !== 10);
  const invalid = [
    ...[...controls, 127].map((code) => `a${String.fromCharCode(code)}b`),
    "trailing\r",
    "double\r\r\n",
  ];
  for (const value of invalid) {
    for (
      const task of [
        await statement(value, ""),
        await statement("title", value),
      ]
    ) {
      assert.deepEqual(await checkReviewTaskStatement(task), {
        ok: false,
        detail: REVIEW_TASK_SHAPE_DETAIL,
      });
    }
  }
  assert.equal(isBoundedTaskText("job\r\nprompt", 100), false);
});

Deno.test("source statement bounds count both characters of CRLF", async () => {
  const title = "t".repeat(2_046) + "\r\n";
  const body = "b".repeat(16_382) + "\r\n";
  const exact = await statement(title, body);
  assert.deepEqual(await checkReviewTaskStatement(exact), {
    ok: true,
    statement: exact,
  });
  for (
    const task of [
      await statement(title + "x", body),
      await statement(title, body + "x"),
    ]
  ) {
    assert.deepEqual(await checkReviewTaskStatement(task), {
      ok: false,
      detail: REVIEW_TASK_SHAPE_DETAIL,
    });
  }
});

Deno.test("a receipt for LF cannot authorize the same issue text with CRLF", async () => {
  const live = await statement("title", "a\r\nb");
  const prior = await statement("title", "a\nb");
  assert.notEqual(live.digest, prior.digest);
  assert.deepEqual(
    await checkReviewTaskStatement({ ...live, digest: prior.digest }),
    {
      ok: false,
      detail: REVIEW_TASK_DIGEST_DETAIL,
    },
  );
  const acceptance = {
    issueNumber: live.issueNumber,
    taskDigest: live.digest,
    verdict: "fulfilled" as const,
    evidence: ["verified"],
  };
  const input = { issueNumber: live.issueNumber, task: live, acceptance };
  assert.equal(reviewTaskAcceptanceRefusal(input), null);
  assert.equal(
    reviewTaskAcceptanceRefusal({
      ...input,
      acceptance: { ...acceptance, taskDigest: prior.digest },
    }),
    TASK_ACCEPTANCE_DIGEST_DETAIL,
  );
});
