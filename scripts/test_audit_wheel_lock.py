"""What scripts/audit-wheel-lock.py hands pip-audit for each form of pin."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "audit-wheel-lock.py"
HASH = "    --hash=sha256:" + "0" * 64


def audited(*lines):
    with tempfile.TemporaryDirectory() as folder:
        lock = Path(folder) / "requirements.txt"
        lock.write_text("\n".join(lines) + "\n", encoding="utf-8")
        done = subprocess.run([sys.executable, str(SCRIPT), str(lock)], capture_output=True, text=True, check=True)
        return done.stdout.splitlines()


class AuditWheelLockTest(unittest.TestCase):
    def test_a_local_version_is_audited_as_its_public_one(self):
        self.assertEqual(audited("torch==2.14.1+cpu \\", HASH), ["torch==2.14.1 \\", HASH])

    def test_a_direct_wheel_is_audited_as_its_release(self):
        wheel = "https://download.pytorch.org/whl/cpu/torch-2.14.1%2Bcpu-cp313-cp313-manylinux_2_28_x86_64.whl"
        self.assertEqual(audited(f"torch @ {wheel} \\", HASH), ["torch==2.14.1 \\", HASH])

    def test_every_other_line_stays(self):
        lines = ["# a comment with torch==2.14.1+cpu", "filelock==4.3.3 \\", HASH, "    # via torch", "coverage[toml]==7.9.1 \\", HASH]
        self.assertEqual(audited(*lines), lines)


if __name__ == "__main__":
    unittest.main()
