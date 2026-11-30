import {
  HOSTED_CONTROLLER_PROFILE,
  type HostedControllerProfileV1,
} from "../src/contracts/hosted-controller-deployment.ts";
import {
  PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR,
  readPrivateGateEnrollmentEnvV1,
  readPrivateGateEnrollmentV1,
} from "../src/contracts/private-gate-enrollment.ts";
import { privateGateRead } from "../src/github/private-gate-read.ts";
import { mintPrivateGateAppTokenV1 } from "../src/host/private-gate-token.ts";
import { readPrivateGateMonthMinutes } from "./private-gate-minutes.ts";

export const PRIVATE_GATE_MONTH_MINUTES_PARTIAL =
  "gate monthly Actions minutes estimate is partial";

export interface EnrolledGateMinutes {
  minutes: number;
  partial: boolean;
  documentFault?: true;
}

/** Keep the estimate and the App credential inside the protected pacing process. */
export async function readEnrolledPrivateGateMinutes(
  profile: HostedControllerProfileV1,
  raw: string | null | undefined,
  readAppKey: () => string,
  month: string,
): Promise<EnrolledGateMinutes> {
  if (!raw) return { minutes: 0, partial: false };
  if (!profile.privateGate) {
    throw new Error("public controller refused private gate enrollment");
  }
  const { enrollments, documentFault } = readPrivateGateEnrollmentV1(
    profile,
    raw,
  );
  if (documentFault) return { minutes: 0, partial: true, documentFault: true };
  const { open } = privateGateRead({
    tokenFor: async (gate) => {
      const enrollment = enrollments.find((entry) => entry.gate.id === gate.id);
      const token = enrollment === undefined
        ? null
        : await mintPrivateGateAppTokenV1(
          profile,
          enrollment,
          readAppKey(),
          "read",
        );
      if (token === null) {
        throw new Error("private gate Actions read unavailable");
      }
      return token;
    },
  });
  const estimate = await readPrivateGateMonthMinutes(
    month,
    enrollments.map(({ gate }) => gate),
    open,
  );
  return {
    minutes: estimate.minutes,
    partial: estimate.unavailableRepositories > 0,
  };
}

if (import.meta.main) {
  try {
    const estimate = await readEnrolledPrivateGateMinutes(
      HOSTED_CONTROLLER_PROFILE,
      readPrivateGateEnrollmentEnvV1(),
      () => Deno.env.get("SENTINEL_SUPERVISOR_APP_PRIVATE_KEY") ?? "",
      Deno.args[0] ?? "",
    );
    console.log(
      estimate.documentFault
        ? PRIVATE_GATE_ENROLLMENT_DOCUMENT_ERROR
        : `${estimate.minutes} ${estimate.partial ? "partial" : "complete"}`,
    );
  } catch {
    console.error("gate monthly Actions minutes are unreadable");
    Deno.exitCode = 1;
  }
}
