"""Run a-nas-check's decision on the units VNAS needs, without an installed system."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parent.parent / "deploy/site/a-nas-check.sh"
KEY = "/etc/credstore.encrypted/a-nas-assistant-deepseek"
UNITS = ("anas-assistant-gateway.service", "anas-assistant-cron-waker.service", "anas-videocut-planner.service")

COMMANDS = r"""
set -uo pipefail
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$1"; }
sleep() { :; }
systemctl() {
  local state=active
  [[ "${!#}" == "$DOWN" ]] && state=$DOWN_STATE
  if [[ "$2" == --quiet ]]; then [[ "$state" == active ]]; else echo "$state"; fi
}
"""


def vnas_check(*, key=True, down="", state="failed"):
    source = SCRIPT.read_text(encoding="utf-8")
    function = source.index("unit_active() {")
    start = source.index("# VNAS runs while the administrator's model key is saved")
    body = source[function : source.index("\n}\n", function) + 3] + source[start : source.index("\nfi\n", start) + 4]
    with tempfile.TemporaryDirectory() as tmp:
        saved = Path(tmp) / "key"
        if key:
            saved.touch()
        result = subprocess.run(
            ["bash", "-s"],
            input=COMMANDS + body.replace(KEY, '"$FIXTURE_KEY"'),
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "LC_ALL": "C",
                "FIXTURE_KEY": str(saved),
                "DOWN": down,
                "DOWN_STATE": state,
            },
            text=True,
            capture_output=True,
            check=True,
            timeout=10,
        )
    return result.stdout.splitlines()


class VnasUnitsTest(unittest.TestCase):
    def test_every_unit_is_reported_while_the_key_is_saved(self):
        self.assertEqual(vnas_check(), [f"PASS {unit} is active" for unit in UNITS])

    def test_one_unit_that_does_not_run_fails_the_check(self):
        for unit in UNITS:
            # A unit that keeps restarting is between two starts, not running.
            for state in ("failed", "inactive", "activating"):
                with self.subTest(unit=unit, state=state):
                    lines = vnas_check(down=unit, state=state)
                    self.assertEqual([line for line in lines if line.startswith("FAIL")], [f"FAIL unit:{unit}"])

    def test_nothing_is_asked_of_them_without_the_key(self):
        lines = vnas_check(key=False, down=UNITS[0])
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("INFO VNAS"))


if __name__ == "__main__":
    unittest.main()
