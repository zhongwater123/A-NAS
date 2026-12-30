"""Verify only local receipt evidence using invented names and tiny text files."""

import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().with_name("lib") / "system-test-receipt.sh"
SHA256SUM = shutil.which("sha256sum")
PRODUCTS = ("fixture-alpha_1.0~rc+revision_amd64.deb", "fixture-beta_1.0~rc+revision_all.deb")
OPTIONAL = "fixture add-on.deb"


@unittest.skipUnless(SHA256SUM, "needs GNU sha256sum")
class SystemTestReceiptCoverageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.packages = self.root / "fixture packages"
        self.packages.mkdir()
        self.receipt = self.root / "fixture receipt"
        for name in (*PRODUCTS, OPTIONAL):
            (self.packages / name).write_text(f"invented bytes for {name}\n", encoding="utf-8")

    def record(self, *names, binary=False):
        flags = ["--binary"] if binary else []
        return subprocess.check_output([SHA256SUM, *flags, "--", *names], cwd=self.packages)

    def verify(self, selected=PRODUCTS, path=None):
        search_path = os.environ.get("PATH", os.defpath)
        if path is not None:
            search_path = f"{path}{os.pathsep}{search_path}"
        env = {"HOME": str(self.root), "PATH": search_path}
        return subprocess.run(
            ["bash", "-c", 'set -euo pipefail; . "$1"; shift; verify_system_test_receipt "$@"',
             "receipt-fixture", HELPER, self.packages, self.receipt, *(self.packages / n for n in selected)],
            env=env, text=True, capture_output=True, timeout=5,
        )

    def test_normal_products_get_exactly_one_record_each(self):
        self.receipt.write_bytes(self.record(*PRODUCTS))
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_missing_selected_product_fails_even_with_valid_other_records(self):
        self.receipt.write_bytes(self.record(PRODUCTS[0], OPTIONAL))
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(PRODUCTS[1], result.stderr)

    def test_two_successful_records_for_the_same_product_are_not_one(self):
        self.receipt.write_bytes(self.record(*PRODUCTS) + self.record(PRODUCTS[0], binary=True))
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(PRODUCTS[0], result.stderr)

    def test_order_and_binary_marker_do_not_affect_coverage(self):
        self.receipt.write_bytes(self.record(PRODUCTS[1], OPTIONAL, binary=True) + self.record(PRODUCTS[0]))
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_never_requires_optional_record(self):
        (self.packages / OPTIONAL).unlink()
        self.receipt.write_bytes(self.record(*PRODUCTS))
        self.assertEqual(self.verify().returncode, 0)

    def test_existing_optional_record_rules_allow_verified_extra_rows(self):
        self.receipt.write_bytes(self.record(*PRODUCTS, OPTIONAL) + self.record(OPTIONAL, binary=True))
        result = self.verify()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_record_for_another_version_does_not_cover_the_selected_product(self):
        earlier = "fixture-beta_0.9_all.deb"
        (self.packages / earlier).write_text("earlier product", encoding="utf-8")
        self.receipt.write_bytes(self.record(PRODUCTS[0], earlier))
        result = self.verify()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(PRODUCTS[1], result.stderr)

    def test_optional_record_is_checked_when_present(self):
        self.receipt.write_bytes(self.record(*PRODUCTS, OPTIONAL))
        extra = self.packages / OPTIONAL
        extra.write_text("different bytes", encoding="utf-8")
        self.assertNotEqual(self.verify().returncode, 0)
        extra.unlink()
        self.assertNotEqual(self.verify().returncode, 0)

    def test_old_invalid_digest_and_strict_syntax_checks_still_fail(self):
        digest = self.record(*PRODUCTS)
        self.receipt.write_bytes(digest + b"interrupted record\n")
        self.assertNotEqual(self.verify().returncode, 0)
        self.receipt.write_bytes(digest)
        (self.packages / PRODUCTS[1]).write_text("different bytes", encoding="utf-8")
        self.assertNotEqual(self.verify().returncode, 0)

    def test_empty_or_missing_receipt_does_not_attest_products(self):
        self.assertNotEqual(self.verify().returncode, 0)
        self.receipt.touch()
        self.assertNotEqual(self.verify().returncode, 0)

    def test_one_checksum_pass_reads_products_and_optional_records(self):
        self.receipt.write_bytes(self.record(*PRODUCTS, OPTIONAL))
        log = self.root / "checksum calls"
        bin_path = self.root / "bin"
        bin_path.mkdir()
        wrapper = bin_path / "sha256sum"
        wrapper.write_text(
            f"#!/bin/sh\nprintf '%s\\n' called >> {shlex.quote(str(log))}\n"
            f'exec {shlex.quote(SHA256SUM)} "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        result = self.verify(path=bin_path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(log.read_text(encoding="utf-8").splitlines(), ["called"])
