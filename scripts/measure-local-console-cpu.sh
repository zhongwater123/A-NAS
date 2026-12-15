#!/usr/bin/env bash
# Measures what the local console (Cage + Chromium) costs while nobody uses
# it, for example while the screen saver plays. Read-only: it reads cgroup,
# /proc and DRM counters at the start and end and prints the difference.
#
#   measure-local-console-cpu.sh [SECONDS]
#
# Any account can read the CPU figures. GPU engine time and the loaded VA-API
# driver need root or the kiosk's own account; without them those lines say so.
# See docs/investigations/2026-10-28-screensaver-video-cpu.md.
set -euo pipefail
export LC_ALL=C

seconds=${1:-60}
[[ $seconds =~ ^[1-9][0-9]*$ ]] || { echo "usage: $0 [SECONDS]" >&2; exit 2; }
hz=$(getconf CLK_TCK)

measurement_failed() { echo "$*; no measurement reported" >&2; exit 1; }

account=a-nas-kiosk
cage=$(pgrep -u "$account" -o -x cage || true)
[[ -n $cage ]] || { echo "the A-NAS local console (cage as $account) is not running" >&2; exit 1; }
process_scope() { sed -n 's/^0:://p' "/proc/$1/cgroup" 2>/dev/null; }
process_start() {
  local stat
  stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  # The field after the parenthesised name is field 3; start time is 22.
  # shellcheck disable=SC2086 # split the fields on purpose
  set -- ${stat##*) }
  [[ ${20:-} =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "${20}"
}
scope=$(process_scope "$cage" || true)
started=$(process_start "$cage" || true)
if [[ ! $scope =~ /user-[0-9]+\.slice/session-[^/]+\.scope$ || -z $started ]]; then
  measurement_failed "cannot identify the local console's logind session and start time"
fi
cgroup=/sys/fs/cgroup$scope
# Cage runs in a logind session scope. The user slice above it also holds
# the account's user manager, and any SSH session of the same account.
slice=${cgroup%/session-*.scope}

# The CPU aggregate is already scoped by cgroup. Use that same scope for
# the process details, not every browser or compositor on the host.
scope_pids() {
  local pid group
  while IFS= read -r pid; do
    group=$(process_scope "$pid") || continue
    if [[ $group == "$scope" || $group == "$scope/"* ]]; then
      printf '%s\n' "$pid"
    fi
  done
}
pids() { { printf '%s\n' "$cage"; pgrep -f '^/usr/lib/chromium/chromium' || true; } | scope_pids; }
usage() {
  local value
  value=$(sed -n 's/^usage_usec //p' "$1/cpu.stat") || return 1
  [[ $value =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$value"
}

# threads prints "TID:STARTTIME TICKS PROCESS-TYPE THREAD-NAME" for every thread of
# Cage and Chromium.
threads() {
  local pid task type stat name
  for pid in $(pids); do
    # Chromium rewrites its command line into one space-separated string.
    type=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -o -- '--type=[a-z-]*' | head -n 1 || true)
    type=${type#--type=}
    [[ $(cat "/proc/$pid/comm" 2>/dev/null) == cage ]] && type=cage
    for task in /proc/"$pid"/task/*; do
      stat=$(cat "$task/stat" 2>/dev/null) || continue
      # After the parenthesised name: $12 is utime, $13 stime (fields 14, 15).
      # shellcheck disable=SC2086 # split the fields on purpose
      set -- ${stat##*) }
      [[ ${12:-} =~ ^[0-9]+$ && ${13:-} =~ ^[0-9]+$ && ${20:-} =~ ^[0-9]+$ ]] || continue
      name=$(tr ' ' _ 2>/dev/null < "$task/comm") || continue
      # Do not pair counters across two lifetimes that reused a thread ID.
      printf '%s:%s %s %s %s\n' "${task##*/}" "${20}" "$((${12} + ${13}))" "${type:-browser}" "$name"
    done
  done
}

# engines prints "ENGINE NANOSECONDS" busy time summed over the DRM clients
# of Cage and Chromium. A client can sit behind several descriptors, so each
# drm-client-id counts once.
engines() {
  local pid fd
  for pid in $(pids); do
    for fd in /proc/"$pid"/fdinfo/*; do
      grep -s -E '^drm-(client-id|engine-[a-z-]+):' "$fd" || true
    done
  done | awk '
    $1 == "drm-client-id:" { client = $2; next }
    $1 ~ /^drm-engine-capacity-/ { next }
    !seen[client, $1]++ { name = substr($1, 12, length($1) - 12); busy[name] += $2 }
    END { for (name in busy) print name, busy[name] }' | sort
}

# Sample boot time next to the cgroup reads. Wall time can jump on sync.
sample_time() {
  local uptime
  read -r uptime _ </proc/uptime || return 1
  [[ $uptime =~ ^[0-9]+[.][0-9]+$ ]] || return 1
  printf '%s\n' "$uptime"
}
start=$(sample_time) || measurement_failed "the elapsed time could not be measured"
before_scope=$(usage "$cgroup") || measurement_failed "cannot read the initial session CPU counter"
before_slice=$(usage "$slice") || measurement_failed "cannot read the initial user slice CPU counter"
before_threads=$(threads)
before_engines=$(engines)
sleep "$seconds"
end=$(sample_time) || measurement_failed "the elapsed time could not be measured"
after_scope=$(usage "$cgroup") || measurement_failed "cannot read the final session CPU counter"
after_slice=$(usage "$slice") || measurement_failed "cannot read the final user slice CPU counter"
after_threads=$(threads)
after_engines=$(engines)
gpu=$({ pgrep -f '^/usr/lib/chromium/chromium --type=gpu-process' || true; } | scope_pids | sed -n '1p')
if [[ $(process_scope "$cage") != "$scope" || $(process_start "$cage") != "$started" ]]; then
  measurement_failed "the local console changed sessions or restarted"
fi
if ! awk -v s1="$before_scope" -v s2="$after_scope" -v u1="$before_slice" -v u2="$after_slice" \
  'BEGIN { exit !(s2 >= s1 && u2 >= u1) }'; then
  measurement_failed "a CPU counter decreased during the sample"
fi
# Rates are over the time actually elapsed, reading the counters included.
seconds=$(awk -v a="$start" -v b="$end" 'BEGIN { if (b - a < 0.05) exit 1; printf "%.2f", b - a }') ||
  measurement_failed "the elapsed time could not be measured"

cores() { awk -v a="$1" -v b="$2" -v s="$seconds" 'BEGIN { printf "%.3f", (b - a) / 1e6 / s }'; }
echo "time:          $(date --iso-8601=seconds), over ${seconds}s"
echo "kiosk account: $account"
echo "session scope: $(cores "$before_scope" "$after_scope") cores  ${cgroup#/sys/fs/cgroup}"
echo "user slice:    $(cores "$before_slice" "$after_slice") cores  ${slice#/sys/fs/cgroup}"

if [[ -z $before_engines ]]; then
  echo "GPU engines:   unreadable (needs root or the kiosk account)"
else
  join <(echo "$before_engines") <(echo "$after_engines") |
    awk -v s="$seconds" '{ printf "GPU %-14s %5.1f%% busy\n", $1 ":", ($3 - $2) / 1e9 / s * 100 }'
fi
if [[ -n $gpu ]] && maps=$(cat "/proc/$gpu/maps" 2>/dev/null); then
  driver=$(grep -o '[^/]*_drv_video\.so' <<<"$maps" | sort -u | tr '\n' ' ' || true)
  echo "VA-API driver: ${driver:-none loaded}"
else
  echo "VA-API driver: unreadable (needs root or the kiosk account)"
fi

echo "busiest threads (cores):"
join <(sort <<<"$before_threads") <(sort <<<"$after_threads") |
  awk -v hz="$hz" -v s="$seconds" '{ d = ($5 - $2) / hz / s; if (d >= 0.005) printf "  %.3f  %-13s %s\n", d, $3, $4 }' |
  sort -rn | head -n 15
