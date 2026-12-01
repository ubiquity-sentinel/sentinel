import {
  type TrainLandingInput,
  verifyTrainLanding,
} from "./hosted-autonomy-private-gate-train.ts";

/** Re-check the train ledger's landing against the live pull and commit. */
export function verifiedTrainDelivery(input: TrainLandingInput) {
  return verifyTrainLanding(input);
}
