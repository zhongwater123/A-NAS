"""Exercise the system test's readiness prerequisite without a live API or delays."""

import subprocess
import unittest
from pathlib import Path

HELPER = Path(__file__).with_name("lib") / "system-test-health.sh"

PROBE = r"""
set -euo pipefail
. "$1"
ready_at=$2
calls=0
exec 3>&1
curl() {
  calls=$((calls + 1))
  echo "probe $*" >&3
  ((calls >= ready_at))
}
sleep() { echo "wait $1"; }
wait_for_api http://api.test 3 "before the next step"
echo continued
"""


class ApiReadinessTests(unittest.TestCase):
    def probe(self, ready_at):
        return subprocess.run(
            ["bash", "-c", PROBE, "test", str(HELPER), str(ready_at)],
            text=True, capture_output=True, check=False, timeout=5,
        )

    def test_continues_as_soon_as_ready_including_the_last_attempt(self):
        for ready_at in (1, 2, 3):
            with self.subTest(ready_at=ready_at):
                result = self.probe(ready_at)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count("probe "), ready_at)
                self.assertEqual(result.stdout.count("wait 0.2"), ready_at - 1)
                self.assertTrue(result.stdout.endswith("continued\n"))

    def test_exhaustion_stops_the_script_and_names_the_phase(self):
        result = self.probe(4)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.count("http://api.test/healthz"), 3)
        self.assertEqual(result.stdout.count("wait 0.2"), 2)
        self.assertNotIn("continued", result.stdout)
        self.assertIn("before the next step after 3 health checks", result.stderr)
