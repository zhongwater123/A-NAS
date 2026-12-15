"""Test only the provisioning wizard's evidence stage, never the wizard itself."""

import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("provision-v1.0.1-rc.sh")
START = "evidence_dir=/var/lib/a-nas/acceptance\n"
END = 'warn "A normal reboot'
VERSION = "1.0.1~rc.99"

# Source only the bounded region below with stand-ins for every system probe
# and the privileged directory setup. Only normal temp-file commands are real.
SHELL = r"""
set -euo pipefail
stable_disk=/synthetic-unused
install() {
  [[ "$1" == -d && "${@: -1}" == "$EVIDENCE_DIR" ]] || return 91
  mkdir -p -- "$EVIDENCE_DIR"
}
date() { printf 'capture=%s\n' "$FIXTURE_TAG"; }
dpkg-query() {
  case "$FIXTURE_FAILURE" in
    dpkg) return 61 ;;
    unpacked)
      if [[ "$*" == *db:Status-Status* ]]; then printf 'unpacked %s' "$VERSION"; else printf '%s' "$VERSION"; fi
      return 0 ;;
    version-empty) return 0 ;;
    version-different) printf '%s' '1.0.1~rc.98'; return 0 ;;
  esac
  if [[ "$*" == *db:Status-Status* ]]; then printf 'installed '; fi
  printf '%s' "$VERSION"
}
timedatectl() { case "$1" in status) echo clock-ok;; *) return 1;; esac; }
lsblk() { echo disks-ok; }
findmnt() { echo mount-ok; }
btrfs() {
  if [[ "$FIXTURE_FAILURE" == btrfs ]]; then
    echo 'fixture: required probe failed' >&2
    return 74
  fi
  echo filesystem-ok
}
smartctl() { return 2; }
systemctl() { echo services-ok; }
say() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*"; }
"""


@unittest.skipUnless(sys.platform == "linux", "the provisioning wizard is for Debian")
class ProvisionEvidenceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name, "evidence")
        self.final = self.directory / f"{VERSION}.txt"
        source = SCRIPT.read_text(encoding="utf-8")
        _, start, rest = source.partition(START)
        block, end, _ = rest.partition(END)
        self.assertEqual(start, START)
        self.assertEqual(end, END)
        self.shell = SHELL + '\nevidence_dir="$EVIDENCE_DIR"\n' + block

    def run_stage(self, tag, failure=""):
        return subprocess.run(
            ["bash", "-s"],
            input=self.shell,
            env={
                "PATH": os.environ["PATH"], "EVIDENCE_DIR": str(self.directory), "VERSION": VERSION,
                "FIXTURE_TAG": tag, "FIXTURE_FAILURE": failure,
            },
            text=True,
            capture_output=True,
            check=False,
        )

    def assert_complete(self, tag):
        self.assertEqual(list(self.directory.iterdir()), [self.final])
        data = self.final.read_text(encoding="utf-8")
        self.assertIn(f"capture={tag}\n", data)
        self.assertIn(f"release=a-nas {VERSION}\n", data)
        self.assertTrue(data.endswith("services-ok\n"), data)
        self.assertEqual(stat.S_IMODE(self.final.stat().st_mode), 0o640)
        return data

    def test_required_probe_failure_does_not_publish_first_record(self):
        ran = self.run_stage("first", "btrfs")
        self.assertEqual(ran.returncode, 74, ran)
        self.assertNotIn("Host acceptance evidence:", ran.stdout)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_required_probe_failure_preserves_same_version_evidence(self):
        first = self.run_stage("first")
        self.assertEqual(first.returncode, 0, first)
        original = self.assert_complete("first")
        ran = self.run_stage("failed retry", "btrfs")
        self.assertEqual(ran.returncode, 74, ran)
        self.assertNotIn("Host acceptance evidence:", ran.stdout)
        self.assertEqual(self.assert_complete("first"), original)

    def test_same_version_unpacked_but_not_configured_is_not_installed(self):
        self.assert_version_unproven(self.run_stage("half-installed", "unpacked"))
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_failed_package_query_cannot_publish_a_versionless_record(self):
        ran = self.run_stage("no package answer", "dpkg")
        self.assertEqual(ran.returncode, 61, ran)
        self.assertNotIn("Host acceptance evidence:", ran.stdout)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_complete_retry_replaces_record_and_optional_probes_can_fail(self):
        first = self.run_stage("first")
        self.assertEqual(first.returncode, 0, first)
        self.assert_complete("first")
        retry = self.run_stage("retry")
        self.assertEqual(retry.returncode, 0, retry)
        self.assertIn("Host acceptance evidence:", retry.stdout)
        self.assert_complete("retry")

    def assert_version_unproven(self, result):
        self.assertEqual(result.returncode, 1, result)
        self.assertIn("installed a-nas version is missing or differs", result.stderr)
        self.assertNotIn("Host acceptance evidence:", result.stdout)

    def test_empty_or_different_installed_version_does_not_publish_first_record(self):
        for failure in ("version-empty", "version-different"):
            with self.subTest(failure=failure):
                self.assert_version_unproven(self.run_stage("invalid version", failure))
                self.assertEqual(list(self.directory.iterdir()), [])

    def test_empty_or_different_installed_version_preserves_prior_record(self):
        self.assertEqual(self.run_stage("complete").returncode, 0)
        previous_bytes = self.final.read_bytes()
        for failure in ("version-empty", "version-different"):
            with self.subTest(failure=failure):
                self.assert_version_unproven(self.run_stage("invalid version", failure))
                self.assert_complete("complete")
                self.assertEqual(self.final.read_bytes(), previous_bytes)
