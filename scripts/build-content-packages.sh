#!/usr/bin/env bash
# Builds the content packages a release depends on (scripts/lib/content.sh,
# ADR 0034) into OUT: the AI Worker's models and runtime, web search's
# runtime, Qdrant and llama.cpp. A package already in OUT is kept, so content
# that did not change is built once.
#
# CONTENT holds the files as the release content store lays them out:
#   models/<sha256>/<file>        each model its manifest under deploy/models pins
#   ai-runtimes/<id>.tar.gz       scripts/build-ai-runtime.sh's tarball
#   search-runtimes/<id>.tar.gz   scripts/build-search-runtime.sh's tarball
#   qdrant/<sha256>/<file>        scripts/fetch-qdrant.sh's tarball
#   llama/<sha256>/<file>         scripts/fetch-llama.sh's tarball
#   assistant-runtimes/<sha256>/runtime.tar.gz
#                                 the AI assistant's Hermes runtime
#   upstream/<sha256>/<file>      Docker and Caddy, which scripts/release.sh
#                                 fetches there (not content packages)
# Models, Qdrant, llama.cpp and the Hermes runtime are checked against their
# pins.
#
# With --montage-music it also builds the content of the montage center's
# music analysis (docs/architecture/montage-music.md): allin1's and Demucs'
# models, and its runtime from
#   montage-music-runtimes/<id>.tar.gz  scripts/build-montage-music-runtime.sh's tarball
# No release depends on them while allin1's licence is pending; the
# Experimental NAS installs them by hand (docs/runbooks/enable-montage-music.md).
#
# With --aesthetic-scorer-only, build just the scoring model for internal evaluation.
# Default releases omit its weights while redistribution is pending.
#
# With --stand-in, the models and the three runtimes are stand-ins under the
# same names, for the system test: small random files, and virtual
# environments around Debian's Python, where web search's holds the system
# test's stand-in for SearXNG. Qdrant and llama.cpp are the real ones from
# CONTENT. Stand-ins go to a
# directory of their own, never to a repository.
#
# Usage: scripts/build-content-packages.sh [--stand-in] [--montage-music | --aesthetic-scorer-only] OUT CONTENT
set -euo pipefail

stand_in=false montage_music=false aesthetic_only=false
while [[ "${1:-}" == --* ]]; do
  case $1 in
    --stand-in) stand_in=true ;;
    --aesthetic-scorer-only) aesthetic_only=true ;;
    --montage-music) montage_music=true ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
