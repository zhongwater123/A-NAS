#!/usr/bin/env bash
# Runs the app center engine's tests against a real Docker
# (internal/appstore/engine, build tag dockerintegration): a plan started with
# Docker Compose and checked against the contract the fake engine keeps to,
# what an install, a failed install and an uninstall leave behind, the log
# limit, and how a real Docker words the pull failures that pull.go reads.
#
# They need the Docker daemon on this host (the pull tests' registry listens
# on 127.0.0.1), Compose 2.30 or later, and a local image with a shell,
# setfacl and python3, which the system test's image has. They make and
# remove their own images, containers, networks and volumes, each named for
# its test, and prune nothing.
#
# Every test the tag adds must be seen to pass: the tests skip themselves
# without ANAS_DOCKER_INTEGRATION, and -run exits 0 when it selects nothing.
#
# Usage: scripts/build-system-test-image.sh && scripts/app-docker-test.sh [IMAGE]
set -euo pipefail

image=${1:-anas-systemd:trixie}
repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo"
package=./internal/appstore/engine

docker image inspect "$image" >/dev/null

# The tests that only the tag compiles.
listed() { go test "$@" -list . "$package" | grep '^Test' | sort; }
plain=$(listed)
tagged=$(listed -tags dockerintegration)
tests=$(comm -13 <(echo "$plain") <(echo "$tagged"))
if [[ -z $tests ]]; then
  echo "app-docker-test: the dockerintegration tag adds no test to $package" >&2
  exit 1
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
failed=0
ANAS_DOCKER_INTEGRATION=1 ANAS_TEST_IMAGE=$image \
  go test -count=1 -tags dockerintegration -v -run "^($(paste -sd '|' <<<"$tests"))\$" "$package" >"$log" 2>&1 || failed=1
cat "$log"
while read -r name; do
  if ! grep -q "^--- PASS: $name " "$log"; then
    echo "app-docker-test: $name did not run and pass" >&2
    failed=1
  fi
done <<<"$tests"
exit "$failed"
