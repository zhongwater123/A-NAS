"""Exercise only the scoring installer's readiness tail; no installation runs."""

import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path

SCRIPT = Path(__file__).with_name("modules") / "scoring" / "install.sh"
TAIL_MARKER = "systemctl restart anas-module-scoring.service\n"
SOCKET_PATH = "/run/a-nas-modules/scoring.sock"
BASH = shutil.which("bash")

FAKE_COMMANDS = """\
set -euo pipefail
polls=0
waits=0
systemctl() {
  [[ "$*" == "is-active --quiet anas-module-scoring.service" ]] || exit 99
  polls=$((polls+1))
  ((polls >= ACTIVE_FROM))
}
seq() {
  [[ "$*" == "1 30" ]] || exit 99
  local n
  for ((n=1; n<=30; n++)); do printf '%s\\n' "$n"; done
}
sleep() {
  [[ "$*" == 1 ]] || exit 99
  waits=$((waits+1))
}
journalctl() {
  [[ "$*" == "-u anas-module-scoring --no-pager -n 30" ]] || exit 99
  echo "fixture journal"
  return "$JOURNAL_STATUS"
}
trap 'printf "%s %s\\n" "$polls" "$waits" > "$TRACE"' EXIT
"""


class ScoringInstallReadinessTest(unittest.TestCase):
    def run_readiness(self, *, active_from=1, socket_kind="missing", journal_status=0):
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertEqual(source.count(TAIL_MARKER), 1)
        tail = source.split(TAIL_MARKER, 1)[1]
        self.assertEqual(tail.count(SOCKET_PATH), 1)
        tail = tail.replace(SOCKET_PATH, '"$FIXTURE_SOCKET"')
        # The privileged installer is never sourced. Every command in its
        # isolated tail resolves to a fixture function or Bash builtin.
        self.assertNotRegex(tail, r"""(?:^|[\s"'=(])/[A-Za-z]""")
        if socket_kind == "socket" and sys.platform != "linux":
            self.skipTest("the real socket predicate fixture uses Linux /proc/self/fd")
        with tempfile.TemporaryDirectory(prefix="anas-scoring-readiness-") as directory, ExitStack() as sockets:
            root = Path(directory)
            endpoint = root / "scoring.sock"
            pass_fds = ()
            if socket_kind == "socket":
                left, right = socket.socketpair()
                sockets.enter_context(left)
                sockets.enter_context(right)
                # Follow only the test child's own inherited socket
                # descriptor, exercising Bash's real -S without binding.
                pass_fds = (left.fileno(),)
                endpoint.symlink_to(f"/proc/self/fd/{left.fileno()}")
            elif socket_kind == "regular":
                endpoint.write_text("not a socket", encoding="utf-8")
            env = {
                "HOME": directory,
                "PATH": str(root / "no-external-commands"),
                "ACTIVE_FROM": str(active_from),
                "FIXTURE_SOCKET": str(endpoint),
                "JOURNAL_STATUS": str(journal_status),
                "TRACE": str(root / "trace"),
            }
            ran = subprocess.run(
                [BASH, "--noprofile", "--norc", "-c", FAKE_COMMANDS + tail],
                env=env, cwd=root, pass_fds=pass_fds, text=True,
                capture_output=True, timeout=5, check=False,
            )
            counts = (root / "trace").read_text(encoding="utf-8").strip()
        return ran, counts

    def test_active_service_without_a_socket_is_not_ready(self):
        for kind in ("missing", "regular"):
            with self.subTest(socket=kind):
                ran, counts = self.run_readiness(socket_kind=kind)
                self.assertEqual(ran.returncode, 4, ran.stderr)
                self.assertIn("did not become ready", ran.stderr)
                self.assertNotIn("installed and running", ran.stdout)
                self.assertEqual(counts, "31 30")

    def test_socket_without_an_active_service_is_not_ready(self):
        ran, counts = self.run_readiness(active_from=99, socket_kind="socket")
        self.assertEqual(ran.returncode, 4, ran.stderr)
        self.assertNotIn("installed and running", ran.stdout)
        self.assertEqual(counts, "31 30")

    def test_both_signals_are_required_on_the_final_retry(self):
        for active_from, expected_counts in ((1, "2 0"), (31, "31 30")):
            with self.subTest(active_from=active_from):
                ran, counts = self.run_readiness(active_from=active_from, socket_kind="socket")
                self.assertEqual(ran.returncode, 0, ran.stderr)
                self.assertIn("installed and running", ran.stdout)
                self.assertEqual(counts, expected_counts)

    def test_unavailable_journal_does_not_replace_readiness_exit_code(self):
        ran, _ = self.run_readiness(active_from=99, journal_status=1)
        self.assertEqual(ran.returncode, 4, ran.stderr)
        self.assertIn("fixture journal", ran.stderr)


if __name__ == "__main__":
    unittest.main()
