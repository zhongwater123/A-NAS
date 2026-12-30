"""Exercise the exact data-store health checks using disposable journal replies.

Only the store-readiness block is run: no root, real journal, systemd,
database, or installed device is needed to check which startup it accepts.
"""

import os
from pathlib import Path
import subprocess
import unittest


SCRIPT = Path(__file__).resolve().parent.parent / "deploy/site/a-nas-check.sh"
OLD = "1" * 32
CURRENT = "2" * 32

COMMANDS = r'''
set -uo pipefail
unit=anas-workspace
database=workspace/workspace.db
name=workspace
sleeps=0
exec 3<<<"$INVOCATIONS"

pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; }
sleep() { sleeps=$((sleeps + 1)); }

systemctl() {
  case "$*" in
    "show -p ActiveEnterTimestamp --value anas-workspace.service")
      printf '%s\n' "$ACTIVATED"
      ;;
    "show -p InvocationID --value anas-workspace.service" | "show -p InvocationID -p ActiveState anas-workspace.service")
      local value
      IFS= read -r value <&3 || value=$LAST_INVOCATION
      if [[ "$value" == error ]]; then
        # A command failure cannot certify even nonempty, plausible stdout.
        printf '%s\n' "$OLD_INVOCATION"
        return 1
      fi
      if [[ "$4" == --value ]]; then
        printf '%s\n' "$value"
      else
        printf 'ActiveState=%s\nInvocationID=%s\n' "$ACTIVE_STATE" "$value"
      fi
      ;;
    *) return 2 ;;
  esac
}

journalctl() {
  if [[ "$*" == *"--since $ACTIVATED"* && -n "$ACTIVATED" || "$*" == *"--since today"* ]]; then
    # Both invocations occurred in the same displayed second, so --since
    # selects both. There is no current ready line unless CURRENT_LOG has one.
    printf '%s\n%s\n' "$OLD_LOG" "$CURRENT_LOG"
    return "$JOURNAL_STATUS"
  fi
  [[ $# -eq 5 && "$1 $2 $3 $4" == '-o cat --no-pager _SYSTEMD_UNIT=anas-workspace.service' ]] || return 2
  case "$5" in
    "_SYSTEMD_INVOCATION_ID=$OLD_INVOCATION") printf '%s\n' "$OLD_LOG" ;;
    "_SYSTEMD_INVOCATION_ID=$CURRENT_INVOCATION")
      printf '%s\n' "$CURRENT_LOG"
      return "$JOURNAL_STATUS"
      ;;
    *) printf 'workspace service ready\n' ;; # Invalid identity cannot authorize a journal read.
  esac
}
'''


def workspace_store_check(**overrides):
    source = SCRIPT.read_text(encoding="utf-8")
    # Retain the real poll and PASS/FAIL decision, without probing its mount
    # and root-only setup.
    reader = source[source.index("store_state() {\n"):source.index("if mountpoint -q /srv/a-nas/data; then\n  for store")]
    start = source.index("      continue\n    fi\n", source.index("# A store on the data volume"))
    start += len("      continue\n    fi\n")
    end = source.index("  done\nelse\n", start)
    return subprocess.run(
        ["bash", "-s"],
        input=COMMANDS + reader + source[start:end] + "printf 'sleeps=%s\\n' \"$sleeps\"\n",
        env={
            "PATH": os.environ.get("PATH", os.defpath),
            "LC_ALL": "C",
            "OLD_INVOCATION": OLD,
            "CURRENT_INVOCATION": CURRENT,
            "INVOCATIONS": CURRENT,
            "LAST_INVOCATION": CURRENT,
            "OLD_LOG": "workspace service ready",
            "CURRENT_LOG": "workspace entering startup",
            "ACTIVE_STATE": "active",
            "JOURNAL_STATUS": "0",
            "ACTIVATED": "Fri 2026-12-11 10:00:00 UTC",
            **overrides,
        },
        capture_output=True,
        text=True,
        check=True,
    ).stdout


class StoreReadinessTest(unittest.TestCase):
    def test_same_second_old_ready_line_is_not_accepted(self):
        output = workspace_store_check()
        self.assertIn("FAIL store:anas-workspace", output)
        self.assertIn("(no ready line)", output)
        self.assertIn("sleeps=30", output)

    def test_unknown_invocation_never_falls_back_to_previous_logs(self):
        for value in ("", "0" * 32, "not-an-id", "error"):
            with self.subTest(value=value):
                output = workspace_store_check(
                    ACTIVATED="", INVOCATIONS=value, LAST_INVOCATION=value
                )
                self.assertIn("FAIL store:anas-workspace", output)
                self.assertIn("(no ready line)", output)

    def test_first_start_ready_is_accepted_without_waiting(self):
        for active_state in ("active", "reloading", "refreshing"):
            with self.subTest(active_state=active_state):
                output = workspace_store_check(
                    OLD_LOG="", CURRENT_LOG="workspace service ready", ACTIVE_STATE=active_state
                )
                self.assertIn("PASS anas-workspace serves ", output)
                self.assertIn("sleeps=0", output)

    def test_latest_current_store_line_wins(self):
        for label in ("store unavailable", "store lost"):
            with self.subTest(label=label):
                output = workspace_store_check(CURRENT_LOG=f"workspace service ready\nworkspace {label}")
                self.assertIn("FAIL store:anas-workspace", output)
                self.assertIn(f"(workspace {label})", output)
                self.assertIn("sleeps=30", output)

    def test_a_restart_during_the_journal_query_retries_with_the_new_id(self):
        output = workspace_store_check(
            INVOCATIONS=f"{OLD}\n{CURRENT}", CURRENT_LOG="workspace service ready"
        )
        self.assertIn("PASS anas-workspace serves ", output)
        self.assertIn("sleeps=1", output)

    def test_rejected_ready_line_does_not_survive_until_timeout(self):
        output = workspace_store_check(INVOCATIONS=f"{OLD}\n{CURRENT}")
        self.assertIn("FAIL store:anas-workspace", output)
        self.assertIn("(no ready line)", output)
        self.assertIn("sleeps=30", output)

    def test_stopped_unit_cannot_reuse_its_last_invocation(self):
        for active_state in ("inactive", "failed"):
            with self.subTest(active_state=active_state):
                output = workspace_store_check(ACTIVE_STATE=active_state, CURRENT_LOG="workspace service ready")
                self.assertIn("FAIL store:anas-workspace", output)
                self.assertIn("(no ready line)", output)

    def test_failed_journal_command_does_not_certify_partial_stdout(self):
        output = workspace_store_check(JOURNAL_STATUS="1", CURRENT_LOG="workspace service ready")
        self.assertIn("FAIL store:anas-workspace", output)
        self.assertIn("(no ready line)", output)
