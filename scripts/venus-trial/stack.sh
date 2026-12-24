#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
export TRIAL_SOURCE TRIAL_ROOT TRIAL_UID TRIAL_GID
TRIAL_SOURCE=$(cd "$here/../.." && pwd)
: "${TRIAL_ROOT:?Set the absolute private trial directory}"
: "${TRIAL_IMAGE:?Set a verified Debian 13 image ID}"
TRIAL_UID=$(id -u)
TRIAL_GID=$(id -g)
export TRIAL_RUNTIME="${TRIAL_RUNTIME:-$TRIAL_ROOT/runtime}"
export TRIAL_DEPS="${TRIAL_DEPS:?}" TRIAL_MODEL="${TRIAL_MODEL:?}" TRIAL_CONTENT="${TRIAL_CONTENT:?}" TRIAL_DESCRIBE_FILE="${TRIAL_DESCRIBE_FILE:?}"
export TRIAL_CATALOG="${TRIAL_CATALOG:-$TRIAL_CONTENT/catalog}"
if [[ "$1" == prepare ]]; then
  mkdir -p "$TRIAL_ROOT/data/development-volume/videocut/catalog"
  mkdir -p "$TRIAL_ROOT"/{model,plan,mcp,settings,vault,bin,access,compute,vision,wrap}
  mkdir -p "$TRIAL_CONTENT"/{jd,jd-deps}
  if [[ ! -e "$TRIAL_ROOT/wrap/key" ]]; then
    (set -C; head -c32 /dev/urandom >"$TRIAL_ROOT/wrap/key")
  fi
  test "$(stat -c %a "$TRIAL_ROOT/wrap/key")" = 600
  test -s "$TRIAL_DESCRIBE_FILE"
  test "$(stat -c %a "$TRIAL_DESCRIBE_FILE")" = 600
  test -s "$TRIAL_CATALOG/catalog.json"
  bash "$here/hermes/prepare.sh"
  exit
fi
files=(-f "$here/compose.yaml" -f "$here/hermes/compose.yaml")
if [[ -n ${TRIAL_HOST:-} ]]; then
  [[ $TRIAL_HOST == 10.* || $TRIAL_HOST == 192.168.* || $TRIAL_HOST =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]]
  ip -4 -o address show | awk '{split($4,a,"/"); print a[1]}' | grep -Fx "$TRIAL_HOST" >/dev/null
  files+=(-f "$here/lan.yaml")
fi
exec docker compose --project-name dev-gy-venus-stack "${files[@]}" "$@"
