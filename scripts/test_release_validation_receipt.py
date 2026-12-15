"""Test the ordinary release's version predicate without invoking signing."""

import subprocess
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().with_name("lib") / "release-validation-receipt.sh"
VERSION = "1.0.2~rc.8+dev20261212.1+g0123456789ab"


class ReleaseValidationReceiptTest(unittest.TestCase):
    def setUp(self):
        self.temp = self.enterContext(tempfile.TemporaryDirectory())
        self.receipt = Path(self.temp) / "fixture receipt"

    def verify(self, version=VERSION):
        return subprocess.run(
            ["bash", "-c", 'set -euo pipefail; . "$1"; verify_release_product_version "$2" "$3"',
             "receipt-fixture", HELPER, self.receipt, version],
            text=True, capture_output=True, timeout=5,
        )

    def test_exactly_one_current_version_matches_among_other_fields(self):
        self.receipt.write_text(
            f"commit=0123456789ab\nproduct_version={VERSION}\napi_sha256=fixture\n",
            encoding="utf-8",
        )
        self.assertEqual(self.verify().returncode, 0)

    def test_missing_blank_and_duplicate_version_records_do_not_match(self):
        good = f"product_version={VERSION}\n"
        for versions in (
            "", "product_version=\n", good + good, good + "product_version=\n",
            "product_version=\n" + good, good + "product_version=1.0.2\n",
        ):
            with self.subTest(versions=versions):
                self.receipt.write_text(f"commit=0123456789ab\n{versions}", encoding="utf-8")
                self.assertNotEqual(self.verify().returncode, 0)

    def test_old_tag_blank_expected_and_missing_file_do_not_match(self):
        self.receipt.write_text(f"product_version={VERSION}\n", encoding="utf-8")
        self.assertNotEqual(self.verify("1.0.2~rc.8").returncode, 0)
        self.assertNotEqual(self.verify("").returncode, 0)
        self.receipt.unlink()
        self.assertNotEqual(self.verify().returncode, 0)


if __name__ == "__main__":
    unittest.main()
