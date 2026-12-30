# shellcheck shell=bash
# The Debian 13 tools that build and test the A-NAS device image (ADR 0034
# step 5): mkosi, systemd-repart, systemd-boot, systemd-sysupdate, erofs-utils
# and QEMU, from Debian 13 alone, in an image on top of the system test's
# (scripts/build-system-test-image.sh). Each command runs in a privileged
# container of its own: mkosi and QEMU need loop devices and /dev/kvm.
# scripts/build-image.sh and scripts/image-test.sh source this file; it
# defines functions only.

# shellcheck source=lib/stage.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/stage.sh"

# What the builder installs; reprepro makes mkosi's local repository of the
# release's packages. The image's tag follows the list, so a change to it
# builds a new image.
image_builder_packages="mkosi reprepro systemd-boot systemd-boot-efi systemd-ukify systemd-repart
  systemd-container qemu-system-x86 ovmf erofs-utils dosfstools mtools gnupg openssl python3 jq xz-utils
  zstd cpio kmod debian-archive-keyring openssh-client e2fsprogs fdisk apt dpkg"
image_builder=anas-image-builder:trixie-$(printf '%s' "$image_builder_packages" | sha256sum | cut -c1-8)

# image_builder_start WORK: makes the builder image unless it is there, and
# WORK: a directory, or an ext4 image file of 40 GB when WORK ends in .img.
# On WSL, keep it on WSL's own disk, not on a Windows drive (/mnt/...): an
# image test with build.img on D: (2026-12-01) built a base whose /usr read
# back corrupted (erofs read error -117), and the same commit built on WSL's
# disk passed. The .img stays sparse there, but WSL's disk does not shrink
# once it is removed (about 8.5 GB more for that image test).
image_builder_start() {
  image_builder_work=$1
  if ! docker image inspect "$image_builder" >/dev/null 2>&1; then
    printf 'FROM anas-systemd:trixie\nRUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends %s >/dev/null && rm -rf /var/cache/apt/archives/*.deb\n' \
      "$(tr -s ' \n' ' ' <<<"$image_builder_packages")" | docker build -q -t "$image_builder" - >/dev/null || return
  fi
  if [[ "$image_builder_work" == *.img ]]; then
    if [[ ! -f "$image_builder_work" ]]; then
      image_builder_init_work "$image_builder_work"
    fi
  else
    mkdir -p "$image_builder_work"
  fi
}

# Publish the work file only after mkfs succeeds. A failed first attempt must
# not leave a file that the next attempt mistakes for initialized work.
image_builder_init_work() (
  local target=$1 directory incoming status
  directory=$(dirname -- "$target") || return
  mkdir -p -- "$directory" || return
  incoming=$(stage_dir "$directory" image-work) || return
  trap 'rm -rf -- "$incoming"' EXIT
  docker run --rm -v "$incoming:/store" "$image_builder" \
    bash -c 'truncate -s 40G "/store/work.img" && mkfs.ext4 -q "/store/work.img"' || return
  # Another initializer may have finished first; never replace its work file.
  mv -nT -- "$incoming/work.img" "$target" || {
    status=$?
    # Some coreutils versions report a skipped no-clobber move as failure.
    [[ -f "$target" ]] || return "$status"
  }
  [[ -f "$target" ]]
)

# image_builder_run [DOCKER-OPTION...] -- COMMAND...: COMMAND as root in a
# privileged builder container, with WORK at /work.
image_builder_run() (
  # A ready work image must still be mounted by just one builder at a time.
  exec 9<"$image_builder_work" || return
  flock -n 9 || { echo "image work already in use: $image_builder_work" >&2; return 1; }
  local options=()
  while [[ "$1" != -- ]]; do
    options+=("$1")
    shift
  done
  shift
  if [[ "$image_builder_work" == *.img ]]; then
    docker run --rm --privileged -v "$(dirname "$image_builder_work"):/store" "${options[@]}" "$image_builder" \
      bash -c 'mkdir -p /work && mount -o loop "/store/$1" /work && shift && "$@"; status=$?; umount /work; exit $status' \
      _ "$(basename "$image_builder_work")" "$@"
  else
    docker run --rm --privileged -v "$image_builder_work:/work" "${options[@]}" "$image_builder" "$@"
  fi
)
