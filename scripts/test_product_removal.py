"""Removing the product package stops every unit it ships (deploy/debian/a-nas/DEBIAN/prerm)."""

from fnmatch import fnmatchcase
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent
PRERM = ROOT / "deploy/debian/a-nas/DEBIAN/prerm"
UNITS = ROOT / "deploy/systemd/system"
# An update ends by itself; stopping it half way is worse than letting it.
LEFT_RUNNING = {"anas-update.service"}


def stopped(action):
    """The names and patterns prerm gives systemctl stop, in order."""
    body = PRERM.read_text(encoding="utf-8").replace("/run/systemd/system", "$FIXTURE")
    with tempfile.TemporaryDirectory() as tmp:
        log = Path(tmp) / "stopped"
        log.touch()
        subprocess.run(
            ["bash", "-s", "--", action],
            input="""systemctl() {
  case "$1" in
    show) echo loaded ;;
    stop) shift && printf '%s\\n' "$@" >>"$FIXTURE_LOG" ;;
  esac
}
"""
            + body,
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "LC_ALL": "C",
                "FIXTURE": tmp,
                "FIXTURE_LOG": str(log),
            },
            text=True,
            capture_output=True,
            check=True,
            timeout=10,
        )
        return log.read_text(encoding="utf-8").split()


class ProductRemovalTest(unittest.TestCase):
    def test_removal_stops_every_unit_of_the_package(self):
        patterns = stopped("remove")
        missed = []
        for unit in sorted(UNITS.iterdir()):
            name = unit.name.replace("@.", "@member.")
            if unit.is_dir() or unit.suffix == ".slice" or name in LEFT_RUNNING:
                continue
            if not any(fnmatchcase(name, pattern) for pattern in patterns):
                missed.append(unit.name)
        self.assertEqual(missed, [])

    def test_what_starts_other_units_stops_first(self):
        patterns = stopped("remove")
        first = patterns.index("anas-assistant-cron-waker.service")
        self.assertLess(first, patterns.index("anas-host-agent.service"))
        self.assertLess(patterns.index("anas-api.service"), patterns.index("anas-assistant*"))

    def test_an_upgrade_leaves_the_assistant_to_the_next_release(self):
        self.assertFalse([name for name in stopped("upgrade") if name.startswith(("anas-assistant", "anas-update"))])


if __name__ == "__main__":
    unittest.main()
