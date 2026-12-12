"""The VM update test only requests an update after staging succeeds.

Extract the actual push function and its three call sites from the Bash harness.
Guest commands and file transfer are stand-ins; never start QEMU or use SSH.
"""

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).with_name("image-test-vm.sh").read_text(encoding="utf-8")
PUSH = re.search(r"^push\(\) \{\n.*?^\}", SOURCE, re.MULTILINE | re.DOTALL)[0]
CALLS = {n: re.search(rf"^push {n}[^\n]*$", SOURCE, re.MULTILINE)[0] for n in (1002, 1003, 1004)}
STAND_INS = r"""
set -uo pipefail
T=$FIXTURE U=$FIXTURE/updates STAGING=/stage
note() { printf '%s\n' "$*"; }
g() {
  printf 'guest %s\n' "$1"
  case "$1" in
    'rm -rf /stage && mkdir -p /stage') [[ $FAILURE != init ]];;
    'rm -rf /stage/'*) [[ $FAILURE != mkdir ]];;
    'sync') [[ $FAILURE != sync ]];;
    *) return 99 ;;
  esac
}
cat() {
  if [[ $FAILURE == read && ${!#} == "$T"/stage-*/files ]]; then
    # Produce a valid-looking result but fail the read.
    printf 'os/payload file\nproduct/payload file\n'
    return 5
  fi
  command cat "$@"
}
copies=0
scp() {
  copies=$((copies + 1))
  printf 'copy %s\n' "${!#}"
  for argument in "$@"; do
    if [[ $argument == "$T/"* ]]; then
      [[ -f $argument ]] || return 4
      printf 'input %s\n' "${argument#"$T/"}"
    fi
  done
  [[ $FAILURE != scp || ${!#} != */product/ ]] &&
    [[ $FAILURE != recover || $copies != 1 ]]
}
"""


class ImageStageTest(unittest.TestCase):
    def run_push(self, sequence=1002, failure="", damage=""):
        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory)
            stage = fixture / f"stage-{sequence}"
            (stage / "os").mkdir(parents=True)
            (stage / "product").mkdir()
            for name in ("os", "product"):
                for filename in ("SHA256SUMS", "SHA256SUMS.gpg"):
                    (stage / name / filename).write_text("fixture\n")
                update = fixture / "updates" / name
                update.mkdir(parents=True)
                (update / "payload file").write_bytes(b"synthetic")
            manifest = stage / "files"
            manifest.write_text("os/payload file\nproduct/payload file\n")
            if damage == "manifest missing":
                manifest.unlink()
            elif damage == "directory missing":
                for location in stage.glob("*/*"):
                    location.unlink()
                for location in (stage / "os", stage / "product"):
                    location.rmdir()
            elif damage == "group missing in manifest":
                manifest.write_text("os/payload file\n")
            elif damage == "optional signature only":
                (stage / "content-optional").mkdir()
                for filename in ("SHA256SUMS", "SHA256SUMS.gpg"):
                    (stage / "content-optional" / filename).write_text("fixture\n")
            elif damage == "payload missing":
                (fixture / "updates" / "product" / "payload file").unlink()

            return subprocess.run(
                ["bash", "-c", f"{STAND_INS}\n{PUSH}\n{CALLS[sequence]}\nprintf 'request update\\n'\n"],
                env={**os.environ, "FIXTURE": str(fixture), "FAILURE": failure},
                text=True, capture_output=True, check=False, timeout=5,
            )

    def assert_stop(self, result, reason):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(reason, result.stdout)
        self.assertNotIn("request update", result.stdout)

    def test_transfers_each_group_then_syncs_before_requesting_update(self):
        for sequence in CALLS:
            with self.subTest(sequence=sequence):
                result = self.run_push(sequence)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("input updates/os/payload file", result.stdout)
                self.assertIn("input updates/product/payload file", result.stdout)
                self.assertEqual(result.stdout.splitlines()[-2:], ["guest sync", "request update"])

    def test_keeps_optional_signatures_even_without_matching_payloads(self):
        result = self.run_push(damage="optional signature only")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("input stage-1002/content-optional/SHA256SUMS.gpg", result.stdout)
        self.assertEqual(result.stdout.splitlines()[-2:], ["guest sync", "request update"])

    def test_recovers_from_a_temporary_transfer_failure(self):
        result = self.run_push(failure="recover")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.count("copy root@127.0.0.1:/stage/os/"), 2)
        self.assertIn("push 1002 os: try 1 failed", result.stdout)
        self.assertEqual(result.stdout.splitlines()[-2:], ["guest sync", "request update"])

    def test_does_not_sync_or_request_update_after_three_failed_attempts(self):
        for sequence in CALLS:
            with self.subTest(sequence=sequence):
                result = self.run_push(sequence, failure="scp")
                self.assert_stop(result, f"FAIL push {sequence} product: transfer did not finish")
                self.assertEqual(result.stdout.count("copy root@127.0.0.1:/stage/product/"), 3)
                self.assertNotIn("guest sync", result.stdout)

    def test_missing_stage_inputs_do_not_become_an_update_test(self):
        for damage, reason in (
            ("manifest missing", "cannot read the staged file list"),
            ("directory missing", "missing os or product stage directory"),
            ("group missing in manifest", "os or product files missing from the stage list"),
            ("payload missing", "transfer did not finish"),
        ):
            with self.subTest(damage=damage):
                result = self.run_push(damage=damage)
                self.assert_stop(result, reason)
                self.assertNotIn("guest sync", result.stdout)

    def test_unreliable_manifest_read_stops_before_guest_calls(self):
        result = self.run_push(failure="read")
        self.assert_stop(result, "cannot read the staged file list")
        self.assertNotIn("guest ", result.stdout)

    def test_guest_setup_failure_stops_without_transferring(self):
        for failure, reason in (
            ("init", "cannot prepare the guest staging directory"),
            ("mkdir", "transfer did not finish"),
        ):
            with self.subTest(failure=failure):
                result = self.run_push(failure=failure)
                self.assert_stop(result, reason)
                self.assertNotIn("copy root@", result.stdout)
                self.assertNotIn("guest sync", result.stdout)

    def test_guest_sync_failure_stops_without_requesting_update(self):
        result = self.run_push(failure="sync")
        self.assert_stop(result, "guest sync did not finish")
        self.assertIn("guest sync", result.stdout)


if __name__ == "__main__":
    unittest.main()
