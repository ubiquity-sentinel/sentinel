#!/usr/bin/env bash
# Usage estimate shared by private supervisor pacing and on-demand admission.
set -euo pipefail

unavailable() {
  printf '%s\n' "$1" >&2
  exit 1
}
number() {
  [[ "$1" =~ ^(0|[1-9][0-9]*)$ ]] || unavailable "unreadable $2"
}

month=${1:-}
[[ "$month" =~ ^[0-9]{4}-(0[1-9]|1[0-2])-01$ ]] || unavailable "the UTC month is unreadable"
used=0
if [[ -n "${SENTINEL_PRIVATE_GATE_ENROLLMENT:-}" ]]; then
  export -n SENTINEL_SUPERVISOR_APP_PRIVATE_KEY
fi
for workflow in supervisor.yml ci.yml agent-jobs.yml agent-jobs-cleanup.yml; do
  ids=$(gh api --paginate "repos/$GH_REPO/actions/workflows/$workflow/runs?created=%3E%3D$month&per_page=100" --jq '.workflow_runs[].id' 2>/dev/null) || unavailable "this month's $workflow runs are unreadable"
  for run in $ids; do
    number "$run" "$workflow run id"
    durations=$(gh api --paginate "repos/$GH_REPO/actions/runs/$run/jobs?filter=all&per_page=100" --jq '
      .jobs[] |
      select(.started_at != null and .completed_at != null and .conclusion != "skipped") |
      (if any(.labels[]; startswith("macos-")) then 10
       elif any(.labels[]; startswith("windows-")) then 2
       elif any(.labels[]; startswith("ubuntu-")) then 1
       else error("unknown hosted runner") end) as $multiplier |
      (((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601) + 59) / 60 | floor) * $multiplier
    ' 2>/dev/null) || unavailable "the jobs of run $run are unreadable"
    for minutes in $durations; do
      number "$minutes" "job minutes of run $run"
      used=$((used + minutes))
    done
  done
done
for workflow in private-daily.yml private-sync.yml; do
  runs=$(gh api "repos/$GH_REPO/actions/workflows/$workflow/runs?created=%3E%3D$month&per_page=1" --jq .total_count 2>/dev/null) || unavailable "this month's $workflow runs are unreadable"
  number "$runs" "$workflow run count"
  used=$((used + runs))
done
if [[ -n "${SENTINEL_PRIVATE_GATE_ENROLLMENT:-}" ]]; then
  gate_usage=$(SENTINEL_SUPERVISOR_APP_PRIVATE_KEY="${SENTINEL_SUPERVISOR_APP_PRIVATE_KEY:-}" \
    deno run --frozen --no-prompt --allow-net=api.github.com \
    --allow-env=GITHUB_REPOSITORY,SENTINEL_PRIVATE_GATE_ENROLLMENT,SENTINEL_SUPERVISOR_APP_PRIVATE_KEY \
    ops/private-gate-minutes-main.ts "$month" 2>/dev/null) || gate_usage=
  document_fault="Invalid private gate enrollment document. Private target merges are on hold."
  if [[ "$gate_usage" == "$document_fault" ]]; then
    printf '%s\n' "$document_fault" >&2
    printf '%s\n' "$used"
    exit 1
  fi
  if [[ "$gate_usage" =~ ^(0|[1-9][0-9]*)\ (complete|partial)$ ]]; then
    used=$((used + BASH_REMATCH[1]))
    gate_status=${BASH_REMATCH[2]}
  else
    gate_status=partial
  fi
  if [[ "$gate_status" == partial ]]; then
    printf 'gate monthly Actions minutes estimate is partial (measured subtotal=%s)\n' "$used" >&2
    printf '%s\n' "$used"
    exit 1
  fi
fi
printf '%s\n' "$used"
