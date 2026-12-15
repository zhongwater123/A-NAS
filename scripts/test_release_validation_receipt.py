"""Test the build receipt with two tiny binaries and no publishing tools."""

import hashlib
import subprocess
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().with_name("lib") / "release-validation-receipt.sh"
VERSION = "1.0.2~rc.8+dev20261212.1+g0123456789ab"


class ReleaseValidationReceiptTest(unittest.TestCase):
    def setUp(self):
        self.build = Path(self.enterContext(tempfile.TemporaryDirectory())) / "test build"
        self.build.mkdir()
        self.receipt = self.build / ".validated-build"
        self.lines = ["commit=0123456789ab", f"product_version={VERSION}"]
        for name, field in (("anas-api", "api"), ("anas-host-agent", "host_agent")):
            (self.build / name).write_bytes(name.encode())
            self.lines.append(f"{field}_sha256={hashlib.sha256(name.encode()).hexdigest()}")
        self.write(self.lines)

    def write(self, lines):
        self.receipt.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def matches(self, version=VERSION):
        return subprocess.run(
            ["bash", "-c", 'set -euo pipefail; . "$1"; verify_release_receipt "$2" 0123456789ab "$3"',
             "fixture", HELPER, self.build, version], capture_output=True, timeout=5,
        ).returncode == 0

    def test_both_hashes_and_current_version_are_required(self):
        self.assertTrue(self.matches())
        self.assertFalse(self.matches(""))
        self.assertFalse(self.matches("1.0.2"))
        (self.build / "anas-api").write_bytes(b"changed")
        self.assertFalse(self.matches())
        (self.build / "anas-api").write_bytes(b"anas-api")
        (self.build / "anas-host-agent").unlink()
        self.assertFalse(self.matches())

    def test_missing_or_duplicate_records_never_match(self):
        for index, line in enumerate(self.lines):
            with self.subTest(field=line.split("=")[0]):
                self.write(self.lines[:index] + self.lines[index+1:])
                self.assertFalse(self.matches())
                for value in (line, line.split("=")[0] + "="):
                    self.write([*self.lines, value])
                    self.assertFalse(self.matches())
        self.receipt.unlink()
        self.assertFalse(self.matches())
