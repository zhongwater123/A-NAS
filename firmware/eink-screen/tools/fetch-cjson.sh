#!/usr/bin/env bash
# Fetches the cJSON that the e-ink firmware's native tests compile
# (firmware/eink-screen/tools/test_network_native.py, make firmware-test):
# cJSON.c and cJSON.h at the commit ESP-IDF v5.4.4 pins as its
# components/json/cJSON submodule, the same code the firmware is built with.
# Both are checked against their SHA-256 before they are used. They stay in
# build/cjson/<commit>/, which a later run reuses once the files pass the same
# check; the directory's path is printed, for CJSON_DIR.
#
# Usage: firmware/eink-screen/tools/fetch-cjson.sh
set -euo pipefail

# cJSON 1.7.19, ESP-IDF v5.4.4's submodule commit.
commit=c859b25da02955fef659d658b8f324b5cde87be3
declare -A sha256=(
  [cJSON.c]=298581a04a36c0165da4b0aade235c23088cb2faa58651d720ea2f3706ed0b0d
  [cJSON.h]=25b0145150d500498e4d209cec69c18c42cf818bffcc54690be3b895a2a16dee
)

repo=$(cd "$(dirname "$0")/../../.." && pwd)
out=$repo/build/cjson/$commit
# pinned DIR: both files in DIR match their SHA-256.
pinned() {
  local file
  for file in "${!sha256[@]}"; do
    if [[ ! -f "$1/$file" ]] ||
      ! printf '%s  %s\n' "${sha256[$file]}" "$1/$file" | sha256sum --check --quiet - >/dev/null 2>&1; then
      return 1
    fi
  done
}

if pinned "$out"; then
  echo "$out"
  exit 0
fi
mkdir -p "$repo/build/cjson"
incoming=$(mktemp -d "$repo/build/cjson/.incoming-XXXXXX")
trap 'rm -rf -- "$incoming"' EXIT
for file in "${!sha256[@]}"; do
  curl --fail --location --silent --show-error --proto '=https' --retry 3 \
    --output "$incoming/$file" "https://raw.githubusercontent.com/DaveGamble/cJSON/$commit/$file"
done
if ! pinned "$incoming"; then
  echo "the downloaded cJSON does not match its SHA-256 (commit $commit)" >&2
  exit 4
fi
rm -rf -- "$out"
mv -T -- "$incoming" "$out"
trap - EXIT
echo "$out"
