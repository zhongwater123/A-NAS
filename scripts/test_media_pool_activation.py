"""Test only the media pool switch, using preinstalled disposable pools."""

import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parent / "install-media-pool.sh"
OLD = "0" * 16
FIRST = "1" * 16
SECOND = "2" * 16
SETUP = r'''
set -euo pipefail
store=$1 temporary=$2 pool=$3 fail_promotion=$4
label='fixture'
ln() {
  command ln "$@"
  printf 'prepared\n'
  IFS= read -r proceed
}
mv() {
  [[ "$fail_promotion" == no ]] || return 52
  command mv "$@"
}
# The real kiosk is never contacted. Record calls after a successful switch.
systemctl() {
  printf 'kiosk: %s\n' "$*"
  return 1
}
'''


@unittest.skipUnless(sys.platform == "linux", "the installer uses Linux filesystem tools")
class MediaPoolActivationTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.store = Path(fixture.name)
        for pool in (OLD, FIRST, SECOND):
            (self.store / "pools" / pool).mkdir(parents=True)
        self.current = self.store / "current"
        self.current.symlink_to(f"pools/{OLD}")
        # Execute the actual switch, not the root-only installer, its pool
        # validation, or its staging operations.
        _, marker, tail = SCRIPT.read_text(encoding="utf-8").partition('previous=$(readlink "$store/current" || true)')
        self.assertTrue(marker)
        self.activation = SETUP + marker + tail

    def prepare(self, pool, fail_promotion="no"):
        scratch = self.store / f".install.{pool}"
        scratch.mkdir()
        child = subprocess.Popen(
            ["bash", "-c", self.activation, "activate", str(self.store), str(scratch), pool, fail_promotion],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(self.stop, child)
        readable, _, _ = select.select([child.stdout], [], [], 5)
        self.assertTrue(readable, "the switch did not prepare a symlink")
        self.assertEqual(child.stdout.readline(), "prepared\n")
        return child

    @staticmethod
    def stop(child):
        if child.poll() is None:
            child.kill()
        child.communicate()

    def test_each_activation_publishes_its_own_pool(self):
        first = self.prepare(FIRST)
        second = self.prepare(SECOND)
        self.assertEqual(os.readlink(self.current), f"pools/{OLD}")
        for child, pool in ((first, FIRST), (second, SECOND)):
            stdout, stderr = child.communicate("go\n", timeout=5)
            self.assertEqual(child.returncode, 0, stderr)
            self.assertEqual(os.readlink(self.current), f"pools/{pool}")
            self.assertIn(f"pool {pool} is current", stdout)
            self.assertIn("kiosk: is-active --quiet anas-kiosk@tty1.service", stdout)

    def test_failed_promotion_keeps_the_current_pool(self):
        child = self.prepare(FIRST, fail_promotion="yes")
        stdout, _ = child.communicate("go\n", timeout=5)
        self.assertEqual(child.returncode, 52)
        self.assertEqual(os.readlink(self.current), f"pools/{OLD}")
        self.assertNotIn("is current", stdout)
        self.assertNotIn("kiosk:", stdout)


if __name__ == "__main__":
    unittest.main()
