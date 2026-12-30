#!/usr/bin/env bash
# Installs Ubuntu packages on a GitHub-hosted runner for CI, and moves off the
# runner's own mirror when it is slow rather than broken.
#
# The runner image lists its mirrors in /etc/apt/apt-mirrors.txt: its cloud's
# first (priority:1; azure.archive.ubuntu.com, or an EC2 one such as
# us-west-2.ec2.archive.ubuntu.com on a runner in AWS), then
# archive.ubuntu.com. apt moves to the next only when a request fails, and the
# image's Acquire::http::Timeout of 15 seconds counts only silence. Three
# times on 2026-12-02 and 12-04 the cloud mirror answered every request but
# sent the files at 58 to 316 kB/s: the packages took up to 27 minutes, and
# Project checks ran out of its 30 during make check. awalsh128's
# cache-apt-pkgs-action documents the same stalls (docs/caveats.md): retries
# and shorter timeouts did not help, and archive.ubuntu.com did not stall.
#
# So each fetch (the package lists, then the files) gets FETCH_SECONDS while
# the cloud mirror is listed. Past that, the mirror leaves the list and the
# fetch runs again from archive.ubuntu.com with that mirror's own lists,
# keeping the files it already has; the step's timeout-minutes bounds that
# second fetch. The cloud mirror stays first because it is the faster one: on
# 2026-12-04, twelve runners fetched ffmpeg, file and fonts-noto-cjk (128 MB)
# in 2–15 s from Azure's and in 11–42 s from archive.ubuntu.com, so 60 s is
# four times its slowest normal fetch.
#
# Usage: scripts/ci-apt-install.sh PACKAGE...
set -euo pipefail

FETCH_SECONDS=60
mirrors=/etc/apt/apt-mirrors.txt

if (($# == 0)); then
  echo "usage: scripts/ci-apt-install.sh PACKAGE..." >&2
  exit 2
fi

missing=()
for package in "$@"; do
  if [[ $(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null) != installed ]]; then
    missing+=("$package")
  fi
done
if ((${#missing[@]} == 0)); then
  echo "already installed: $*"
  exit 0
fi

# fetch ARG...: apt-get ARG..., timed while the cloud mirror is listed.
fetch() {
  local cloud status=0
  cloud=$(grep -Es '[[:space:]]priority:1$' "$mirrors" | cut -f1 || true)
  if [[ -n $cloud ]]; then
    sudo timeout --kill-after=10 "$FETCH_SECONDS" apt-get "$@" || status=$?
    if ((status != 124 && status != 137)); then
      return "$status"
    fi
    echo "::warning::apt-get $1 took over $FETCH_SECONDS s on $cloud; fetching from the next mirror instead"
    sudo sed -i -E '/[[:space:]]priority:1$/d' "$mirrors"
    # The lists came from the mirror just left, which may trail the archive:
    # a version they name can be gone from the archive's pool.
    [[ $1 == update ]] || sudo apt-get update
  fi
  sudo apt-get "$@"
}

fetch update
fetch install -y --no-install-recommends --download-only "${missing[@]}"
sudo apt-get install -y --no-install-recommends --no-download "${missing[@]}"
