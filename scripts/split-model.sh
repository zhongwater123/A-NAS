#!/usr/bin/env bash
# Cuts a model in the release content store into parts with llama.cpp's
# gguf-split, so that each content package of it stays under GitHub's 2 GiB
# limit for a release file (docs/decisions/2026-11-11-update-hosting.md).
# llama-server loads a model in parts from its first part. The parts go
# beside the model in CONTENT/models/<sha256>/, and the manifest lists them by
# size and SHA-256 (scripts/lib/content.sh model_files). For a manifest that
# lists them already, the parts are made again and must come out the same.
#
# The tool is llama-gguf-split from the llama.cpp build that
# deploy/llama/llama.json pins, taken from CONTENT/llama (scripts/fetch-llama.sh).
#
# Usage: scripts/split-model.sh MANIFEST CONTENT
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 MANIFEST CONTENT" >&2
  exit 2
fi
repo=$(cd "$(dirname "$0")/.." && pwd)
manifest=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
content=$(cd "$2" && pwd)
# Each part well under 2 GiB, with room for the package around it.
max_size=1800M
limit=$((2 * 1024 * 1024 * 1024 - 64 * 1024 * 1024))

# shellcheck source=lib/content.sh
. "$repo/scripts/lib/content.sh"
manifest_hash=$(sha256sum <"$manifest")
sha=$(pin_field "$manifest" sha256)
file=$(pin_field "$manifest" file)
[[ "$file" == *.gguf ]] || { echo "$manifest: gguf-split cuts .gguf files, not $file" >&2; exit 2; }
source=$content/models/$sha/$file
file_matches "$source" "$(pin_field "$manifest" sizeBytes)" "$sha" || { echo "missing or not as pinned: $source" >&2; exit 2; }
llama=$repo/deploy/llama/llama.json
tarball=$content/llama/$(pin_field "$llama" sha256)/$(pin_field "$llama" file)
file_matches "$tarball" "$(pin_field "$llama" sizeBytes)" "$(pin_field "$llama" sha256)" ||
  { echo "missing or not as pinned: $tarball (scripts/fetch-llama.sh)" >&2; exit 2; }

# The parts are as large as the model: they are made in /var/tmp, not in a
# /tmp that may be a small tmpfs.
work=$(mktemp -d "${ANAS_CONTENT_WORK:-/var/tmp}/a-nas-split.XXXXXX")
publish_dir='' manifest_dir=''
trap 'rm -rf -- "$work"; [[ -z $publish_dir ]] || rm -rf -- "$publish_dir"; [[ -z $manifest_dir ]] || rm -rf -- "$manifest_dir"' EXIT
directory=$(pin_field "$llama" directory)
tar -C "$work" --no-same-owner -xzf "$tarball" "$directory"
mkdir "$work/parts"
"$work/$directory/llama-gguf-split" --split --split-max-size "$max_size" "$source" "$work/parts/${file%.gguf}" >"$work/split.log" 2>&1 ||
  { tail -n 20 "$work/split.log" >&2; exit 1; }

parts='[]'
part_files=("$work"/parts/*.gguf)
count=${#part_files[@]}
((count > 1)) || { echo "$file needs at least two split parts" >&2; exit 2; }
for i in "${!part_files[@]}"; do
  part=${part_files[i]}
  printf -v expected '%s-%05d-of-%05d.gguf' "${file%.gguf}" "$((i+1))" "$count"
  [[ "${part##*/}" == "$expected" && -s "$part" && -f "$part" ]] ||
    { echo "missing or empty model part: $expected" >&2; exit 1; }
  size=$(stat -c %s "$part")
  ((size < limit)) || { echo "$(basename "$part") has $size bytes: more than a release file may" >&2; exit 1; }
  checksum=$(sha256sum <"$part")
  digest=${checksum%% *}
  [[ $digest =~ ^[0-9a-f]{64}$ ]] || { echo "invalid SHA-256 for $part" >&2; exit 1; }
  parts=$(jq -c --arg file "${part##*/}" --argjson size "$size" --arg sha "$digest" \
    '. + [{file: $file, sizeBytes: $size, sha256: $sha}]' <<<"$parts")
done

has_parts=$(jq 'has("parts")' "$manifest")
if [[ "$has_parts" == true ]]; then
  if [[ "$(jq -c .parts "$manifest")" != "$parts" ]]; then
    echo "the parts differ from the ones $manifest lists: gguf-split did not repeat itself" >&2
    exit 1
  fi
else
  manifest_dir=$(mktemp -d -- "${manifest%/*}/.split-model-manifest.XXXXXX")
  note="llama-gguf-split --split --split-max-size $max_size from llama.cpp $(pin_field "$llama" version) (deploy/llama/llama.json); scripts/split-model.sh"
  jq --argjson parts "$parts" --arg note "$note" '. + {split: $note, parts: $parts}' "$manifest" >"$manifest_dir/manifest.json"
fi

# A failed copy leaves no truncated part at its final name and publishes
# no new pins. Keep only one unfinished copy beside the parts.
for i in "${!part_files[@]}"; do
  part=${part_files[i]}
  target=$content/models/$sha/${part##*/}
  metadata=$(jq -er --argjson i "$i" '.[$i] | [.sizeBytes, .sha256] | @tsv' <<<"$parts")
  read -r size digest <<<"$metadata"
  file_matches "$target" "$size" "$digest" && continue
  if [[ -z $publish_dir ]]; then
    publish_dir=$(mktemp -d -- "${target%/*}/.split-model.XXXXXX")
  fi
  staged=$publish_dir/${part##*/}
  cp -- "$part" "$staged"
  file_matches "$staged" "$size" "$digest" || { echo "copy does not match split part: $target" >&2; exit 1; }
  mv -fT -- "$staged" "$target"
done
current_hash=$(sha256sum <"$manifest")
[[ "$current_hash" == "$manifest_hash" ]] ||
  { echo "$manifest changed while splitting; retry with a stable manifest" >&2; exit 1; }
if [[ -n $manifest_dir ]]; then
  chmod --reference="$manifest" -- "$manifest_dir/manifest.json"
  mv -fT -- "$manifest_dir/manifest.json" "$manifest"
fi
jq -r '.[] | "\(.file) \(.sizeBytes) \(.sha256)"' <<<"$parts"
