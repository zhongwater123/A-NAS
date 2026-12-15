"""Run the boot assessor on disposable health receipts, without booting a device."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


HEALTH = Path(__file__).resolve().parents[1] / "deploy/image/mkosi.extra/usr/lib/a-nas-image/health"
CHECK = Path(__file__).resolve().parents[1] / "deploy/site/a-nas-check.sh"
HEALTHY = "no check fails that passed before"


class ImageBootHealthTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.tmp = self.root / "tmp"
        self.tmp.mkdir()
        self.baseline = self.root / "state/baseline"
        self.check = self.shell("a-nas-check", """
[[ "$1" == --failed && "$#" == 2 ]] || exit 91
printf '%s' "$CHECKS" >"$2" || exit 92
[[ -z "$CHECKS" ]]
""")
        health = HEALTH.read_text()
        health = health.replace("/var/lib/a-nas-health/baseline", str(self.baseline))
        health = health.replace("/usr/sbin/a-nas-check", str(self.check))
        self.health = self.root / "health"
        self.health.write_text(health)

    def shell(self, filename, script):
        path = self.bin / filename
        path.write_text("#!/bin/bash\nset -eu\n" + script)
        path.chmod(0o755)
        return path

    def run_health(self, action="assess", checks="store:anas-workspace\n", fault=""):
        return subprocess.run(
            ["/bin/bash", str(self.health), action],
            env={"PATH": f"{self.bin}:{os.defpath}", "TMPDIR": str(self.tmp), "LC_ALL": "C",
                 "CHECKS": checks, "FAULT": fault, "BASELINE": str(self.baseline)},
            text=True, capture_output=True, timeout=10, check=False,
        )

    def assert_unable(self, result):
        self.assertEqual(result.returncode, 1, result)
        self.assertIn("cannot assess this version", result.stderr)
        self.assertNotIn(HEALTHY, result.stdout)
        self.assertFalse(list(self.tmp.iterdir()))

    def test_missing_baseline_counts_every_current_failure(self):
        healthy = self.run_health(checks="")
        self.assertEqual(healthy.returncode, 0, healthy)
        self.assertIn(HEALTHY, healthy.stdout)
        failure = self.run_health()
        self.assertEqual(failure.returncode, 1, failure)
        self.assertIn("this version fails: store:anas-workspace", failure.stdout)
        self.assertFalse(self.baseline.exists())
        self.assertFalse(list(self.tmp.iterdir()))

    def test_record_and_assess_allow_only_preexisting_failures(self):
        old = "unit:smbd.service\nstore:anas-workspace\nunit:smbd.service\n"
        rec = self.run_health("record", checks=old)
        self.assertEqual(rec.returncode, 0, rec)
        expected = b"store:anas-workspace\nunit:smbd.service\n"
        self.assertEqual(self.baseline.read_bytes(), expected)
        same = self.run_health(checks=old)
        self.assertEqual(same.returncode, 0, same)
        self.assertIn(HEALTHY, same.stdout)
        new = self.run_health(checks=old + "healthz\n")
        self.assertEqual(new.returncode, 1, new)
        self.assertIn("this version fails: healthz", new.stdout)
        self.assertEqual(self.baseline.read_bytes(), expected)
        self.assertFalse(list(self.tmp.iterdir()))

    def test_sort_status_is_required_for_both_inputs(self):
        self.assertEqual(self.run_health("record", checks="unit:smbd.service\n").returncode, 0)
        self.shell("sort", """
last="${!#}"
case "$FAULT" in
  current) [[ "$last" == "$BASELINE" ]] || exit 73 ;;
  baseline) if [[ "$last" == "$BASELINE" ]]; then printf 'store:anas-workspace\\n'; exit 74; fi ;;
  partial) if [[ "$last" != "$BASELINE" ]]; then printf 'unit:smbd.service\\n'; exit 75; fi ;;
esac
exec /usr/bin/sort "$@"
""")
        for fault in ("current", "baseline", "partial"):
            with self.subTest(fault=fault):
                self.assert_unable(self.run_health(fault=fault))
        self.assertEqual(self.baseline.read_text(), "unit:smbd.service\n")

    def test_comparison_failure_never_reports_a_pass(self):
        self.assertEqual(self.run_health("record", checks="unit:smbd.service\n").returncode, 0)
        self.shell("comm", """
if [[ "$FAULT" == partial ]]; then printf 'store:anas-workspace\\n'; fi
exit 76
""")
        for fault in ("empty", "partial"):
            with self.subTest(fault=fault):
                self.assert_unable(self.run_health(fault=fault))

    def test_existing_but_unreadable_baseline_is_not_missing(self):
        self.baseline.parent.mkdir()
        self.baseline.symlink_to("missing")
        self.assert_unable(self.run_health(checks=""))
        self.assertTrue(self.baseline.is_symlink())
        self.baseline.unlink()
        self.baseline.mkdir()
        self.assert_unable(self.run_health(checks=""))
        self.assertTrue(self.baseline.is_dir())
        self.baseline.rmdir()
        self.baseline.parent.rmdir()
        self.baseline.parent.write_text("not a state directory\n")
        self.assert_unable(self.run_health(checks=""))

    def test_record_remains_best_effort_and_keeps_existing_baseline_on_failed_sort(self):
        self.assertEqual(self.run_health("record", checks="unit:smbd.service\n").returncode, 0)
        self.shell("sort", "printf 'partial output\\n'; exit 73\n")
        record = self.run_health("record")
        self.assertEqual(record.returncode, 0, record)
        self.assertIn("could not record the baseline", record.stderr)
        self.assertEqual(self.baseline.read_text(), "unit:smbd.service\n")
        self.assertFalse(list(self.tmp.iterdir()))

    def test_partial_failed_check_list_cannot_assess_or_replace_the_baseline(self):
        old = "unit:smbd.service\nstore:anas-workspace\n"
        self.assertEqual(self.run_health("record", checks=old).returncode, 0)
        expected = b"store:anas-workspace\nunit:smbd.service\n"
        self.assertEqual(self.baseline.read_bytes(), expected)

        # Run the checker's own result writer, with one ordinary write error
        # after it has emitted the first name. No device checks are run.
        source = CHECK.read_text(encoding="utf-8")
        _, anchor, writer = source.rpartition('if [[ -n "$failed_file" ]]; then\n')
        self.assertTrue(anchor)
        self.shell("a-nas-check", r"""
set +e
[[ "$1" == --failed && "$#" == 2 ]] || exit 91
failed_file=$2
failed=(unit:smbd.service healthz)
printf() {
  builtin printf '%s\n' "$2"
  return 73
}
""" + anchor + writer)

        with self.subTest(action="assess"):
            result = self.run_health()
            self.assert_unable(result)
            self.assertIn("could not collect current failures", result.stderr)
        with self.subTest(action="record"):
            record = self.run_health("record")
            self.assertEqual(record.returncode, 0, record)
            self.assertIn("could not record the baseline", record.stderr)
            self.assertEqual(self.baseline.read_bytes(), expected)
            self.assertFalse(list(self.tmp.iterdir()))

    def test_scratch_failure_cannot_certify_a_boot(self):
        self.shell("mktemp", "exit 77\n")
        self.assert_unable(self.run_health(checks=""))
        record = self.run_health("record")
        self.assertEqual(record.returncode, 0, record)
        self.assertIn("could not record the baseline", record.stderr)
        self.assertFalse(self.baseline.exists())


if __name__ == "__main__":
    unittest.main()
