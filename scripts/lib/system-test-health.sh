# shellcheck shell=bash

# A failed readiness prerequisite must stop the scenario before it mutates
# service state. Call directly under set -e, outside the accumulating check.
wait_for_api() {
  local api_url=$1 attempts=$2 phase=$3 attempt
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if curl -fsS --max-time 2 "$api_url/healthz" >/dev/null 2>&1; then
      return 0
    fi
    if ((attempt < attempts)); then sleep 0.2; fi
  done
  echo "FAIL Product Service not ready $phase after $attempts health checks" >&2
  return 1
}
