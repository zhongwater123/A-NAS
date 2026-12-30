"""Exercise the release-key acceptance helpers without Docker or signing keys."""

import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("test-release-key.sh")
INDEX = "Get:1 file:/repo dev InRelease [200 B]"
INSTALLED = "installed 3"
EXPECTED_REJECTION = "The following signatures were invalid: key is revoked"


class ReleaseKeyEvidenceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        script = SCRIPT.read_text()
        # Run the exact helper bodies and PASS/FAIL wrapper; do not start the
        # script's signing ceremony or execute the recorded container command.
        cls.helpers = (
            script[script.index("check() {") : script.index("fails() {")]
            + script[script.index("accepts() {") : script.index("# packages REPO")]
            + script[script.index("installs_from() {") : script.index('check "apt installs from it')]
        )

    def run_probe(self, helper, status, transcript):
        env = {
            "PATH": "/usr/bin:/bin",
            "LC_ALL": "C",
            "FIXTURE_STATUS": str(status),
            "FIXTURE_TRANSCRIPT": transcript,
        }
        wrapper = (
            r"""
set -uo pipefail
IMAGE=test-image work=/not-used failures=0
docker() {
  printf '%s\n' "$FIXTURE_TRANSCRIPT"
  return "$FIXTURE_STATUS"
}
"""
            + self.helpers
            + r"""
work=$2
check fixture "$1" repo keyring 3
cat "$work/log"
((failures == 0))
"""
        )
        return subprocess.run(
            ["/bin/bash", "--noprofile", "--norc", "-c", wrapper, "fixture", helper, self.directory.name],
            env=env,
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)

    def test_nonzero_run_cannot_pass_on_partial_index_progress(self):
        result = self.run_probe("accepts", 100, INDEX + "\nE: reading fixture package index failed")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL fixture", result.stdout)
        self.assertIn("reading fixture package index failed", result.stdout)

    def test_nonzero_run_cannot_pass_on_last_install_line(self):
        result = self.run_probe("installs_from", 125, INSTALLED + "\ncontainer interrupted")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL fixture", result.stdout)
        self.assertIn("container interrupted", result.stdout)

    def test_completed_expected_observations_pass(self):
        for name, line in (("accepts", INDEX), ("installs_from", INSTALLED)):
            with self.subTest(name=name):
                result = self.run_probe(name, 0, line)
                self.assertEqual(result.returncode, 0, result.stdout)
                self.assertIn("PASS fixture", result.stdout)

    def test_success_status_without_expected_observation_is_not_evidence(self):
        for name in ("accepts", "installs_from"):
            with self.subTest(name=name):
                result = self.run_probe(name, 0, "unrelated success output")
                self.assertEqual(result.returncode, 1)
                self.assertIn("FAIL fixture", result.stdout)

    def test_failure_mentioning_revocation_is_not_enough(self):
        for status, transcript in ((125, INDEX + "\n" + EXPECTED_REJECTION), (100, EXPECTED_REJECTION),
                                   (0, INDEX + "\n" + EXPECTED_REJECTION)):
            with self.subTest(status=status):
                result = self.run_probe("refuses", status, transcript)
                self.assertEqual(result.returncode, 1)
                self.assertIn("FAIL fixture", result.stdout)

    def test_revoked_key_negative_check_still_accepts_the_expected_rejection(self):
        result = self.run_probe("refuses", 100, INDEX + "\n" + EXPECTED_REJECTION)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("PASS fixture", result.stdout)
        result = self.run_probe("refuses", 100, INDEX + "\nfixture package index unavailable")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FAIL fixture", result.stdout)
