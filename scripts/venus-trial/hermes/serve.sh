#!/bin/bash
# The private network has loopback only. Hermes uses the same ports,
# password gate and model bridge as the planning instance on a NAS.
set -euo pipefail
umask 077
cd "$HOME"
until [[ -s /login/ready && -s "$HERMES_HOME/config.yaml" ]]; do sleep 1; done
socat TCP4-LISTEN:18001,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/model/model.sock &
gateway=$!
bash /usr/lib/a-nas/assistant/assistant-start.sh &
server=$!
trap 'kill -TERM "$server" "$gateway" "${proxy:-$server}" 2>/dev/null || :; wait || :' EXIT
trap 'exit 0' TERM INT
bash /usr/lib/a-nas/assistant/wait-port.sh 9120
socat UNIX-LISTEN:/bridge/plan.sock,unlink-early,mode=0600,fork TCP4:127.0.0.1:9120 &
proxy=$!
wait -n "$server" "$gateway" "$proxy"
