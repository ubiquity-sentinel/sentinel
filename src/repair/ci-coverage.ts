/**
 * Required CI coverage (sentinel issue #154): which checks a head is expected
 * to report before its CI may read green.
 *
 * The CI gates judge the check runs that exist, and GitHub creates a check run
 * only when its job starts: a job with `needs:` (ai.ubq.fi's
 * `verify-artifact`, which needs `validate`, `mac-containment` and
 * `darwin-native`) has none until its dependencies finish, so a head read in
 * that window showed three of three runs green while the required fourth did
 * not exist yet (live: H1 f0008beb62 on PR 1064, five seconds). The base the
 * head is tested against ran the same workflow, so its check names are the
 * expected ones; but a base also carries checks no pull request head ever
 * runs (sentinel `development` holds a `dispatch` run from every five-minute
 * schedule, each in its own suite), so only the base's check suites that share
 * a check name with the head count: every name of such a suite must be on the
 * head. A base check without a suite (a commit status) is never expected.
 *
 * A matrix job whose job-level `if:` is false never expands its matrix. GitHub
 * reports one completed `skipped` check run whose name is the literal template
 * (`robustness (${{ matrix.target }})`) instead of the concrete job names a
 * push to the base produced (`robustness (base64)`, ...). Such a placeholder
 * covers exactly the base-suite names that match its literal name around the
 * expressions; it covers nothing when it is not completed `skipped`, and a
 * missing name with no matching placeholder is still absent. The CI-executable
 * success rule is separate (`ci-success-rule.ts`): a skipped placeholder is
 * never a successful job there.
 *
 * Pure and shared: the runtime's CI-first review gate and carried delivery
 * steps (`GitHubCheckV1`) and the launcher's foreign green read (raw check
 * runs) apply this one rule.
 */

/** One observed check: its name and, for a check run, its suite id and state. */
export interface CoverageCheckV1 {
  readonly name: string;
  readonly suite?: number | null;
  /**
   * Present when the caller read a check run. A completed `skipped` run whose
   * name still holds a `${{ ... }}` matrix expression is GitHub's placeholder
   * for a matrix job its own `if:` skipped before expansion.
   */
  readonly status?: string | null;
  readonly conclusion?: string | null;
}

/** A completed skipped matrix placeholder split around its expressions. */
interface MatrixPlaceholderV1 {
  /** Literal name segments before, between and after the expressions. */
  readonly literals: readonly string[];
}

/**
 * The placeholder pattern of one head check, or null. Only a completed
 * `skipped` check with at least one matrix expression in its name qualifies:
 * a running, successful or failed placeholder is not evidence that GitHub
 * skipped the whole matrix, and a name with no expression has no pattern.
 */
function matrixPlaceholder(
  check: CoverageCheckV1,
): MatrixPlaceholderV1 | null {
  if (check.status !== "completed" || check.conclusion !== "skipped") {
    return null;
  }
  const expression = /\$\{\{(.*?)\}\}/g;
  const literals: string[] = [];
  let offset = 0;
  let matrix = false;
  for (const match of check.name.matchAll(expression)) {
    if (match.index === undefined) return null;
    if (/\bmatrix\b/.test(match[1])) matrix = true;
    literals.push(check.name.slice(offset, match.index));
    offset = match.index + match[0].length;
  }
  if (!matrix) return null;
  literals.push(check.name.slice(offset));
  return { literals };
}

/**
 * Whether `name` has the placeholder's literal segments in order. A name made
 * only of expressions has no literal family to match; it covers nothing even
 * though every empty prefix and suffix would otherwise match.
 */
function matchesPlaceholder(
  name: string,
  placeholder: MatrixPlaceholderV1,
): boolean {
  if (!placeholder.literals.some((literal) => literal.length > 0)) return false;
  const [first, ...rest] = placeholder.literals;
  if (!name.startsWith(first)) return false;
  let offset = first.length;
  const suffix = rest.pop();
  if (suffix === undefined) return false;
  for (const literal of rest) {
    const found = name.indexOf(literal, offset);
    if (found < 0) return false;
    offset = found + literal.length;
  }
  return name.length >= offset + suffix.length && name.endsWith(suffix);
}

/**
 * The expected check names `head` does not report, sorted: every name of each
 * suite of `base` that shares at least one check name with `head`, minus the
 * names `head` reports (in any state; the caller judges their conclusions) and
 * minus the names a completed skipped matrix placeholder covers. Empty when
 * the head reports every expected check, or when no base suite shares a name
 * with it.
 */
export function missingExpectedChecks(
  head: readonly CoverageCheckV1[],
  base: readonly CoverageCheckV1[],
): string[] {
  const reported = new Set(head.map((check) => check.name));
  const suites = new Map<number, Set<string>>();
  for (const check of base) {
    if (check.suite === undefined || check.suite === null) continue;
    const names = suites.get(check.suite) ?? new Set<string>();
    names.add(check.name);
    suites.set(check.suite, names);
  }
  const placeholders = head
    .map(matrixPlaceholder)
    .filter((placeholder): placeholder is MatrixPlaceholderV1 =>
      placeholder !== null
    );
  const missing = new Set<string>();
  for (const names of suites.values()) {
    if (![...names].some((name) => reported.has(name))) continue;
    for (const name of names) {
      if (reported.has(name)) continue;
      if (
        placeholders.some((placeholder) =>
          matchesPlaceholder(name, placeholder)
        )
      ) continue;
      missing.add(name);
    }
  }
  return [...missing].sort();
}
