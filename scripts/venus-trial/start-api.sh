#!/bin/bash
set -euo pipefail
umask 077
cd /tmp
/bin/trial-api &
api=$!
socat UNIX-LISTEN:/access/product.sock,mode=0600,unlink-early,fork TCP4:127.0.0.1:8080 &
relay=$!
trap 'kill -TERM "$relay" "$api" 2>/dev/null || true; wait || true' EXIT
trap 'exit 0' TERM INT
wait -n "$api" "$relay"
