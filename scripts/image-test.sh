#!/usr/bin/env bash
# The device image's test (ADR 0034 step 5, docs/runbooks/build-device-image.md):
# builds images of the release under test with scripts/build-image.sh from a
# signed repository, as the system test makes one, writes the first to a VM's
# disk and updates it the way a device is updated: pushes into the device's
# staging directory, and requests to its update service as the Host Agent
# leaves them (docs/specs/system-update.md):
#
#   1001  the release under test: the disk a new device gets
#   1002  the next release (a Product Service with one more database step):
#         a new product only, the base and the content unchanged
#   1003  a base that differs by a file, with the next release's product
#         under a version of its own: a new base, which needs a restart
#   1004  a base whose check fails, under a third version, installed in the
#         install window: the device restarts at once, and systemd-boot goes
#         back to the base before
#
# It checks that the disk boots with the product and every kind of content
# merged, and the root file system grown to the disk; that the product
# updates without a restart, its database step applied, and goes back; that
# a power cut while a base is written leaves the device on its version and
# the install is offered again; that a new base waits for a restart, starts
# its own product and is blessed after its check, and that going back from
# it restarts into the base before with its product; that a broken base is
# left after three tries for the base before and its product, and the update
# service says so; that unchanged content and an unchanged base are not
# written again; and that /etc and /var/lib/a-nas stay.
#
# Usage: make packages && scripts/image-test.sh [STEP...]
# Steps: build vm clean (default: build vm). IMAGE_TEST_DIR (default
# build/image-test), a directory of the test's own, holds the update files
# and, in build.img, mkosi's work and cache: up to 40 GB; on WSL keep it on
# WSL's own disk (scripts/image-builder.sh says why). The repository and the
# keys stay in build/image-test-local.
# Needs Docker, /dev/kvm and Go. Test keys only.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
T=${IMAGE_TEST_DIR:-$repo_root/build/image-test}
case "$T" in /?*) ;; *) echo "IMAGE_TEST_DIR must be an absolute path" >&2; exit 2 ;; esac
mkdir -p "$T"
T=$(cd "$T" && pwd)
# The test empties and removes its directory, so it takes only one that is
# empty or that it marked before.
if [[ ! -e "$T/.a-nas-image-test" ]]; then
  [[ -z "$(ls -A "$T")" ]] || { echo "IMAGE_TEST_DIR $T is neither empty nor the image test's: give it a directory of its own" >&2; exit 2; }
  touch "$T/.a-nas-image-test"
fi
# The key and the repository stay on this machine's own disk: GnuPG's agent
# needs a socket, and aptly hard links, which a Windows drive may not offer.
small=$repo_root/build/image-test-local
# shellcheck source=image-builder.sh
. "$repo_root/scripts/image-builder.sh"
export IMAGE=${IMAGE:-anas-systemd:trixie}
export WORK=$T/build.img

