#!/usr/bin/env bash
set -euo pipefail

missing=()
for name in KOYEB_TOKEN KOYEB_SERVICE EXPECTED_DEPLOYMENT_SHA; do
  if [ -z "${!name:-}" ]; then
    missing+=("$name")
  fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  printf '::error::MAST Worker/API smoke cannot run. Missing required configuration: %s\n' "${missing[*]}" >&2
  exit 1
fi
if [[ ! "$EXPECTED_DEPLOYMENT_SHA" =~ ^[[:xdigit:]]{40}$ ]]; then
  echo '::error::Expected MAST deployment SHA must be a full 40-digit hex commit.' >&2
  exit 1
fi

# The Koyeb CLI requires terminal stdin even when the remote command itself
# does not need input. `script` provides a PTY and preserves the exit status.
# Quoting the command here keeps the service and SHA as shell variables in the
# child process, never as interpolated shell source or printed credentials.
# The Worker reads its HIVE/RAMS keys from Koyeb and checks its Git SHA first.
if [ "${1:-}" = "--own-deployment-heartbeat" ] && [ "$#" -eq 1 ]; then
  script -q -e -c 'koyeb services exec "$KOYEB_SERVICE" node -- /app/scripts/ecosystemSmoke.js --worker "$EXPECTED_DEPLOYMENT_SHA" --own-deployment-heartbeat' /dev/null < /dev/null
elif [ "${1:-}" = "--skip-production-manager" ]; then
  script -q -e -c 'koyeb services exec "$KOYEB_SERVICE" env ECOSYSTEM_SMOKE_RETRY_ATTEMPTS="${ECOSYSTEM_SMOKE_RETRY_ATTEMPTS:-12}" ECOSYSTEM_SMOKE_RETRY_DELAY_MS="${ECOSYSTEM_SMOKE_RETRY_DELAY_MS:-5000}" node -- /app/scripts/ecosystemSmoke.js --worker "$EXPECTED_DEPLOYMENT_SHA" --skip-production-manager' /dev/null < /dev/null
elif [ "$#" -eq 0 ]; then
  script -q -e -c 'koyeb services exec "$KOYEB_SERVICE" env ECOSYSTEM_SMOKE_RETRY_ATTEMPTS="${ECOSYSTEM_SMOKE_RETRY_ATTEMPTS:-12}" ECOSYSTEM_SMOKE_RETRY_DELAY_MS="${ECOSYSTEM_SMOKE_RETRY_DELAY_MS:-5000}" node -- /app/scripts/ecosystemSmoke.js --worker "$EXPECTED_DEPLOYMENT_SHA"' /dev/null < /dev/null
else
  echo "::error::Usage: run_koyeb_worker_smoke.sh [--skip-production-manager | --own-deployment-heartbeat]" >&2
  exit 2
fi
