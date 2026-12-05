#!/usr/bin/env bash
# Usage: scripts/check-prod-env.sh <env-file> [example-file]
# Checks that every key in the REQUIRED block of .env.production.example exists in <env-file>
# with a non-empty value, and that PUBLISH_DRY_RUN=true. Prints key names only, never values.
set -euo pipefail
env_file=${1:?usage: check-prod-env.sh <env-file> [example-file]}
example=${2:-$(dirname "$0")/../.env.production.example}
[ -r "$env_file" ] || { echo "check-prod-env: cannot read $env_file" >&2; exit 1; }

required=$(awk '/^# ---- REQUIRED ----/{on=1; next} /^# ---- OPTIONAL ----/{on=0} on && /^[A-Z][A-Z0-9_]*=/{sub(/=.*/, ""); print}' "$example")
[ -n "$required" ] || { echo "check-prod-env: no required keys found in $example" >&2; exit 1; }

declare -A value_present=()
dry_run=""
while IFS= read -r line || [ -n "$line" ]; do
  line=${line#export }
  [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
  key=${BASH_REMATCH[1]}
  val=${BASH_REMATCH[2]}
  val=${val%$'\r'}
  val=${val#\"}; val=${val%\"}; val=${val#\'}; val=${val%\'}
  if [ -n "${val//[[:space:]]/}" ]; then value_present[$key]=1; else value_present[$key]=""; fi
  [ "$key" = PUBLISH_DRY_RUN ] && dry_run=$val
done < "$env_file"

missing=()
for key in $required; do
  [ "${value_present[$key]:-}" = 1 ] || missing+=("$key")
done
status=0
if [ ${#missing[@]} -gt 0 ]; then
  echo "check-prod-env: missing or empty: ${missing[*]}" >&2
  status=1
fi
if [ "$dry_run" != "true" ]; then
  echo "check-prod-env: PUBLISH_DRY_RUN must be exactly 'true'" >&2
  status=1
fi
[ $status -eq 0 ] && echo "check-prod-env: $(wc -w <<<"$required" | tr -d ' ') required keys present"
exit $status
