# shellcheck shell=bash
# The content a release pins: the AI Worker's models and Python runtime
# (ADR 0016), web search's runtime (ADR 0030), Qdrant (ADR 0028) and the text
# reader's llama.cpp, the AI assistant's Hermes runtime (ADR 0024) and the
# photo service's place table. Each is a Debian package of its own whose name carries
# the content's identity, at version 1 (ADR 0034): a release depends on the
# names it pins, so apt downloads only content that changed, and the content
# of an older release stays installed beside a newer one until apt autoremove.
# The files keep the places the installer gave them under /opt/a-nas.
#
# scripts/build-packages.sh and scripts/build-content-packages.sh source this
# file; it defines variables and functions only. Needs jq.

# The Python of Debian 13, which the runtimes are built for.
TARGET_PYTHON=3.13

# Each model role is ROLE:EXTENSION:MANIFEST, the manifest under
# deploy/models. The AI Worker's unit finds the role's file as
# /usr/lib/a-nas/ai/ROLE.EXTENSION and its manifest as ROLE.json. A bundle,
# a tarball whose manifest lists the members to unpack, is a directory there.
ai_roles=(
  model:litertlm:embeddinggemma-2-740m
  detector:onnx:dfine-m-obj365
  face-detector:onnx:yunet-2026may
  face-embedder:onnx:auraface-v1
  animal-embedder:onnx:dinov2-small
  ocr-model:gguf:qwen3.5-4b-q4_k_m
  ocr-mmproj:gguf:qwen3.5-4b-mmproj-f16
  nsfw-marqo:onnx:nsfw-marqo-384
  nsfw-falconsai:onnx:nsfw-falconsai-224
  face-landmarker:task:mediapipe-face-landmarker
)

# Linked by the Worker for internal evaluation; excluded from release dependencies and images.
# shellcheck disable=SC2034 # Used by build-packages.sh, build-content-packages.sh and system-test.sh.
aesthetic_role=(
  aesthetic-scorer:bundle:qwen35-4b-aesthetic-scorer
)

# pin_field FILE KEY: a field of a pin, failing when it is missing.
pin_field() { jq -er --arg key "$2" '.[$key]' "$1"; }

# file_matches FILE SIZE SHA256: FILE is there with this size and SHA-256.
file_matches() {
  [[ -f "$1" && "$(stat -c %s "$1")" == "$2" ]] &&
    printf '%s  %s\n' "$3" "$1" | sha256sum --check --quiet - >/dev/null 2>&1
}

# file_matches_pin FILE MANIFEST: FILE is the one MANIFEST pins by size and
# SHA-256.
file_matches_pin() { file_matches "$1" "$(pin_field "$2" sizeBytes)" "$(pin_field "$2" sha256)"; }

# package_name TEXT: TEXT as a Debian package name.
package_name() { tr 'A-Z_' 'a-z-' <<<"$1"; }

# model_package MANIFEST: the package of a model.
model_package() {
  echo "a-nas-model-$(package_name "$(pin_field "$1" name)")-$(pin_field "$1" sha256 | cut -c1-12)"
}

