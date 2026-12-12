#!/bin/bash
set -euo pipefail
root=$(dirname -- "$0")
if [[ "$GH_TOKEN" == agent-job-native-fixture ]]; then
  [[ ! -v SENTINEL_PRIVATE_GATE_ENROLLMENT ]]
else
  [[ "$GH_TOKEN" == supervisor-native-fixture ]]
  [[ -z "${SENTINEL_PRIVATE_GATE_ENROLLMENT:-}" ]]
fi
printf '%s\n' "native" >> "$root/minutes-calls"
case "$*" in
  *'/settings/billing/usage'*)
    if [[ -f "$root/hold" ]]; then gross=12.000000; else gross=0.030000; fi
    printf '%s\n' "[{\"usageItems\":[{\"product\":\"actions\",\"sku\":\"Actions Linux\",\"grossAmount\":\"$gross\"}]}]";;
  *'/actions/workflows/supervisor.yml/runs?status='*) printf '0\n';;
  *'/check-runs?check_name=test-local'*) printf 'green\n';;
  "workflow run supervisor.yml --repo $GH_REPO --ref sentinel-supervisor")
    printf '%s\n' "fixture supervisor dispatch";;
  *'/actions/workflows/supervisor.yml/runs?'*) printf '12\n';;
  *'/actions/runs/12/jobs?'*)
    if [[ -f "$root/hold" ]]; then printf '1999\n'; else printf '2\n'; fi;;
  *'/actions/workflows/private-daily.yml/runs?'*) printf '3\n';;
  *'/actions/workflows/private-sync.yml/runs?'*) printf '4\n';;
  *'/actions/workflows/ci.yml/runs?'*|*'/actions/workflows/agent-jobs.yml/runs?'*|*'/actions/workflows/agent-jobs-cleanup.yml/runs?'*) ;;
  *) exit 80;;
esac
