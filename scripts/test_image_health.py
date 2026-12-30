"""Image health assessment with a fake checker and paths under a temp directory."""

import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
HEALTH = ROOT / "deploy/image/mkosi.extra/usr/lib/a-nas-image/health"
CHECK = ROOT / "deploy/site/a-nas-check.sh"
PASS = "a-nas-health: no check fails that passed before this version"
REFUSED = "a-nas-health: cannot assess:"


class ImageHealthTest(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        self.root = Path(holder.name)
        self.tmp = self.root / "tmp"
        self.tmp.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.baseline = self.root / "baseline"
        self.checker = self.bin / "fake-checker"
        self.fault = self.root / "sort-fault"
        self.script = self.root / "health"
        self.write_script(
            self.checker,
            """
[[ "$#" == 2 && "$1" == --failed ]] || exit 2
printf '%s' "$FAKE_REPORT" >"$2"
exit "$FAKE_STATUS"
""",
        )
        source = HEALTH.read_text(encoding="utf-8")
        self.script.write_text(
            source.replace("/usr/sbin/a-nas-check", shlex.quote(str(self.checker))).replace(
                "/var/lib/a-nas-health/baseline", shlex.quote(str(self.baseline))
            ),
            encoding="utf-8",
        )

    def write_script(self, path, body):
        path.write_text("#!/bin/bash\n" + body.lstrip("\n"), encoding="utf-8")
        path.chmod(0o700)

    def command(self, name):
        executable = shutil.which(name, path=os.defpath)
        self.assertIsNotNone(executable, name)
        return shlex.quote(executable)

    def assess(self, report="", status=0, mode="assess"):
        result = subprocess.run(
            ["/bin/bash", self.script, mode],
            env={
                "PATH": str(self.bin) + os.pathsep + os.defpath,
                "TMPDIR": str(self.tmp),
                "FAKE_REPORT": report,
                "FAKE_STATUS": str(status),
                "FAKE_BASELINE": str(self.baseline),
                "FAKE_SORT_FAULT": str(self.fault),
            },
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )
        self.assertEqual(list(self.tmp.iterdir()), [])
        return result

    def assert_passes(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(PASS, result.stdout)

    def assert_assessment_error(self, result):
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(REFUSED, result.stderr)
        self.assertNotIn(PASS, result.stdout)

    def failing_sort(self, when):
        self.write_script(
            self.bin / "sort",
            f"""
if [[ "${{!#}}" {when} "$FAKE_BASELINE" ]]; then
  printf '%s' "${{!#}}" >"$FAKE_SORT_FAULT"
  exit 1
fi
exec {self.command("sort")} "$@"
""",
        )

    def test_no_baseline_allows_a_clean_report_and_counts_a_new_failure(self):
        self.assert_passes(self.assess())
        failure = self.assess("new-check\n", status=1)
        self.assertEqual(failure.returncode, 1)
        self.assertIn("a-nas-health: this version fails: new-check", failure.stdout)
        self.assertFalse(self.baseline.exists())

    def test_baseline_compares_names_as_a_set_and_is_not_rewritten(self):
        original = "previous-z\nprevious-a\nprevious-z\n"
        self.baseline.write_text(original, encoding="utf-8")
        self.assert_passes(self.assess("previous-z\nprevious-a\n", status=1))
        result = self.assess("previous-a\nnew-z\nnew-a\nnew-z\n", status=1)
        self.assertEqual(result.returncode, 1)
        self.assertIn("a-nas-health: this version fails: new-a new-z", result.stdout)
        self.assertNotIn("previous-a", result.stdout)
        self.assertEqual(self.baseline.read_text(encoding="utf-8"), original)

    def test_interrupted_record_never_reports_old_failures_as_current(self):
        self.baseline.write_text("old-check\n")
        self.failing_sort("!=")
        result = self.assess("new-check\n", status=1, mode="record")
        self.assertEqual(result.returncode, 0)
        self.assertIn("could not record", result.stderr)
        self.assertNotIn("old-check", result.stdout)
        self.assertEqual(self.baseline.read_text(), "old-check\n")

    def test_recorded_failures_become_the_baseline(self):
        result = self.assess("old-z\nold-a\nold-z\n", status=1, mode="record")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("a-nas-health: the baseline fails: old-a old-z", result.stdout)
        self.assertEqual(self.baseline.read_text(encoding="utf-8"), "old-a\nold-z\n")
        self.assert_passes(self.assess("old-a\n", status=1))

    def test_checker_failure_is_still_compared_with_the_baseline(self):
        self.checker.unlink()
        result = self.assess()
        self.assertEqual(result.returncode, 1)
        self.assertIn("a-nas-health: this version fails: a-nas-check", result.stdout)
        self.baseline.write_text("a-nas-check\n", encoding="utf-8")
        self.assert_passes(self.assess())

    def test_checker_status_with_no_names_or_ordinary_error_keeps_existing_marker(self):
        for status, report, names in [(1, "", "a-nas-check"), (2, "other\n", "a-nas-check other")]:
            with self.subTest(status=status):
                result = self.assess(report, status=status)
                self.assertEqual(result.returncode, 1)
                self.assertIn("a-nas-health: this version fails: " + names, result.stdout)

    def test_failed_check_list_cut_short_is_neither_judged_nor_recorded(self):
        # a-nas-check's own writer, with a write error after the first name.
        _, anchor, writer = CHECK.read_text(encoding="utf-8").rpartition('if [[ -n "$failed_file" ]]; then\n')
        self.assertTrue(anchor)
        self.write_script(
            self.checker,
            r"""
failed_file=$2
failed=(old-check new-check)
printf() {
  builtin printf '%s\n' "$2"
  return 1
}
"""
            + anchor
            + writer,
        )
        recorded = "a-nas-check\nold-check\n"
        self.baseline.write_text(recorded, encoding="utf-8")
        self.assert_assessment_error(self.assess())
        result = self.assess(mode="record")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("could not record", result.stderr)
        self.assertEqual(self.baseline.read_text(encoding="utf-8"), recorded)

    def test_unavailable_temporary_location_fails(self):
        self.write_script(self.bin / "mktemp", "exit 1\n")
        self.assert_assessment_error(self.assess())
        result = self.assess(mode="record")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("could not record", result.stderr)
        self.assertFalse(self.baseline.exists())

    def test_current_report_read_error_fails(self):
        self.baseline.write_text("old-check\n", encoding="utf-8")
        self.failing_sort("!=")
        result = self.assess()
        self.assertIn(self.tmp, Path(self.fault.read_text(encoding="utf-8")).parents)
        self.assert_assessment_error(result)

    def test_existing_baseline_read_error_is_not_an_absent_baseline(self):
        self.baseline.write_text("old-check\n", encoding="utf-8")
        self.failing_sort("==")
        result = self.assess()
        self.assertEqual(self.fault.read_text(encoding="utf-8"), str(self.baseline))
        self.assert_assessment_error(result)

    def test_baseline_that_is_no_file_is_not_an_absent_baseline(self):
        self.baseline.symlink_to("missing")
        self.assert_assessment_error(self.assess())
        self.baseline.unlink()
        self.baseline.mkdir()
        self.assert_assessment_error(self.assess())

    def test_comparison_error_fails(self):
        self.write_script(self.bin / "comm", "exit 1\n")
        self.assert_assessment_error(self.assess())


if __name__ == "__main__":
    unittest.main()
