#!/bin/bash
# Extract the CPU vision subset from the product lock on Debian 13.
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/../.." && pwd)
: "${TRIAL_MODEL:?}" "${TRIAL_DEPS:?}"
# shellcheck disable=SC1091
source "$repo/scripts/lib/content.sh"
file_matches_pin "$TRIAL_MODEL" "$repo/deploy/models/embeddinggemma-2-740m.json"
[[ ! -e "$TRIAL_DEPS" ]] || { echo "Use a fresh TRIAL_DEPS directory" >&2; exit 1; }
lock=$(mktemp)
trap 'rm -f "$lock"' EXIT
awk '/^[[:alnum:]]/ {
  keep=($0 ~ /^(absl-py|certifi|truststore|contourpy|cycler|flatbuffers|fonttools|kiwisolver|matplotlib|mediapipe|numpy|opencv-contrib-python-headless|packaging|pillow|protobuf|pyparsing|python-dateutil|six|typing-extensions)==/)
} keep {print}' "$repo/ai/requirements.txt" > "$lock"
uv pip install --python 3.13 --no-deps --require-hashes --only-binary=:all: \
  --target "$TRIAL_DEPS" --link-mode=copy -r "$lock"
