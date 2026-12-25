#!/usr/bin/env bash
# Inside a throwaway or demo A-NAS, as root: what videocut_plan_hermes.py needs around one member's planning
# instance (docs/development/ai-development.md, 经真实 Hermes 跑), and undoing it.
#
#   videocut_plan_hermes_env.sh setup ACCOUNT
#   videocut_plan_hermes_env.sh teardown ACCOUNT
#
# setup points the member's planning instance at the evaluation's VideoCut stand-in (/run/vc-eval/videocut.sock)
# and at a copy of the planning policy that a pushing variant may change, puts this checkout's videocut MCP server
# beside that copy (managed-plan-eval/videocut/, which the product's variant, pushed, runs), stops the member's everyday VNAS,
# curator and scheduled tasks (they share the Hermes home every round resets), and has the gateway log whole messages. VideoCut and
# every other member's VNAS stay as they are. teardown undoes it, and keeps of the gateway's log, for the time
# whole messages were logged, only how many messages each request had, as the product logs it. A setup that fails undoes itself.
set -euo pipefail
what=${1:?setup or teardown}
account=${2:?the member whose planning instance plays the rounds}
unit=anas-assistant-plan@$account.service
others=("anas-assistant-cron@$account.service" "anas-assistant-curator@$account.service")
# Each record of a gateway log with its messages keeps only how many there were.
scrub=$(cat <<'PY'
import json, os, sys
path = sys.argv[1]
lines = []
with open(path, encoding="utf-8") as source:
    for line in source:
        try:
            record = json.loads(line)
        except ValueError:
            lines.append(line)
            continue
        if isinstance(record.get("messages"), list):
            record["messages"] = len(record["messages"])
            line = json.dumps(record, ensure_ascii=False) + "\n"
        lines.append(line)
stat = os.stat(path)
with open(path + ".tmp", "w", encoding="utf-8") as out:
    out.writelines(lines)
os.chown(path + ".tmp", stat.st_uid, stat.st_gid)
os.chmod(path + ".tmp", stat.st_mode)
os.replace(path + ".tmp", path)
PY
)
failed=0
try() { "$@" || { echo "failed: $*" >&2; failed=1; }; }
# What setup did, undone, also when it stopped halfway. A step that fails is said and the rest still done: the member's
# tasks must not stay masked because the gateway did not start.
undo() {
  local log=/var/log/anas-assistant-gateway/requests.jsonl file
  try systemctl stop "$unit"
  try rm -f "/etc/systemd/system/$unit.d/vc-eval.conf" /etc/systemd/system/anas-assistant-gateway.service.d/vc-eval.conf
  rmdir "/etc/systemd/system/$unit.d" 2>/dev/null || true
  rmdir /etc/systemd/system/anas-assistant-gateway.service.d 2>/dev/null || true
  try systemctl daemon-reload
  # The gateway keeps its log open, and would go on writing to the file scrub replaces: it is off meanwhile, and comes
  # back also when a file could not be scrubbed.
  try systemctl stop anas-assistant-gateway.service
  for file in "$log" "$log".1 "$log".2 "$log".3 "$log".4; do
    [[ -f $file ]] || continue
    python3 -c "$scrub" "$file" || { echo "$file still holds whole messages" >&2; failed=1; }
  done
  try systemctl start anas-assistant-gateway.service
  if [[ -e /run/vc-eval/round-added ]]; then
    try rm -rf /run/anas-videocut-planner /run/anas-assistant-videocut/round
  fi
  try rm -rf /usr/lib/a-nas/assistant/managed-plan-eval /run/vc-eval
  try systemctl unmask --runtime "${others[@]}"
  try systemctl start "anas-assistant-api@$account.socket" "anas-assistant-curator@$account.timer"
  grep -c '"messages": \[' "$log" || true
  try systemctl is-active anas-assistant-gateway.service
}
case $what in
setup)
  lib=/usr/lib/a-nas/assistant
  test ! -e "/etc/systemd/system/$unit.d/vc-eval.conf" || { echo "already set up" >&2; exit 1; }
  trap 'trap - EXIT; echo "setup failed: undoing it" >&2; undo; exit 1' EXIT
  install -d -m 0755 /run/vc-eval
  rm -rf "$lib/managed-plan-eval"
  cp -a "$lib/managed-plan" "$lib/managed-plan-eval"
  repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  install -d -m 0755 "$lib/managed-plan-eval/videocut"
  install -m 0644 "$repo/ai/assistant/anas_videocut_mcp.py" "$repo/ai/assistant/anas_window_call.py" "$lib/managed-plan-eval/videocut/"
  # The unit's binds again, with VideoCut's socket replaced by the stand-in's (a reset list, so that no two binds
  # share a destination). systemd keeps BindPaths and BindReadOnlyPaths in one list, which an empty assignment of
  # either clears: both kinds are given again. The - stays: the stand-in's socket is there only during a round, and
  # the instance must start between two as well.
  binds=$(systemctl cat "$unit" | grep -E '^Bind(ReadOnly)?Paths=' | sed -e 's#^BindReadOnlyPaths=-/run/a-nas-videocut-assistant/assistant.sock:#BindReadOnlyPaths=-/run/vc-eval/videocut.sock:#')
  grep -q '^BindReadOnlyPaths=-/run/vc-eval/videocut.sock:/run/anas-assistant-videocut/videocut.sock$' <<<"$binds" ||
    { echo "the unit binds VideoCut's socket otherwise than expected" >&2; exit 1; }
  # Where this checkout's planner and MCP server hand a round over (hand_round in videocut-planner.py). A package from
  # before that has neither the directories nor the bind.
  round=/run/anas-videocut-planner/$account:/run/anas-assistant-videocut/round
  if ! grep -q '^BindReadOnlyPaths=-*/run/anas-videocut-planner/' <<<"$binds"; then
    touch /run/vc-eval/round-added
    install -d -m 0700 /run/anas-videocut-planner
    install -d -g "$account" -m 0750 "/run/anas-videocut-planner/$account"
    install -d -m 0755 "${round#*:}"
    binds+=$'\n'BindReadOnlyPaths=$round
  fi
  install -d "/etc/systemd/system/$unit.d"
  {
    echo '[Service]'
    echo "Environment=HERMES_MANAGED_DIR=$lib/managed-plan-eval"
    echo 'BindReadOnlyPaths='
    echo "$binds"
  } > "/etc/systemd/system/$unit.d/vc-eval.conf"
  install -d /etc/systemd/system/anas-assistant-gateway.service.d
  printf '[Service]\nEnvironment=GATEWAY_LOG_MESSAGES=1\n' > /etc/systemd/system/anas-assistant-gateway.service.d/vc-eval.conf
  systemctl daemon-reload
  # The member's everyday VNAS, its weekly curator and its scheduled tasks share the Hermes home every round resets:
  # off for the run. The tasks' unit is masked, for root's cron waker starts it whenever one is due, and the curator's
  # with it; a task due meanwhile runs after teardown.
  systemctl stop "anas-assistant-api@$account.socket" "anas-assistant-curator@$account.timer"
  systemctl mask --runtime "${others[@]}"
  systemctl stop "anas-assistant-api@$account.service" "anas-assistant@$account.service" "${others[@]}" "$unit" || true
  systemctl restart anas-assistant-gateway.service
  systemctl is-active anas-assistant-gateway.service
  systemctl show "$unit" -p Environment | tr ' ' '\n' | grep HERMES_MANAGED_DIR
  systemctl show "$unit" -p BindReadOnlyPaths | tr ' ' '\n' | grep -E 'videocut'
  trap - EXIT
  ;;
teardown)
  undo
  exit "$failed"
  ;;
*)
  echo "setup or teardown" >&2
  exit 2
  ;;
esac