step_build() {
  shopt -s nullglob
  local products=("$repo_root"/build/packages/a-nas_*.deb)
  ((${#products[@]} == 1)) || { echo "build/packages needs exactly one a-nas package: run make packages" >&2; return 2; }
  # The next release's Product Service embeds the web UI that make web-build
  # leaves here; without it, it stops at start.
  [[ -f "$repo_root/internal/webui/dist/index.html" ]] || { echo "the web UI is not built: run make packages" >&2; return 2; }
  local version next next2 next3
  version=$(dpkg-deb --field "${products[0]}" Version)
  # next2 and next3 are the next release's programs under versions of their
  # own: the device does not take a version it went back from again.
  next=$version+next next2=$version+next2 next3=$version+next3
  local repository=$small/repository gnupg=$small/gnupg
  rm -rf -- "$small" "$T/updates" "$T"/stage-* "$T/logs"
  mkdir -p "$small"
  bash "$repo_root/scripts/apt-repository.sh" key "$gnupg" >/dev/null
  # The next release: the same packages but a Product Service with one more
  # database step (internal/accounts/rollbacktest.go), as the system test's.
  install -d "$small/next-programs"
  cp "$repo_root"/build/{anas-host-agent,anas-container-agent,anas-scoring} "$small/next-programs/"
  (cd "$repo_root" && go build -tags rollbacktest -trimpath -ldflags "-X main.version=$next" \
    -o "$small/next-programs/anas-api" ./cmd/anas-api)
  bash "$repo_root/scripts/build-packages.sh" "$small/next" "$next" "$small/next-programs" >/dev/null
  bash "$repo_root/scripts/build-packages.sh" "$small/next2" "$next2" "$small/next-programs" >/dev/null
  bash "$repo_root/scripts/build-packages.sh" "$small/next3" "$next3" "$small/next-programs" >/dev/null
  for release in "$version" "$next" "$next2" "$next3"; do
    bash "$repo_root/scripts/apt-repository.sh" keyring "$small/keyring" "$release" "$gnupg" >/dev/null
  done
  local content=$repo_root/build/stand-in-content upstream
  # The stand-ins come with the real Qdrant and llama.cpp, as the system test's.
  bash "$repo_root/scripts/fetch-qdrant.sh" >/dev/null
  bash "$repo_root/scripts/fetch-llama.sh" >/dev/null
  bash "$repo_root/scripts/build-content-packages.sh" --stand-in "$content" "$repo_root/build" >/dev/null
  upstream=$(bash "$repo_root/scripts/fetch-upstream-packages.sh")
  mapfile -t upstream <<<"$upstream"
  bash "$repo_root/scripts/apt-repository.sh" publish "$repository" dev "$gnupg" \
    "$repo_root"/build/packages/a-nas{,-host,-console,-docker-policy}_*.deb \
    "$small"/next/a-nas{,-host,-console,-docker-policy}_*.deb \
    "$small"/next2/a-nas{,-host,-console,-docker-policy}_*.deb \
    "$small"/next3/a-nas{,-host,-console,-docker-policy}_*.deb \
    "$content"/*.deb "$small"/keyring/*.deb "${upstream[@]}" >/dev/null

  # The test's own additions to the base: SSH for the test, an /etc file that
  # the device removes, and what makes 1003 and 1004 differ, among them an
  # /etc file that 1003 adds. On this disk too: a key or authorized_keys on a
  # Windows drive shows every mode, which ssh and sshd refuse.
  local extra=$small/extra
  ssh-keygen -q -t ed25519 -N '' -f "$small/ssh"
  install -d -m 0700 "$extra/base/root" "$extra/base/root/.ssh"
  install -m 0600 "$small/ssh.pub" "$extra/base/root/.ssh/authorized_keys"
  install -D -m 0644 /dev/null "$extra/base/etc/a-nas-image-test-factory/removed-by-the-device"
  cp -a "$extra/base" "$extra/1003"
  install -D -m 0644 /dev/null "$extra/1003/usr/lib/a-nas/image-test-1003"
  install -D -m 0644 /dev/null "$extra/1003/etc/a-nas-image-test-factory/added-in-1003"
  cp -a "$extra/1003" "$extra/1004"
  # 1004's check fails: anas-site.service, which a-nas-check reports, refuses to start.
  install -d "$extra/1004/usr/lib/systemd/system/anas-site.service.d"
  printf '[Service]\nExecStartPre=/bin/false\n' >"$extra/1004/usr/lib/systemd/system/anas-site.service.d/image-test.conf"

  # build SEQUENCE VERSION EXTRA: one image, then what a device would have
  # seen after it: each directory's signed SHA256SUMS and the files there.
  # Nothing this test publishes is pruned, so the files stay in updates/.
  local updates=$T/updates/x86-64
  build() {
    ANAS_IMAGE_EXTRA=$extra/$3 bash "$repo_root/scripts/build-image.sh" "$repository" "$2" "$1" "$T/updates" "$gnupg"
    local stage=$T/stage-$1 dir
    for dir in "$updates"/os "$updates"/product "$updates"/content-*; do
      [[ -d "$dir" ]] || continue
      mkdir -p "$stage/$(basename "$dir")"
      cp "$dir"/SHA256SUMS "$dir"/SHA256SUMS.gpg "$stage/$(basename "$dir")/"
    done
    (cd "$updates" && find os product content-* -type f ! -name 'SHA256SUMS*' | LC_ALL=C sort) >"$stage/files"
    # install/ keeps the latest disk alone; the VM starts from the first,
    # kept on this machine's own disk: a container reading gigabytes from a
    # Windows drive met a read error.
    if [[ $1 == 1001 ]]; then mv "$updates/install/a-nas_1001.raw.zst" "$small/first-disk.raw.zst"; fi
  }
  build 1001 "$version" base
  build 1002 "$next" base
  build 1003 "$next2" 1003
  build 1004 "$next3" 1004
}

step_vm() {
  image_builder_start "$WORK"
  image_builder_run -v "$T:/test" -v "$small:/small:ro" -e "ANAS_OWNER=$(id -u):$(id -g)" \
    -v "$repo_root/scripts/image-test-vm.sh:/image-test-vm.sh:ro" --device /dev/kvm -- bash /image-test-vm.sh
}

step_clean() {
  rm -rf -- "$T" "$small"
  docker rmi "$image_builder" >/dev/null 2>&1 || true
}

run_steps() { # run_steps [STEP...]
  local step
  (($# > 0)) || set -- build vm
  for step; do
    case "$step" in
      build)
        image_builder_start "$WORK" || exit $?
        step_build
        ;;
      vm) step_vm ;;
      clean) step_clean ;;
      *) echo "image-test.sh: unknown step $step" >&2; exit 2 ;;
    esac
  done
}

# Sourced by scripts/test_image_builder_work.py, this file only defines its steps.
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
run_steps "$@"
