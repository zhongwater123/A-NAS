# shellcheck shell=bash
# Where a build writes a file until it is whole: scripts/build-image.sh and
# scripts/image-builder.sh source this file, which defines functions only.

# stage_dir DIR NAME: makes a private directory DIR/.NAME.PID.XXXXXX, on the
# file system of what it will hold, and prints it. The script removes it when
# it exits. SIGKILL and a power cut leave it there, gigabytes of it for a disk
# image, so the ones whose script no longer runs go first. A process that has
# such a number by now keeps it until a later call.
stage_dir() {
  local dir=$1 name=$2 left pid stage
  for left in "$dir/.$name".*; do
    pid=${left#"$dir/.$name."}
    pid=${pid%%.*}
    [[ -d "$left" && ! -L "$left" && -f "$left/.a-nas-stage" ]] || continue
    [[ "${left#"$dir/.$name."}" =~ ^[1-9][0-9]*[.][a-zA-Z0-9]{6}$ && ! -e "/proc/$pid" ]] || continue
    rm -rf -- "$left" || echo "could not remove $left, which an interrupted build left" >&2
  done
  stage=$(mktemp -d "$dir/.$name.$$.XXXXXX") || return
  : >"$stage/.a-nas-stage" || return
  printf '%s\n' "$stage"
}
