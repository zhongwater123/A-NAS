#!/usr/bin/env bash
# Fetches the packages pinned in LOCK into DIR/<sha256>/ and prints their
# paths. The default lock pins Docker and Caddy (ADR 0015). A-NAS's signed
# repository carries these files (scripts/release.sh), and the system test
# installs them (scripts/system-test.sh). Each is checked against its pinned
# size and SHA-256; one already in DIR, as a CI cache or the release content
# store keeps it, is reused once it passes the same check.
#
# Usage: scripts/fetch-upstream-packages.sh [DIR [LOCK]]
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
lock=${2:-$repo/deploy/upstream/packages.json}
architecture=$(jq -r '.architecture // empty' "$lock")
mkdir -p "${1:-$repo/build/upstream}"
out=$(cd "${1:-$repo/build/upstream}" && pwd)
# pinned FILE SIZE SHA256: FILE has this size and SHA-256.
pinned() {
  [[ -f "$1" && "$(stat -c %s "$1")" == "$2" ]] &&
    printf '%s  %s\n' "$3" "$1" | sha256sum --check --quiet - >/dev/null 2>&1
}

# check_architecture FILE PIN_PATH: also verify the architecture when pinned.
check_architecture() {
  [[ -n "$architecture" ]] || return 0
  local package_arch
  package_arch=$(dpkg-deb --field "$1" Architecture)
  if [[ "$package_arch" != "$architecture" && "$package_arch" != all ]]; then
    echo "wrong architecture in $lock: $2 ($package_arch)" >&2
    return 4
  fi
}

jq -r '.packages[] | [.source, .file, .sizeBytes, .sha256] | @tsv' "$lock" |
  while IFS=$'\t' read -r source file size sha; do
    uri=$(jq -er --arg source "$source" '.sources[$source].uri' "$lock")
    name=${file##*/}
    if [[ ! "$sha" =~ ^[0-9a-f]{64}$ || ! "$size" =~ ^[0-9]+$ || "$uri" != https://* ||
      ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9.+~_-]*\.deb$ || "$file" == *..* ]]; then
      echo "invalid entry in $lock: $file" >&2
      exit 2
    fi
    target=$out/$sha/$name
    if pinned "$target" "$size" "$sha"; then
      check_architecture "$target" "$file"
    else
      install -d "$out/$sha"
      (
        # Release and test builds may share the cache. Each attempt owns its
        # temporary pathname, and nothing reaches the cache before all checks.
        incoming=$(mktemp -d "$out/$sha/.incoming.XXXXXXXX")
        trap 'rm -rf -- "$incoming"' EXIT
        download=$incoming/$name
        curl --fail --location --silent --show-error --proto '=https' --retry 3 --output "$download" "$uri/$file"
        if ! pinned "$download" "$size" "$sha"; then
          echo "the downloaded package does not match $lock: $uri/$file" >&2
          exit 4
        fi
        check_architecture "$download" "$file"
        mv -fT -- "$download" "$target"
      )
    fi
    echo "$target"
  done
