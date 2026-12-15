#!/usr/bin/env bash

# The four lines are the complete format emitted by make check. Compare the
# whole file so a second value (even an empty one) cannot be ignored.
verify_release_receipt() {
  local build=$1 commit=$2 version=$3 api agent
  [[ -n "$commit" && -n "$version" ]] || return 1
  api=$(sha256sum <"$build/anas-api") || return 1
  agent=$(sha256sum <"$build/anas-host-agent") || return 1
  printf 'commit=%s\nproduct_version=%s\napi_sha256=%s\nhost_agent_sha256=%s\n' \
    "$commit" "$version" "${api%% *}" "${agent%% *}" | cmp -s -- "$build/.validated-build" -
}
