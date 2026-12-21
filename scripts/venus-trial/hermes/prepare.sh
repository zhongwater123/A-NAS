#!/bin/bash
# Run as the trial's unprivileged account before compose up.
set -euo pipefail
umask 077
: "${TRIAL_SOURCE:?}" "${TRIAL_ROOT:?}" "${TRIAL_RUNTIME:?}"
lib=$TRIAL_SOURCE/ai/assistant
h=$TRIAL_ROOT/hermes
if [[ ! -d "$TRIAL_RUNTIME" ]]; then
  digest=$(jq -er '.sha256' "$lib/runtime.json")
  archive=/opt/anas/assets/assistant-runtimes/$digest/runtime.tar.gz
  printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
  stage=$(mktemp -d "$TRIAL_ROOT/hermes-extract.XXXXXXXX")
  tar --no-same-owner -xzf "$archive" -C "$stage"
  mv -T "$stage/spike" "$TRIAL_RUNTIME"
  rmdir "$stage"
fi
test -L "$TRIAL_RUNTIME/venv/bin/python"
test -f "$TRIAL_RUNTIME/src/SOUL.md"
mkdir -p "$h"/{state/tokens,login,round,managed,bridge,home,files,empty}
mkdir -p "$TRIAL_ROOT"/{plan,mcp,model}
mkdir -p "$TRIAL_ROOT/mcp/round" "$h/lib"/{runtime,managed-plan}
cp "$lib"/{assistant-start.sh,wait-port.sh,serve_nondumpable.py,anas_videocut_mcp.py,anas_window_call.py} "$h/lib/"
touch "$h/empty.env" "$h/login/config.yaml"
# shellcheck disable=SC1091
source "$TRIAL_SOURCE/scripts/lib/assistant-units.sh"
derive_plan_policy "$lib/managed-config.yaml" "$lib/videocut-mcp.yaml" "$h/managed/full.yaml"
# The trial mounts neither the NAS filesystem nor the desktop sockets.
# Expose only the planning server, even at MCP discovery.
sed -e '/^  anas:$/,/^skills:$/ { /^skills:$/!d; }' -e 's/^  auto_load:.*/  auto_load: []/' \
  "$h/managed/full.yaml" > "$h/managed/config.yaml"
grep -q '^  videocut:$' "$h/managed/config.yaml"
grep -q '^skills:$' "$h/managed/config.yaml"
if grep -qE '^  (anas|desktop|companion):$' "$h/managed/config.yaml"; then
  echo 'unexpected MCP policy in trial' >&2
  exit 1
fi
