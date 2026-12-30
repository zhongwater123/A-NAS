#!/usr/bin/env bash
# Starts a vector index instance (anas-vectors@.service), as the instance's
# own user (docs/architecture/vector-index.md). It resolves the product's
# Qdrant link once, so the storage check and the exec name the same Qdrant
# even while an upgrade replaces it, and empties the storage, for its owner to
# rebuild from its Catalog, when that Qdrant cannot use it:
#
# - another minor release wrote it, or a newer one: a single node can neither
#   skip a minor release nor read what a newer release wrote, while patch
#   upgrades within a minor release keep their storage;
# - its version stamp is missing, or names no release, as after a power loss;
# - the last two starts failed, as when a damaged segment makes Qdrant panic
#   while loading: wait-ready.sh clears the count once a start succeeds.
#
# Usage: start.sh STATE_DIRECTORY RELEASE_LINK
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 STATE_DIRECTORY RELEASE_LINK" >&2
  exit 2
fi
state=$1
release=$(readlink -f -- "$2")
binary=$(readlink -f -- "$release/vectors/qdrant")
config=$release/vectors/config.yaml
version=$("$binary" --version | awk '{print $2}')
version_pattern='^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$'
if [[ ! $version =~ $version_pattern ]]; then
  echo "cannot tell the Qdrant release of $binary: $version" >&2
  exit 1
fi

stamp=$state/qdrant-version
failures=$state/failed-starts
# A missing marker is different from an unreadable one. Check the directory
# listing and each read before changing the index or counting this start.
present=$(find -H "$state" -mindepth 1 -maxdepth 1 \
  \( -name storage -o -name qdrant-version -o -name failed-starts \) -printf '%f\n')
if [[ $present == *storage* && ! -d "$state/storage" ]]; then
  echo "cannot inspect the Qdrant storage directory: $state/storage" >&2
  exit 1
fi
read_marker() {
  [[ -f "$1" ]] || { echo "not a regular Qdrant marker: $1" >&2; return 1; }
  # Bash drops NULs and trailing newlines from command substitutions.
  # Keep a single line ending optional, but never turn damaged bytes into 2.
  cat -- "$1" | LC_ALL=C tr '\000' '?' | paste -sd '?'
}
failed=0
if [[ $present == *failed-starts* ]]; then
  failed=$(read_marker "$failures")
  # A second failed start triggers recovery on the next one. This script
  # never writes a larger count; damaged counters prove no failed starts.
  [[ $failed == [012] ]] || failed=0
fi

written=''
if [[ $present == *qdrant-version* ]]; then
  written=$(read_marker "$stamp")
fi
why=
if [[ $present == *storage* && $written != "$version" ]]; then
  if [[ ! $written =~ $version_pattern ]]; then
    # Missing, or read in full and damaged. Every start would stop here, before
    # it is counted, so only a rebuild gets out of it without an administrator.
    why="no valid version stamp says which Qdrant wrote it"
  elif [[ "${written%.*}" != "${version%.*}" ]]; then
    why="Qdrant $written wrote it, this is $version"
  else
    newest=$(printf '%s\n%s\n' "$written" "$version" | sort -V | tail -n 1)
    case $newest in
      "$version") ;;
      "$written") why="the newer Qdrant $written wrote it, this is $version" ;;
      *) echo "cannot compare Qdrant releases $written and $version" >&2; exit 1 ;;
    esac
  fi
fi
if ((failed >= 2)); then
  why="the last $failed starts failed"
fi
if [[ -n "$why" ]]; then
  echo "starting the index empty for its owner to rebuild: $why" >&2
  rm -rf -- "$state/storage" "$state/snapshots" "$state/tmp" "$state/.qdrant-initialized"
  failed=0
fi
printf '%s\n' "$version" > "$stamp.incoming"
mv -fT -- "$stamp.incoming" "$stamp"
# Counted as failed until wait-ready.sh sees the instance accept connections.
printf '%s\n' "$((failed + 1))" > "$failures.incoming"
mv -fT -- "$failures.incoming" "$failures"
exec "$binary" --config-path "$config" --disable-telemetry
