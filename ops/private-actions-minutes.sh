#!/usr/bin/env bash
# Month-to-date Actions compute spend in USD, shared by private supervisor
# pacing and on-demand admission. The legacy filename is kept because the
# protected workflows call it directly.
set -euo pipefail
if [[ -n "${SENTINEL_PRIVATE_GATE_ENROLLMENT:-}" ]]; then
  export -n SENTINEL_SUPERVISOR_APP_PRIVATE_KEY || true
fi

unavailable() {
  printf '%s\n' "$1" >&2
  exit 1
}
decimal() {
  [[ "$1" =~ ^(0|[1-9][0-9]*)\.[0-9]{6}$ ]] || unavailable "unreadable $2"
}
rate() {
  jq -r --arg runner "$1" '.runnerUsdPerMinute[$runner] // empty' \
    ops/private-actions-rates.json 2>/dev/null
}
add() {
  awk -v total="$1" -v minutes="$2" -v rate="$3" \
    'BEGIN { printf "%.6f\n", total + minutes * rate }'
}

month=${1:-}
[[ "$month" =~ ^[0-9]{4}-(0[1-9]|1[0-2])-01$ ]] || unavailable "the UTC month is unreadable"
spend=

# The enhanced billing usage endpoint is authoritative when the token can read
# organization billing. GitHub App installation tokens need organization
# Administration read; the workflow token normally cannot, so fall through to
# the same per-job rates over this repository's completed Actions jobs.
org=${GH_REPO%%/*}
year=${month%%-*}
month_number=${month#*-}
month_number=${month_number%-01}
usage=$(gh api --paginate --slurp \
  "organizations/$org/settings/billing/usage?year=$year&month=$month_number" \
  2>/dev/null) || usage=
if [[ -n "$usage" ]]; then
  billed=$(jq -r '
    [.[] | .usageItems[] |
      select(.product == "actions") |
      select(.sku != "Actions storage") |
      .grossAmount] | add // 0
  ' <<<"$usage" 2>/dev/null) || billed=
  if [[ -n "$billed" && "$billed" =~ ^-?[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$ ]]; then
    spend=$(awk -v value="$billed" 'BEGIN { printf "%.6f\n", value }')
  fi
else
  spend=
fi

if [[ -z "$spend" ]]; then
  spend=0.000000
  for workflow in supervisor.yml ci.yml agent-jobs.yml agent-jobs-cleanup.yml private-daily.yml private-sync.yml; do
    ids=$(gh api --paginate \
      "repos/$GH_REPO/actions/workflows/$workflow/runs?created=%3E%3D$month&per_page=100" \
      --jq '.workflow_runs[].id' 2>/dev/null) ||
      unavailable "this month's $workflow runs are unreadable"
    for run in $ids; do
      [[ "$run" =~ ^[1-9][0-9]*$ ]] || unavailable "unreadable $workflow run id"
      rows=$(gh api --paginate \
        "repos/$GH_REPO/actions/runs/$run/jobs?filter=all&per_page=100" \
        --jq '
          .jobs[] |
          select(.started_at != null and .completed_at != null and .conclusion != "skipped") |
          (if any(.labels[]; startswith("macos-")) then "macos-arm64"
           elif any(.labels[]; . == "ubuntu-24.04-arm" or . == "ubuntu-26.04-arm") then "linux-arm64"
           elif any(.labels[]; startswith("ubuntu-")) then "linux-x64"
           else error("unknown hosted runner") end) as $runner |
          (((.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601) + 59) / 60 | floor) as $minutes |
          [$minutes, $runner] | @tsv
        ' 2>/dev/null) || unavailable "the jobs of run $run are unreadable"
      while IFS=$'\t' read -r minutes runner; do
        [[ -n "$minutes" ]] || continue
        [[ "$minutes" =~ ^(0|[1-9][0-9]*)$ ]] || unavailable "job minutes of run $run are unreadable"
        unit=$(rate "$runner")
        [[ -n "$unit" ]] || unavailable "the runner rate is unreadable"
        spend=$(add "$spend" "$minutes" "$unit")
      done <<<"$rows"
    done
  done
fi

if [[ -n "${SENTINEL_PRIVATE_GATE_ENROLLMENT:-}" ]]; then
  gate_usage=$(SENTINEL_SUPERVISOR_APP_PRIVATE_KEY="${SENTINEL_SUPERVISOR_APP_PRIVATE_KEY:-}" \
    deno run --frozen --no-prompt --allow-net=api.github.com \
    --allow-env=GITHUB_REPOSITORY,SENTINEL_PRIVATE_GATE_ENROLLMENT,SENTINEL_SUPERVISOR_APP_PRIVATE_KEY \
    ops/private-gate-minutes-main.ts "$month" 2>/dev/null) || gate_usage=
  document_fault="Invalid private gate enrollment document. Private target merges are on hold."
  if [[ "$gate_usage" == "$document_fault" ]]; then
    printf '%s\n' "$document_fault" >&2
    printf '%s\n' "$spend"
    exit 1
  fi
  if [[ "$gate_usage" =~ ^(0|[1-9][0-9]*)\ (complete|partial)$ ]]; then
    gate_minutes=${BASH_REMATCH[1]}
    gate_status=${BASH_REMATCH[2]}
    gate_rate=$(jq -r '.gateWeightedMinuteUsd' ops/private-actions-rates.json 2>/dev/null) || gate_rate=
    [[ -n "$gate_rate" ]] || unavailable "the private gate rate is unreadable"
    spend=$(add "$spend" "$gate_minutes" "$gate_rate")
  else
    gate_status=partial
  fi
  if [[ "$gate_status" == partial ]]; then
    printf 'gate monthly Actions spend estimate is partial (measured subtotal=%s)\n' "$spend" >&2
    printf '%s\n' "$spend"
    exit 1
  fi
fi

decimal "$spend" "month-to-date Actions spend"
printf '%s\n' "$spend"