# model_files MANIFEST: one line per package of a model, PACKAGE FILE SIZE
# SHA256 separated by tabs. A model the manifest lists in parts, which
# llama.cpp's gguf-split cut so that each package stays under GitHub's 2 GiB
# limit for a file (scripts/split-model.sh), has a package for each part; all
# of them install into the model's directory.
model_files() {
  jq -r --arg base "$(model_package "$1")" '
    if (.parts // []) == [] then [$base, .file, .sizeBytes, .sha256] | @tsv
    else .parts | to_entries[] | ["\($base)-part\(.key + 1)", .value.file, .value.sizeBytes, .value.sha256] | @tsv
    end' "$1"
}

# model_link_file MANIFEST: the file in the model's directory that the AI
# Worker's link points at: the model's file, or its first part, from which
# llama.cpp finds the others. Nothing for a bundle, whose link is the
# directory itself.
model_link_file() { jq -r 'if .members then "" else (.parts // [])[0].file // .file end' "$1"; }

# model_link MANIFEST: where the AI Worker's link for the model points.
model_link() {
  local file
  file=$(model_link_file "$1")
  echo "/opt/a-nas/models/$(pin_field "$1" sha256)${file:+/$file}"
}

# ai_runtime_id REPO: the AI Worker's runtime, named by its lock and Python.
ai_runtime_id() {
  { cat "$1/ai/requirements.txt"; printf 'python=%s\n' "$TARGET_PYTHON"; } | sha256sum | cut -c1-16
}

# search_runtime_id REPO: web search's runtime, named by its lock, Python and
# the SearXNG archive it is built from.
search_runtime_id() {
  { cat "$1/deploy/search/requirements.txt"
    printf 'python=%s\nsearxng=%s\n' "$TARGET_PYTHON" "$(pin_field "$1/deploy/search/searxng.json" sha256)"; } |
    sha256sum | cut -c1-16
}

# The montage center's music analysis (docs/architecture/montage-music.md):
# its models, each ROLE:MANIFEST under deploy/models, which the
# a-nas-montage-music package links as /usr/lib/a-nas/montage-music/ROLE, and
# its runtime. While allin1's commercial licence is pending, no release
# depends on them: content_packages leaves them out.
montage_music_roles=(
  allin1:allin1-harmonix-all
  demucs:htdemucs
)

# montage_music_runtime_id REPO: the music analysis runtime, named by its
# lock, the sources it compiles and Python.
montage_music_runtime_id() {
  { cat "$1/deploy/montage-music/requirements.txt" "$1/deploy/montage-music/sources.json"
    printf 'python=%s\n' "$TARGET_PYTHON"; } | sha256sum | cut -c1-16
}

# montage_music_packages REPO: the content packages a-nas-montage-music
# depends on.
montage_music_packages() {
  local role
  for role in "${montage_music_roles[@]}"; do
    model_files "$1/deploy/models/${role#*:}.json" | cut -f 1
  done
  echo "a-nas-montage-music-runtime-$(montage_music_runtime_id "$1")"
}

# pinned_package REPO KIND MANIFEST: the package of Qdrant or llama.cpp.
pinned_package() { echo "a-nas-$2-$(pin_field "$1/$3" sha256 | cut -c1-12)"; }
qdrant_package() { pinned_package "$1" qdrant deploy/qdrant/qdrant.json; }
llama_package() { pinned_package "$1" llama deploy/llama/llama.json; }

# places_package REPO: the photo service's place table, GeoNames' places
# named in Chinese (docs/architecture/photo-memories.md#地点), which the a-nas
# package links as /usr/lib/a-nas/photos/places.tsv.gz.
places_package() { pinned_package "$1" places deploy/places/geonames-places-zh.json; }

# assistant_runtime_package REPO: the Hermes runtime of the AI assistant
# (ai/assistant/runtime.json).
assistant_runtime_package() { pinned_package "$1" assistant-runtime ai/assistant/runtime.json; }

# content_packages REPO: every content package a-nas depends on.
content_packages() {
  local role
  for role in "${ai_roles[@]}"; do
    model_files "$1/deploy/models/${role##*:}.json" | cut -f 1
  done
  echo "a-nas-ai-runtime-$(ai_runtime_id "$1")"
  echo "a-nas-search-runtime-$(search_runtime_id "$1")"
  qdrant_package "$1"
  llama_package "$1"
  assistant_runtime_package "$1"
  places_package "$1"
}

# content_roles REPO: one line per kind of content a release pins: the role,
# then its packages. A device that runs the A-NAS image updates each role as
# a system extension of its own (scripts/build-image.sh).
content_roles() {
  local role
  for role in "${ai_roles[@]}"; do
    echo "model-${role%%:*} $(model_files "$1/deploy/models/${role##*:}.json" | cut -f 1 | paste -sd ' ' -)"
  done
  echo "ai-runtime a-nas-ai-runtime-$(ai_runtime_id "$1")"
  echo "search-runtime a-nas-search-runtime-$(search_runtime_id "$1")"
  echo "qdrant $(qdrant_package "$1")"
  echo "llama $(llama_package "$1")"
  echo "assistant-runtime $(assistant_runtime_package "$1")"
  echo "places $(places_package "$1")"
}
