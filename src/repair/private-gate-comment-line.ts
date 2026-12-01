export const PRIVATE_GATE_COMMENT_FAILURE_KIND =
  "sentinel_private_gate_comment_failure";

export interface PrivateGateCommentFailureLineV1 {
  kind: typeof PRIVATE_GATE_COMMENT_FAILURE_KIND;
  pullNumber: number;
}

export function parsePrivateGateCommentFailureLine(
  value: unknown,
): PrivateGateCommentFailureLineV1 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const line = value as Record<string, unknown>;
  if (
    Object.keys(line).length !== 2 ||
    line.kind !== PRIVATE_GATE_COMMENT_FAILURE_KIND ||
    typeof line.pullNumber !== "number" ||
    !Number.isSafeInteger(line.pullNumber) || line.pullNumber <= 0
  ) return null;
  return {
    kind: PRIVATE_GATE_COMMENT_FAILURE_KIND,
    pullNumber: line.pullNumber,
  };
}

export function privateGateCommentFailureText(pullNumber: number): string {
  return "Private gate verdict comment unavailable for pull request #" +
    pullNumber + ".";
}
