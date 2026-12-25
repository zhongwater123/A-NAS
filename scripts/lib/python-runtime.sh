# shellcheck shell=bash
# Helpers for the scripts that build a Python runtime for the NAS on the
# development machine: scripts/build-ai-runtime.sh (ADR 0016) and
# scripts/build-search-runtime.sh (ADR 0030). Each runtime is a virtual
# environment for Debian 13's Python 3, installed from wheels a lock pins by
# hash and packed as a tarball named by the ID scripts/lib/content.sh gives it;
# its content package unpacks it under /opt/a-nas
# (scripts/build-content-packages.sh).
# Source this file; it defines functions only.

# require_uv REPO: stop unless uv is the version ai/requirements-dev.txt pins.
require_uv() {
  local want have
  want=$(sed -n 's/^uv==\([0-9.]*\).*/\1/p' "$1/ai/requirements-dev.txt")
  have=$(uv --version 2>/dev/null | cut -d ' ' -f 2 || true)
  if [[ "$have" != "$want" ]]; then
    echo "ai/requirements-dev.txt pins uv $want; found: ${have:-none}" >&2
    exit 2
  fi
}

# lock_runtime IN OUT [UV-OPTION...]: resolve IN into the hash lock OUT for the
# NAS alone. Debian 13 has glibc 2.41, and manylinux_2_40 is the newest tag uv
# names. Run it from the directory of IN, so the lock's header names relative
# paths. The header repeats the command, and a runtime's ID hashes the lock,
# so the options keep the order the AI Worker's lock was first written with.
lock_runtime() {
  local in=$1 out=$2
  shift 2
  uv pip compile "$in" --quiet --generate-hashes --python-version 3.13 \
    --python-platform x86_64-manylinux_2_40 --only-binary :all: "$@" --output-file "$out"
}

# image_python IMAGE: the MAJOR.MINOR version of IMAGE's python3, which the
# installer requires the NAS to have as well.
image_python() {
  docker run --rm "$1" python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])'
}

# ensure_runtime_source URL FILE SIZE SHA256: file_matches comes from content.sh.
# Verify only this invocation's download; concurrent publishers have the same bytes.
ensure_runtime_source() (
  local url=$1 target=$2 size=$3 sha=$4 stage download
  if file_matches "$target" "$size" "$sha"; then return; fi
  mkdir -p -- "${target%/*}" || return
  stage=$(mktemp -d -- "${target%/*}/.source.XXXXXX") || return
  trap 'rm -rf -- "$stage"' EXIT
  download=$stage/${target##*/}
  curl --fail --location --silent --show-error --proto '=https' --retry 3 --output "$download" "$url" || return
  if ! file_matches "$download" "$size" "$sha"; then
    echo "runtime source does not match its manifest: $url" >&2
    return 4
  fi
  mv -fT -- "$download" "$target"
)

# Cold builds share temporary output names. Hold the directory lock for
# the rest of this process, then let the caller check for a winner again.
prepare_runtime_output() {
  mkdir -p "$1"
  if [[ ! -f "$2" ]]; then
    exec 9<"$1"
    flock -x 9
  fi
}

# write_runtime_manifest TARBALL ID PYTHON MANIFEST [WHEELS_JSON]:
# publish build evidence only after its metadata and JSON are complete.
# Keep the temporary directory and its cleanup trap local to this call.
write_runtime_manifest() (
  local tarball=$1 id=$2 python=$3 manifest=$4 checksum sha size json directory staged
  local filter="{\$id, \$python, \$file, \$sizeBytes, \$sha256}" jq_args=(-cn)
  if (( $# == 5 )); then
    jq_args=(-n --argjson wheels "$5")
    filter+=" + {builtWheels: \$wheels}"
  fi

  checksum=$(sha256sum <"$tarball") || exit
  sha=${checksum%% *}
  if [[ ! $sha =~ ^[0-9a-f]{64}$ ]]; then
    echo "invalid SHA-256 for $tarball" >&2
    exit 1
  fi
  size=$(stat -c %s -- "$tarball") || exit
  if [[ ! $size =~ ^[0-9]+$ ]]; then
    echo "invalid size for $tarball" >&2
    exit 1
  fi
  json=$(jq "${jq_args[@]}" --arg id "$id" --arg python "$python" --arg file "${tarball##*/}" \
    --argjson sizeBytes "$size" --arg sha256 "$sha" "$filter") || exit

  directory=$(dirname -- "$manifest") || exit
  staged=$(mktemp -d -- "$directory/.runtime-manifest.XXXXXX") || exit
  trap 'rm -rf -- "$staged"' EXIT
  printf '%s\n' "$json" >"$staged/manifest.json" || exit
  # The AI and Search builders previously rewrote an existing file in place;
  # preserve its mode, including a more restrictive umask from an earlier run.
  # VideoCut's music analysis already used a replacement created with the current umask.
  if [[ $# == 4 && -f $manifest ]]; then
    if [[ ! -w $manifest ]]; then
      echo "runtime manifest is not writable: $manifest" >&2
      exit 1
    fi
    chmod --reference="$manifest" -- "$staged/manifest.json" || exit
  fi
  mv -fT -- "$staged/manifest.json" "$manifest" || exit
  printf '%s\n' "$json"
)
