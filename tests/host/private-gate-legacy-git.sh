#!/bin/bash
set -euo pipefail
root=$(dirname -- "$0")
args=()
for arg; do
  if [[ -f "$root/state-url" && "$arg" == "$(<"$root/state-url")" ]]; then
    args+=("$root/state-remote")
    continue
  fi
  case "$arg" in
    https://github.com/fixture-org/example.git) args+=("$root/target");;
    http://*|https://*|ssh://*) exit 79;;
    *) args+=("$arg");;
  esac
done
exec /usr/bin/git "${args[@]}"
