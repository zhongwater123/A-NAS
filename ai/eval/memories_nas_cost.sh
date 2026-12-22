#!/usr/bin/env bash
# E2 gate 3 on the Experimental NAS: the daily memories pass, models left out,
# on synthetic libraries (eval.memories_cost --synthetic --adopted). No dataset
# and no photo goes to the device (ai/AGENTS.md): the libraries are made on the
# NAS from a seed by eval/memories_synth.py. Development only: it runs as an
# unprivileged account and changes nothing on the device but its own directory.
#
# The directory beside this script holds, from the repository, ai/eval/ (the
# memories_*.py modules with __init__.py, importance_head.py and datasets.py) and
# internal/photos/textroute/route.json, which memories_signals reads on import;
# the runtime of the installed release supplies Python with NumPy and Pillow.
# The run sits in a user scope of its own; every second it records the NAS's
# MemAvailable, the scope's memory, the load and the hottest thermal zone, and
# below 700 MiB available it stops the run, as ocr_nas_bench.sh does. The pass runs
# on one thread, as in the product (memories_cost sets it for its children).
#
# Run it detached, so that it outlives the SSH session. That needs lingering: without
# it the user's units stop with the last session. Check first; if it says "no", ask
# the NAS's administrator to turn it on:
#
#   loginctl show-user "$USER" --property=Linger
#   systemd-run --user --unit memories-cost --working-directory="$HOME/memories-cost" \
#     bash "$HOME/memories-cost/memories_nas_cost.sh"
#
# To stop it, stop the run's scope: the script then writes its last line and ends by
# itself. Stopping memories-cost alone would leave the scope running with nothing
# watching the memory. Before another run, clear the failed unit:
#
#   systemctl --user stop memories-cost-run.scope
#   systemctl --user reset-failed memories-cost
#
# To clean up, copy the results out and delete this script's directory.
#
# SIZES (default "10000 30000 100000") selects the libraries; results go to
# runs/ beside the script: cost.log, cost.memory.csv and synthetic-cost.json.
set -uo pipefail
root=$(dirname "$(readlink -f "$0")")
sizes=${SIZES:-10000 30000 100000}
python=/usr/lib/a-nas/ai/runtime/bin/python
out="$root/runs"
mkdir -p "$out"
export PYTHONDONTWRITEBYTECODE=1
echo 1000 > /proc/self/oom_score_adj

available() { awk '$1 == "MemAvailable:" { print int($2 / 1024) }' /proc/meminfo; }
hottest() { cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1; }
mib() { local value; value=$(cat "$1" 2>/dev/null) || value=0; echo $((value >> 20)); }

uid=$(id -u)
scope="/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/app.slice/memories-cost-run.scope"
sample() {
  local log=$1 free
  echo "time,mem_available_mib,scope_current_mib,scope_peak_mib,load1,temp_mc" > "$log"
  for _ in $(seq 1 100); do [ -d "$scope" ] && break; sleep 0.1; done
  while [ -d "$scope" ]; do
    free=$(available)
    echo "$(date +%s),$free,$(mib "$scope/memory.current"),$(mib "$scope/memory.peak"),$(cut -d' ' -f1 /proc/loadavg),$(hottest)" >> "$log"
    if [ "$free" -lt 700 ]; then
      echo "$(date +%s),watchdog: MemAvailable $free MiB, stopping the run" >> "$log"
      xargs -r kill < "$scope/cgroup.procs"
      break
    fi
    sleep 1
  done
}

{
  echo "$(date -Is) start: sizes $sizes, $(nproc) CPUs, MemAvailable $(available) MiB, load $(cut -d' ' -f1-3 /proc/loadavg)"
  "$python" -c 'import numpy, platform; print("python", platform.python_version(), "numpy", numpy.__version__)'
} >> "$out/cost.log" 2>&1
sample "$out/cost.memory.csv" &
sampler=$!
# shellcheck disable=SC2086 # SIZES is a list of numbers
(cd "$root/ai" && systemd-run --user --scope --quiet --unit memories-cost-run -p MemorySwapMax=0 \
  "$python" -m eval.memories_cost --synthetic $sizes --adopted --out "$out/synthetic-cost.json") >> "$out/cost.log" 2>&1
status=$?
wait "$sampler"
echo "$(date -Is) end: status $status, MemAvailable $(available) MiB" >> "$out/cost.log"
exit $status
