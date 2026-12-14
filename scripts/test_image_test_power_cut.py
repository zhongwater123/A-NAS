"""Exercise the VM power-cut decision with Bash stand-ins, never QEMU or SSH."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).with_name("image-test-vm.sh")
MOCKS = r"""
set -uo pipefail
export LC_ALL=C
vm=9000
failures=0
seq() { printf '%s\n' {1..360}; }
ask() { [[ "$*" == install ]]; }
g() {
  [[ "$*" == "pgrep -f 'systemd-pull raw .*-[-]offset'" ]] || exit 93
  local count
  count=$(cat "$TRACE")
  ((count+=1))
  printf '%s\n' "$count" >"$TRACE"
  if ((count == HIT)); then
    printf '%s\n' "$WRITER"
    return 0
  fi
  return "$MISS"
}
sleep() { printf 'sleep %s\n' "$1"; }
note() { printf '%s\n' "$*"; }
kill() { printf 'kill %s\n' "$*"; return "$KILL"; }
wait() { printf 'wait %s\n' "$*"; return "$WAIT"; }
boot_until_up() { printf 'boot %s\n' "$*"; return "$BOOT"; }
booted() { printf '1001'; }
"""


def phase(*, fallback=False):
    source = SOURCE.read_text()
    begin = source.index("ask install >/dev/null 2>&1 &\n")
    finish = source.index('if [[ -n "$account" ]]; then', begin)
    functions = [
        re.search(rf"^{name}\(\).*?^\}}\n", source, re.MULTILINE | re.DOTALL).group()
        for name in ("check", "power_cut")
    ]
    if fallback:
        return "\n".join([MOCKS, *functions, "power_cut", 'note "next scenario"'])
    return "\n".join([
        MOCKS, *functions, source[begin:finish], 'note "next scenario"', "((failures == 0))",
    ])


def version_receipt():
    source = SOURCE.read_text()
    boot_check = source.index("if ! boot_until_up 3; then\n")
    after_boot = source.index("\nfi\n", boot_check) + len("\nfi\n")
    end = source.index('if [[ -n "$account" ]]; then', after_boot)
    check = re.search(r"^check\(\).*?^\}\n", source, re.MULTILINE | re.DOTALL).group()
    mocks = """\
failures=0
note() { printf '%s\\n' "$*"; }
booted() { printf '%s\\n' "$VERSION"; return "$READ_STATUS"; }
"""
    return "\n".join([mocks, check, source[after_boot:end], "((failures == 0))"])


class TestImagePowerCutOracle(unittest.TestCase):
    def replay(self, *, hit=0, miss=1, writer="42", kill=0, wait=137, boot=0, fallback=False):
        with tempfile.TemporaryDirectory() as scratch:
            trace = Path(scratch) / "probe-count"
            trace.write_text("0\n")
            env = {
                "PATH": "/usr/bin:/bin", "TRACE": str(trace), "HIT": str(hit),
                "MISS": str(miss), "WRITER": writer, "KILL": str(kill),
                "WAIT": str(wait), "BOOT": str(boot),
            }
            result = subprocess.run(
                ["/bin/bash", "--noprofile", "--norc", "-c", phase(fallback=fallback)],
                env=env, cwd=scratch, timeout=15, capture_output=True, text=True,
                check=False,
            )
            self.assertEqual(result.stderr, "")
            return result.returncode, result.stdout.splitlines(), int(trace.read_text())

    def failed_before_cut(self, result, message, polls):
        status, lines, count = result
        self.assertEqual(status, 1)
        self.assertEqual(count, polls)
        self.assertTrue(any(message in line for line in lines))
        self.assertFalse(any(line.startswith(("kill", "wait", "boot", "PASS")) for line in lines))
        self.assertNotIn("next scenario", lines)

    def test_missing_writer_never_cuts(self):
        self.failed_before_cut(self.replay(), "did not observe", 360)

    def test_probe_failure_is_not_no_match(self):
        for status in (2, 255):
            with self.subTest(status=status):
                self.failed_before_cut(self.replay(miss=status), f"status {status}", 1)

    def test_empty_or_multiple_matches_cannot_credit_a_cut(self):
        for writer in ("", "42\n43"):
            with self.subTest(writer=writer):
                self.failed_before_cut(self.replay(hit=1, writer=writer), "ambiguous", 1)

    def test_positive_writer_at_first_or_last_poll_has_no_blind_wait(self):
        for hit in (1, 360):
            with self.subTest(hit=hit):
                status, lines, count = self.replay(hit=hit)
                self.assertEqual((status, count), (0, hit))
                self.assertEqual(lines[:hit - 1], ["sleep 0.5"] * (hit - 1))
                self.assertEqual(lines[hit - 1:hit + 2], [
                    "kill -9 9000", "wait 9000",
                    "cut after observing base offset writer PID 42; byte progress not measured",
                ])
                self.assertEqual(lines[hit + 2], "boot 3")
                self.assertIn("PASS the device boots the prior base after a cut with the offset writer observed", lines)
                self.assertNotIn("sleep 1", lines)
                self.assertIn("next scenario", lines)

    def test_missing_signal_or_unconfirmed_exit_aborts(self):
        for kill, wait in ((1, 137), (0, 0), (0, 143)):
            with self.subTest(kill=kill, wait=wait):
                status, lines, _ = self.replay(hit=1, kill=kill, wait=wait)
                self.assertEqual(status, 1)
                expected_calls = ["kill -9 9000"] if kill else ["kill -9 9000", "wait 9000"]
                calls = [line for line in lines if line.startswith(("kill", "wait"))]
                self.assertEqual(calls, expected_calls)
                self.assertTrue(any("termination was not confirmed" in line for line in lines))
                self.assertFalse(any(line.startswith(("boot", "PASS")) for line in lines))
                self.assertNotIn("next scenario", lines)

    def test_failed_vm_boot_does_not_credit_prior_base(self):
        status, lines, _ = self.replay(hit=1, boot=1)
        self.assertEqual(status, 1)
        self.assertIn("boot 3", lines)
        self.assertTrue(any("did not boot" in line for line in lines))
        self.assertFalse(any(line.startswith("PASS") for line in lines))
        self.assertNotIn("next scenario", lines)

    def test_prior_base_requires_a_successful_version_read(self):
        for version, read_status, status, message in (
            ("1001", 0, 0, "PASS the device boots the prior base"),
            ("1001", 255, 1, "FAIL power-cut case: could not read the booted base version"),
            ("1003", 0, 1, "FAIL the device boots the prior base"),
            ("", 0, 1, "FAIL the device boots the prior base"),
        ):
            with self.subTest(version=version, read_status=read_status):
                result = subprocess.run(
                    ["/bin/bash", "--noprofile", "--norc", "-c", version_receipt()],
                    env={"VERSION": version, "READ_STATUS": str(read_status)},
                    timeout=5, capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode, status, result.stdout + result.stderr)
                self.assertEqual(len(result.stdout.splitlines()), 1)
                self.assertIn(message, result.stdout)
                self.assertEqual(result.stderr, "")

    def test_best_effort_fallback_retains_its_old_contract(self):
        status, lines, count = self.replay(fallback=True, kill=1, wait=3)
        self.assertEqual((status, count), (0, 0))
        self.assertEqual(lines, ["kill -9 9000", "wait 9000", "next scenario"])