if [[ $# -ne 2 ]] || { "$aesthetic_only" && "$montage_music"; }; then
  echo "usage: $0 [--stand-in] [--montage-music | --aesthetic-scorer-only] OUT CONTENT" >&2
  exit 2
fi
mkdir -p "$1"
out=$(cd "$1" && pwd)
content=$(cd "$2" && pwd)
repo=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=lib/content.sh
. "$repo/scripts/lib/content.sh"

SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$repo" log -1 --format=%ct 2>/dev/null || echo 0)}
export SOURCE_DATE_EPOCH
# The packages' trees are as large as their content, one at a time: they are
# made in /var/tmp, not in /tmp, which may be a small tmpfs, and on a POSIX
# file system, whose modes dpkg-deb records (a Windows drive in WSL shows
# every file as 0777).
work=$(mktemp -d "${ANAS_CONTENT_WORK:-/var/tmp}/a-nas-content.XXXXXX")
publish_dir=''
trap 'rm -rf -- "$work"; if [[ -n "$publish_dir" ]]; then rm -rf -- "$publish_dir"; fi' EXIT

# package NAME ARCH DEPENDS DESCRIPTION COPYRIGHT [SCRIPTS]: builds the package
# from $work/NAME, the tree it installs. DEPENDS may go on with more fields of
# the control file, one per line. SCRIPTS is a directory of maintainer scripts
# the package runs.
package() {
  local name=$1 arch=$2 depends=$3 description=$4 copyright=$5 scripts=${6:-} root=$work/$1
  local deb=$out/${name}_1_$arch.deb
  install -d -m 0755 "$root/DEBIAN" "$root/usr/share/doc/$name"
  printf '%s\n' "$copyright" >"$root/usr/share/doc/$name/copyright"
  {
    echo "Package: $name"
    echo "Version: 1"
    echo "Architecture: $arch"
    echo "Maintainer: A-NAS <zhongwater123@users.noreply.github.com>"
    echo "Section: misc"
    echo "Priority: optional"
    [[ -z "$depends" ]] || echo "Depends: $depends"
    echo "Description: $description"
  } >"$root/DEBIAN/control"
  find "$root" -type d -exec chmod 0755 {} +
  chmod 0644 "$root/DEBIAN/control" "$root/usr/share/doc/$name/copyright"
  [[ -z "$scripts" ]] || install -m 0755 "$scripts"/* "$root/DEBIAN/"
  # Models and runtimes are mostly compressed already; zstd at its default
  # level costs little time for what it saves.
  # Make the compressed archive on OUT's filesystem, but don't share a
  # staging path with another builder using the same content cache.
  if [[ -z "$publish_dir" ]]; then
    publish_dir=$(mktemp -d -- "$out/.content-package.XXXXXX")
  fi
  local staged=$publish_dir/package.deb
  dpkg-deb --root-owner-group -Zzstd --build "$root" "$staged" >/dev/null
  # Another build may have published this content ID since have checked it.
  # -T never moves into a directory. GNU mv -n can fail on a benign skip;
  # use --update=none when supported, without ignoring real move errors.
  local -a move_flags=(-nT)
  if mv --update=none --version >/dev/null 2>&1; then
    move_flags=(--update=none -T)
  fi
  mv "${move_flags[@]}" -- "$staged" "$deb"
  [[ -f "$deb" ]] || { echo "could not publish content package: $deb" >&2; return 1; }
  rm -f -- "$staged"
  rm -rf -- "$root"
  echo "$name"
}
# have NAME ARCH: OUT has the package already, or the apt repository that
# ANAS_CONTENT_REPOSITORY names does (scripts/release.sh).
have() {
  [[ -f "$out/${1}_1_$2.deb" ]] ||
    [[ -n "${ANAS_CONTENT_REPOSITORY:-}" && -f "$ANAS_CONTENT_REPOSITORY/pool/main/a/$1/${1}_1_$2.deb" ]]
}

# Match model_link_file: an absent or null member list denotes a plain
# model file, while a declared bundle must have members to extract. The
# names are read one per line below; Bash would also discard NUL in a
# command substitution.
archive_members() {
  jq -r '
    .members |
    if . == null then empty
    elif type == "array" and length > 0 and all(.[]; type == "string" and length > 0
         and (contains("\r") or contains("\n") or contains("\u0000") | not))
    then .[] else error("expected a nonempty array of single-line member names without NUL") end
  ' "$1"
}

# Models (ADR 0016): a package for the model's file, or for each of its parts
# (scripts/lib/content.sh model_files). A bundle's package holds the members
# its manifest lists, unpacked from its tarball.
model_roles=("${ai_roles[@]}")
if "$aesthetic_only"; then
  model_roles=("${aesthetic_role[@]}")
fi
model_manifests=()
for role in "${model_roles[@]}"; do
  model_manifests+=("${role##*:}")
done
if "$montage_music"; then
  for role in "${montage_music_roles[@]}"; do
    model_manifests+=("${role#*:}")
  done
fi
for model in "${model_manifests[@]}"; do
  manifest=$repo/deploy/models/$model.json
  sha=$(pin_field "$manifest" sha256)
  # Complete both reads before building this model. A process substitution
  # can fail after printing a prefix, while mapfile or the loop still succeeds.
  if ! member_names=$(archive_members "$manifest"); then
    echo "cannot read model members from $manifest" >&2
    exit 2
  fi
  if ! model_rows=$(model_files "$manifest") || [[ -z "$model_rows" ]]; then
    echo "cannot read model package list from $manifest" >&2
    exit 2
  fi
  members=()
  if [[ -n "$member_names" ]]; then mapfile -t members <<<"$member_names"; fi
  while IFS=$'\t' read -r -u 3 name file size file_sha; do
    have "$name" all && continue
    target=$work/$name/opt/a-nas/models/$sha
    install -d "$target"
    if ((${#members[@]})); then
      if "$stand_in"; then
        for member in "${members[@]}"; do
          install -d "$(dirname "$target/$member")"
          head -c 4096 /dev/urandom >"$target/$member"
        done
      else
        source=$content/models/$sha/$file
        file_matches "$source" "$size" "$file_sha" || { echo "missing or not as pinned: $source ($manifest)" >&2; exit 2; }
        directory=$(pin_field "$manifest" directory)
        tar -C "$target" --no-same-owner --strip-components=1 -xf "$source" "${members[@]/#/$directory/}"
      fi
      chmod -R u=rwX,go=rX "$target"
    else
      if "$stand_in"; then
        head -c 4096 /dev/urandom >"$target/$file"
      else
        source=$content/models/$sha/$file
        file_matches "$source" "$size" "$file_sha" ||
          { echo "missing or not as pinned: $source ($manifest; scripts/split-model.sh makes the parts)" >&2; exit 2; }
        cp -- "$source" "$target/$file"
      fi
      chmod 0644 "$target/$file"
    fi
    what="The model file deploy/models/$model.json pins by SHA-256 $sha"
    [[ "$file_sha" == "$sha" ]] || what="$file, a part of the model file deploy/models/$model.json pins by SHA-256 $sha,"
    ((${#members[@]} == 0)) || what="The members of the bundle deploy/models/$model.json pins by SHA-256 $sha, unpacked"
    package "$name" all '' "$(pin_field "$manifest" name) for A-NAS's local AI
 $what
 in /opt/a-nas/models/$sha.$("$stand_in" && printf '\n .\n A stand-in with random content for the system test.')" \
      "$(jq -r '"Source: \(.source // .weights // "see the manifest")\nLicense: \(.license // "see the manifest")"' "$manifest")"
  done 3<<<"$model_rows"
done

if "$aesthetic_only"; then exit 0; fi

# runtime NAME KIND ID STAND_IN_SCRIPT: a Python runtime, unpacked where the
# release links it from. Its scripts start with this path.
runtime() {
  local name=$1 kind=$2 id=$3 stand_in_script=$4 target
  have "$name" amd64 && return
  target=$work/$name/opt/a-nas/$kind/$id
  install -d "$target"
  if "$stand_in"; then
    install -d "$target/bin"
    ln -s /usr/bin/python3 "$target/bin/python"
    printf 'home = /usr/bin\ninclude-system-site-packages = false\nversion = %s\n' "$TARGET_PYTHON" >"$target/pyvenv.cfg"
    [[ -z "$stand_in_script" ]] || install -m 0644 "$stand_in_script" "$target/stand-in.py"
  else
    local tarball=$content/$kind/$id.tar.gz
    [[ -f "$tarball" ]] || { echo "missing $tarball: build it with scripts/build-${kind%-runtimes}-runtime.sh" >&2; exit 2; }
    tar -C "$target" --no-same-owner -xzf "$tarball"
  fi
  package "$name" amd64 "python3 (>= $TARGET_PYTHON~), python3 (<< ${TARGET_PYTHON%.*}.$((${TARGET_PYTHON#*.} + 1))~)" \
    "the Python runtime of A-NAS's ${kind%-runtimes}
 A virtual environment for Debian 13's Python $TARGET_PYTHON in
 /opt/a-nas/$kind/$id, built from the lock its ID names.$("$stand_in" && printf '\n .\n A stand-in around Debian'"'"'s Python for the system test.')" \
    "Built from the wheels the lock pins by hash; each package keeps its own license in the runtime."
}
runtime "a-nas-ai-runtime-$(ai_runtime_id "$repo")" ai-runtimes "$(ai_runtime_id "$repo")" ''
runtime "a-nas-search-runtime-$(search_runtime_id "$repo")" search-runtimes "$(search_runtime_id "$repo")" \
  "$repo/scripts/system-test-search.py"
if "$montage_music"; then
  runtime "a-nas-montage-music-runtime-$(montage_music_runtime_id "$repo")" montage-music-runtimes \
    "$(montage_music_runtime_id "$repo")" ''
fi

# Qdrant (ADR 0028): its binary alone, out of the official tarball.
pin=$repo/deploy/qdrant/qdrant.json
name=$(qdrant_package "$repo")
if ! have "$name" amd64; then
  sha=$(pin_field "$pin" sha256)
  tarball=$content/qdrant/$sha/$(pin_field "$pin" file)
  file_matches_pin "$tarball" "$pin" || { echo "missing or not as pinned: $tarball: run scripts/fetch-qdrant.sh" >&2; exit 2; }
  install -d "$work/$name/opt/a-nas/qdrant/$sha" "$work/unpacked"
  tar -C "$work/unpacked" --no-same-owner -xzf "$tarball" "$(pin_field "$pin" binary)"
  install -m 0755 "$work/unpacked/$(pin_field "$pin" binary)" "$work/$name/opt/a-nas/qdrant/$sha/qdrant"
  rm -rf -- "$work/unpacked"
  package "$name" amd64 '' "Qdrant $(pin_field "$pin" version) for A-NAS's vector index
 The statically linked server deploy/qdrant/qdrant.json pins, in
 /opt/a-nas/qdrant/$sha." "Source: $(pin_field "$pin" source)
License: $(pin_field "$pin" license)"
fi

# llama.cpp: llama-server with its libraries and licence, as the pin names.
pin=$repo/deploy/llama/llama.json
name=$(llama_package "$repo")
if ! have "$name" amd64; then
  sha=$(pin_field "$pin" sha256)
  tarball=$content/llama/$sha/$(pin_field "$pin" file)
  file_matches_pin "$tarball" "$pin" || { echo "missing or not as pinned: $tarball: run scripts/fetch-llama.sh" >&2; exit 2; }
  directory=$(pin_field "$pin" directory)
  # Without a selection, tar extracts the whole archive.
  if ! member_names=$(archive_members "$pin") || [[ -z "$member_names" ]]; then
    echo "cannot read llama.cpp member list from $pin" >&2
    exit 2
  fi
  mapfile -t members <<<"$member_names"
  target=$work/$name/opt/a-nas/llama/$sha
  install -d "$target"
  tar -C "$target" --no-same-owner --strip-components=1 -xzf "$tarball" --wildcards "${members[@]/#/$directory/}"
  chmod -R u=rwX,go=rX "$target"
  chmod 0755 "$target/$(pin_field "$pin" binary)"
  package "$name" amd64 'libc6, libgcc-s1, libstdc++6, libgomp1, libssl3t64' "llama.cpp $(pin_field "$pin" version) for A-NAS's text reader
 llama-server with its libraries, as deploy/llama/llama.json pins them,
 in /opt/a-nas/llama/$sha." "Source: $(pin_field "$pin" source)
License: $(pin_field "$pin" license)"
fi

# The AI assistant's Hermes runtime (ai/assistant/runtime.json), which a-nas
# depends on. Its virtual environment names /opt/a-nas/assistant-runtimes/spike,
# where it was first built, so one is installed at a time: each provides,
# conflicts with and replaces a-nas-assistant-runtime. Its prerm stops what runs
# on it before apt replaces it; a-nas's postinst starts that again
# (deploy/debian/a-nas-assistant-runtime/DEBIAN/prerm). The stand-in holds what
# the units name, Debian's Python and an empty SOUL.md, and runs none of Hermes;
# the system test unpacks the real runtime over it when it is given one.
pin=$repo/ai/assistant/runtime.json
name=$(assistant_runtime_package "$repo")
if ! have "$name" amd64; then
  sha=$(pin_field "$pin" sha256)
  target=$work/$name/opt/a-nas/assistant-runtimes
  install -d "$target"
  if "$stand_in"; then
    install -d "$target/spike/venv/bin" "$target/spike/src"
    ln -s /usr/bin/python3 "$target/spike/venv/bin/python"
    install -m 0644 /dev/null "$target/spike/src/SOUL.md"
  else
    tarball=$content/assistant-runtimes/$sha/$(pin_field "$pin" file)
    file_matches_pin "$tarball" "$pin" || { echo "missing or not as pinned: $tarball (ai/assistant/runtime.json)" >&2; exit 2; }
    tar -C "$target" --no-same-owner -xzf "$tarball"
  fi
  package "$name" amd64 "python3 (>= $TARGET_PYTHON~), python3 (<< ${TARGET_PYTHON%.*}.$((${TARGET_PYTHON#*.} + 1))~)
Provides: a-nas-assistant-runtime
Conflicts: a-nas-assistant-runtime
Replaces: a-nas-assistant-runtime" "the Hermes runtime of the A-NAS assistant (VNAS)
 The runtime ai/assistant/runtime.json pins by SHA-256 $sha, in
 /opt/a-nas/assistant-runtimes/spike (docs/adr/0024).$("$stand_in" && printf '\n .\n A stand-in around Debian'"'"'s Python for the system test.')" \
    "Hermes Agent (MIT) with the packages its build installs, each under its own license." \
    "$repo/deploy/debian/a-nas-assistant-runtime/DEBIAN"
fi
