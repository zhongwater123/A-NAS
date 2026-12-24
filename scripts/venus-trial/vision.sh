#!/bin/bash
set -euo pipefail
umask 077
cd /tmp
ANAS_AI_DESCRIBE_KEY=$(cat /run/vision-key)
test -n "$ANAS_AI_DESCRIBE_KEY"
export ANAS_AI_DESCRIBE_KEY
# The product may release the model between batches. Reload on a clean exit.
trap 'kill -TERM "$worker" 2>/dev/null || true; wait || true; exit 0' TERM INT
while true; do
  python3 -B -m anas_ai.worker --socket /vision/ai.sock --model /model --manifest /manifest --cache-dir /tmp --idle-seconds 3600 &
  worker=$!
  wait "$worker"
  sleep 1
done
