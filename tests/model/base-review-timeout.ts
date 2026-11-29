import {
  baseReviewDue,
  baseReviewHoldExpired,
  baseReviewOrigin,
  baseReviewTimeoutDetail,
  baseReviewTimeoutPark,
  holdNoChange,
} from "../../src/repair/base-satisfaction-marker.ts";
import { isWaiting } from "../../src/repair/selection.ts";
import { markBlocked } from "../../src/repair/transitions.ts";
import { anchor } from "./anchors.ts";
import {
  concretize,
  DAY,
  DEFAULT_SHAPE,
  HOUR,
  NOW,
  repairSnapshot,
  workId,
} from "./world.ts";

anchor(
  "r.baseReviewTimeoutPark",
  "src/repair/loop-base-satisfaction.ts",
  `if (expired || retryUsed) {
    return persistWork(
      deps,
      context,
      park(record, baseReviewTimeoutDetail(record), deps.clock.now()),
    );`,
);

anchor(
  "r.baseReviewTimeoutDue",
  "src/repair/loop-base-satisfaction.ts",
  `baseReviewDue(row, deps.clock.now()) &&
    baseReviewOrigin(row, context.snapshot) !== null`,
);

anchor(
  "r.baseReviewTimeoutRearm",
  "src/repair/loop-base-satisfaction.ts",
  `if (record.nextStep === "blocked") {
    return persistWork(deps, context, holdNoChange(record, deps.clock.now()));`,
);

anchor(
  "l.baseReviewTimeoutOrigin",
  "ops/hosted-autonomy-retries.ts",
  "if (baseReviewOrigin(record, snapshot) !== null) continue;",
);

/** Four windows for an ordinary no-change issue whose base review stays unavailable. */
export async function baseReviewTimeoutVerdict() {
  const part = await concretize({
    ...DEFAULT_SHAPE,
    candidate: "fresh",
    intent: "impl_ambiguous",
    nextStep: "work",
    blocker: null,
    wait: null,
  });
  const snapshot = repairSnapshot([part]);
  const charge = part.reservations[0]!;
  let record = holdNoChange(part.record, NOW);
  const originWithWrongTask = baseReviewOrigin(record, {
    ...snapshot,
    reservations: [{ ...charge, taskId: workId(part.record.repository, 701) }],
  });
  const originWithoutCharge = baseReviewOrigin(record, {
    ...snapshot,
    reservations: [],
  });
  const windows = [];
  for (let window = 0; window < 4; window++) {
    const since = NOW + window * (DAY + 6 * HOUR);
    const expiry = since + DAY;
    const rearmAt = expiry + 6 * HOUR;
    const heldOrigin = baseReviewOrigin(record, snapshot);
    const expiredAtBound = baseReviewHoldExpired(record, expiry);
    const parked = expiredAtBound && heldOrigin !== null
      ? markBlocked(
        record,
        "missing_evidence",
        baseReviewTimeoutDetail(record),
        expiry,
      )
      : record;
    const dueAtBackoff = baseReviewDue(parked, rearmAt);
    const parkedOrigin = baseReviewOrigin(parked, snapshot);
    windows.push({
      attempts: record.intent?.failure?.attempts,
      boundMs: (record.wait?.until ?? since) - since,
      heldAtExpiry: isWaiting(record, expiry),
      expiredBeforeBound: baseReviewHoldExpired(record, expiry - 1),
      expiredAtBound,
      park: parked.blocker?.message,
      dueBeforeBackoff: baseReviewDue(parked, rearmAt - 1),
      dueAtBackoff,
      preservesOrigin: heldOrigin === charge.id && parkedOrigin === charge.id &&
        record.intent?.failure?.atMs === NOW &&
        parked.intent?.failure?.atMs === NOW,
    });
    record = parked;
    if (
      !baseReviewTimeoutPark(parked) || !dueAtBackoff || parkedOrigin === null
    ) break;
    record = holdNoChange(parked, rearmAt);
  }
  return {
    windows,
    exhausted: record.blocker?.message,
    exhaustedDue: baseReviewDue(record, NOW + 30 * DAY),
    originWithoutCharge,
    originWithWrongTask,
  };
}
