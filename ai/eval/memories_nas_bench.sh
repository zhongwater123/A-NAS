#!/usr/bin/env bash
# Stage 7 of the album-memories experiment on the Experimental NAS (E2 gate 3,
# 选型卡 · B): one daily pass without the models (eval.memories_cost), then the
# captions and titles of stage 6's 31 stories through the delivered Qwen3.5-4B
# (eval.memories_generate), each step in its own user scope. Development only:
# it runs as an unprivileged account and changes nothing on the device but its
# own directory. The once-a-second sampling and the 700 MiB watchdog are those
# of ocr_nas_bench.sh, so the numbers compare with the OCR measurements
# (docs/research/photo-ocr-model-evaluation.md).
#
# eval/memories_nas_pack.py builds the bundle this script sits in:
#   a/      eval-a's ai/eval and internal/photos/textroute/route.json (the cost step)
#   b/      the same from eval-b at the stage 5 v4 commit (the generate step)
#   data/   signals, stacks, trips, vectors, the importance head, stage6-stories.json
#           and camroll-yfcc20/<user>/images/ with those stories' photos
#   llama/  and models/ are not packed: copy or link the delivered llama-server build
#           (with its libraries) and Qwen3.5-4B-Q4_K_M.gguf + mmproj-Qwen3.5-4B-f16.gguf.
# The runtime of the installed release supplies Python with NumPy and Pillow.
# Run it detached, so that it outlives the SSH session:
#
#   systemd-run --user --unit memories-bench --working-directory="$HOME/memories-bench" \
#     -E THREADS=6 bash "$HOME/memories-bench/memories_nas_bench.sh"
#
# THREADS (default 6, every core but two, as the Worker), STEPS (default
# "cost generate") and PORT (default 8095) select the run; results go to
# runs/t<THREADS>/ beside the script: bench.log, <step>.memory.csv,
# stage7-cost.json, stage7-generate.json, stage7-captions.json, llama-server.log.
set -uo pipefail
root=$(dirname "$(readlink -f "$0")")
threads=${THREADS:-6}
steps=${STEPS:-cost generate}
port=${PORT:-8095}
python=/usr/lib/a-nas/ai/runtime/bin/python
out="$root/runs/t$threads"
mkdir -p "$out"
export PYTHONDONTWRITEBYTECODE=1 ANAS_DATASETS="$root/data" LD_LIBRARY_PATH="$root/llama"
echo 1000 > /proc/self/oom_score_adj

available() { awk '$1 == "MemAvailable:" { print int($2 / 1024) }' /proc/meminfo; }
hottest() { cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1; }
mib() { local value; value=$(cat "$1" 2>/dev/null) || value=0; echo $((value >> 20)); }
stat_mib() { awk -v key="$2" '$1 == key { print int($2 / 1048576) }' "$1/memory.stat" 2>/dev/null || echo 0; }

sample() { # SCOPE LOG: one line a second while the scope exists
  local scope=$1 log=$2 free
  echo "time,mem_available_mib,scope_current_mib,scope_peak_mib,scope_anon_mib,scope_file_mib,load1,temp_mc" > "$log"
  for _ in $(seq 1 100); do [ -d "$scope" ] && break; sleep 0.1; done
  while [ -d "$scope" ]; do
    free=$(available)
    echo "$(date +%s),$free,$(mib "$scope/memory.current"),$(mib "$scope/memory.peak"),$(stat_mib "$scope" anon),$(stat_mib "$scope" file),$(cut -d' ' -f1 /proc/loadavg),$(hottest)" >> "$log"
    if [ "$free" -lt 700 ]; then
      echo "$(date +%s),watchdog: MemAvailable $free MiB, stopping $scope" >> "$log"
      xargs -r kill < "$scope/cgroup.procs"
      break
    fi
    sleep 1
  done
}

uid=$(id -u)
step() { # NAME DIR COMMAND...: one step in its own scope, with its memory log
  local name=$1 dir=$2 scope status sampler
  shift 2
  scope="/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/app.slice/memories-$name.scope"
  echo "$(date -Is) start $name: $threads threads, MemAvailable $(available) MiB, load $(cut -d' ' -f1-3 /proc/loadavg)" >> "$out/bench.log"
  sample "$scope" "$out/$name.memory.csv" &
  sampler=$!
  (cd "$dir" && systemd-run --user --scope --quiet --unit "memories-$name" -p MemorySwapMax=0 "$@") >> "$out/bench.log" 2>&1
  status=$?
  wait "$sampler"
  echo "$(date -Is) end $name: status $status, MemAvailable $(available) MiB" >> "$out/bench.log"
}

# The generate step: the server and the client share one scope, so its peak is
# the model's plus the client's; VmHWM gives the server's own peak.
generate() {
  local root=$1 port=$2 threads=$3 out=$4 python=$5 server status
  "$root/llama/llama-server" -m "$root/models/Qwen3.5-4B-Q4_K_M.gguf" --mmproj "$root/models/mmproj-Qwen3.5-4B-f16.gguf" \
    --host 127.0.0.1 --port "$port" -c 8192 -np 1 -t "$threads" -tb "$threads" --jinja --no-webui \
    --cache-ram 0 --ctx-checkpoints 0 --image-max-tokens 1024 --load-mode mmap > "$out/llama-server.log" 2>&1 &
  server=$!
  for _ in $(seq 1 180); do
    "$python" -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:$port/health', timeout=2)" 2>/dev/null && break
    sleep 1
  done
  "$python" -m eval.memories_generate --stories "$root/data/stage6-stories.json" --url "http://127.0.0.1:$port" \
    --per-kind 100 --kinds event on_this_day --variants captioned --signals "$root/data/camroll-signals.csv" \
    --trips "$root/data/camroll-trips.json" --captions "$out/stage7-captions.json" --out "$out/stage7-generate.json"
  status=$?
  echo "llama-server $(grep VmHWM "/proc/$server/status")" >> "$out/bench.log"
  kill "$server"
  wait "$server"
  return "$status"
}
export -f generate

for name in $steps; do
  case $name in
    cost)
      step cost "$root/a/ai" "$python" -m eval.memories_cost --signals "$root/data/camroll-signals.csv" \
        --stacks "$root/data/camroll-stacks.json" --model-dir "$root/data/vectors" --head "$root/data/importance-head.npz" \
        --trips "$root/data/camroll-trips.json" --out "$out/stage7-cost.json" ;;
    generate)
      step generate "$root/b/ai" bash -c 'generate "$@"' _ "$root" "$port" "$threads" "$out" "$python" ;;
    *) echo "$(date -Is) unknown step $name" >> "$out/bench.log" ;;
  esac
done
echo "$(date -Is) done" >> "$out/bench.log"
