/** The protected workflow's same-job, private gate token handoff. */
import {
  HOSTED_CONTROLLER_PROFILE,
  type HostedControllerProfileV1,
} from "../src/contracts/hosted-controller-deployment.ts";
import type { PrivateGateEnrollmentV1 } from "../src/contracts/private-gate.ts";
import type { JwtSignerV1 } from "../src/github/auth.ts";
import type { HttpTransportV1 } from "../src/github/http.ts";
import {
  readPrivateGateEnrollmentEnvV1,
  readPrivateGateEnrollmentV1,
} from "../src/contracts/private-gate-enrollment.ts";
import {
  mintPrivateGateAppTokenV1,
  PRIVATE_GATE_TOKEN_FILE_PREFIX,
  type PrivateGateTokenModeV1,
} from "../src/host/private-gate-token.ts";

type WorkflowMode = Exclude<PrivateGateTokenModeV1, "landing">;

function trustedMintJob(mode: WorkflowMode): boolean {
  const profile = HOSTED_CONTROLLER_PROFILE;
  const read = (name: string) => Deno.env.get(name);
  const ref = read("GITHUB_REF");
  const workflow = read("GITHUB_WORKFLOW_REF");
  const job = read("GITHUB_JOB");
  const supervisorRef = `refs/heads/${profile.deployment.supervisorBranch}`;
  const jobs = {
    read: ["finalize"],
    verify: ["maintenance", "matrix_plan"],
    write: ["repair"],
  };
  return ref === supervisorRef &&
    workflow ===
      `${profile.repository}/${profile.deployment.supervisorWorkflowPath}@${ref}` &&
    job !== undefined && jobs[mode].includes(job);
}

export async function preparePrivateGateWorkflowTokensV1(
  profile: HostedControllerProfileV1,
  enrolled: readonly PrivateGateEnrollmentV1[],
  mode: WorkflowMode,
  readKey: () => string | JwtSignerV1,
  http?: HttpTransportV1,
  now?: () => number,
): Promise<{ tokens: Readonly<Record<string, string>>; unavailable: boolean }> {
  const tokens: Record<string, string> = {};
  let unavailable = false;
  if (!profile.privateGate || enrolled.length === 0) {
    return { tokens, unavailable };
  }
  const key = readKey();
  for (const enrollment of enrolled) {
    const token = await mintPrivateGateAppTokenV1(
      profile,
      enrollment,
      key,
      mode,
      http,
      now,
    );
    if (token === null) unavailable = true;
    else tokens[enrollment.gate.id] = token;
    if (mode === "read") {
      const landing = await mintPrivateGateAppTokenV1(
        profile,
        enrollment,
        key,
        "landing",
        http,
        now,
      );
      if (landing === null) unavailable = true;
      else tokens[enrollment.target.id] = landing;
    }
  }
  return { tokens, unavailable };
}

async function mintPrivateGateWorkflowTokens(
  mode: WorkflowMode,
): Promise<void> {
  const profile = HOSTED_CONTROLLER_PROFILE;
  if (!profile.privateGate) return;
  const raw = readPrivateGateEnrollmentEnvV1();
  if (!raw?.trim() || !trustedMintJob(mode)) return;
  const registry = readPrivateGateEnrollmentV1(profile, raw);
  const eligible = registry.enrollments.filter((entry) =>
    mode === "read" || entry.dispatchCoversPullRequest
  );
  if (eligible.length === 0) return;
  const key = Deno.env.get("SENTINEL_SUPERVISOR_APP_PRIVATE_KEY");
  const temp = Deno.env.get("RUNNER_TEMP");
  const output = Deno.env.get("GITHUB_OUTPUT");
  if (!key || !temp?.startsWith("/") || /[\r\n]/.test(temp) || !output) {
    throw new Error("gate token handoff unavailable");
  }
  const { tokens, unavailable } = await preparePrivateGateWorkflowTokensV1(
    profile,
    eligible,
    mode,
    () => key,
  );
  if (unavailable) {
    console.warn("::warning::Private gate credentials unavailable");
  }
  if (Object.keys(tokens).length === 0) return;

  const path = await Deno.makeTempFile({
    dir: temp,
    prefix: PRIVATE_GATE_TOKEN_FILE_PREFIX,
  });
  try {
    await Deno.chmod(path, 0o600);
    await Deno.writeTextFile(path, JSON.stringify(tokens));
    await Deno.writeTextFile(output, `token-file=${path}\n`, { append: true });
  } catch (error) {
    await Deno.remove(path).catch(() => {});
    throw error;
  }
}

if (import.meta.main) {
  try {
    const mode = Deno.args[0];
    if (mode !== "read" && mode !== "verify" && mode !== "write") {
      throw new Error("invalid mint mode");
    }
    await mintPrivateGateWorkflowTokens(mode);
  } catch {
    // Missing credentials hold the enrolled targets, preserving peer work.
    console.warn("::warning::Private gate credentials unavailable");
  }
}
