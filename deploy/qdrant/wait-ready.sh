#!/usr/bin/env bash
# Runs after a vector index instance's Qdrant has started
# (anas-vectors@.service), in its network namespace: the unit counts as
# started, and its proxy may forward, only once the gRPC port accepts
# connections; Qdrant does not tell systemd itself. A start that gets there
# is no longer counted as failed (start.sh).
#
# systemd waits for this script even after Qdrant has exited, so it watches
# the main process ($MAINPID). It reports a failed start 5 seconds later: the
# connection queued on the socket starts the instance again at once, and the
# pause keeps those starts under the socket's trigger limit
# (docs/investigations/2026-11-25-readiness-scripts-wait-out-timeouts.md).
#
# The main process counts as gone once it has left the unit's control group,
# which a process does when it exits. kill -0 cannot tell: until systemd has
# switched the new main process to the instance's user, this script may not
# signal it, and kill -0 fails for a process that is still starting
# (docs/investigations/2026-12-06-vector-readiness-takes-a-starting-qdrant-for-exited.md).
#
# Usage: wait-ready.sh PORT STATE_DIRECTORY
set -euo pipefail

if [[ $# -ne 2 || ! "$1" =~ ^[0-9]+$ ]]; then
  echo "usage: $0 PORT STATE_DIRECTORY" >&2
  exit 2
fi
procs=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)/cgroup.procs
if [[ -n "${MAINPID:-}" && ! -r "$procs" ]]; then
  echo "cannot read the unit's processes in $procs" >&2
  exit 1
fi
for _ in $(seq 1 600); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then
    rm -f -- "$2/failed-starts"
    exit 0
  fi
  if [[ -n "${MAINPID:-}" ]] && ! grep -qxF -- "$MAINPID" "$procs"; then
    echo "Qdrant exited before it accepted connections on port $1" >&2
    sleep 5
    exit 1
  fi
  sleep 0.1
done
echo "Qdrant did not accept connections on port $1 within 60 seconds" >&2
exit 1
