"""What scripts/lib/packages-index.awk reads from a Packages index, with each awk that is here."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

PARSER = Path(__file__).with_name("lib") / "packages-index.awk"
AWKS = [path for path in map(shutil.which, ("mawk", "gawk")) if path] or [shutil.which("awk")]
SHA = "ab" * 32
FIELDS = {
    "Package": "sample",
    "Version": "1:2.0~rc1+dev",
    "Architecture": "all",
    "Filename": "pool/main/s/sample.deb",
    "SHA256": SHA,
}


def record(**changes):
    """A record as aptly writes it; a field set to None is left out."""
    fields = {**FIELDS, **changes}
    lines = [f"{name}: {value}" for name, value in fields.items() if value is not None]
    lines.insert(2, "Description: an example\n Filename: not a field\n .\n more of it")
    return "\n".join(lines) + "\n"


class PackagesIndexTest(unittest.TestCase):
    def read(self, contents):
        """Each awk's (exit status, output, error), which must agree."""
        with tempfile.TemporaryDirectory() as directory:
            index = Path(directory) / "Packages"
            index.write_bytes(contents.encode())
            results = []
            for awk in AWKS:
                ran = subprocess.run(
                    [awk, "-f", PARSER, index], capture_output=True, text=True, timeout=10, check=False
                )
                results.append((ran.returncode, ran.stdout, ran.stderr.replace(str(index), "INDEX")))
        self.assertEqual(len(set(results)), 1, results)
        return results[0]

    def assert_refused(self, contents, why):
        status, _, error = self.read(contents)
        self.assertEqual((status, error), (2, f"{why} in INDEX\n"))

    def test_prints_one_line_for_each_record_in_order(self):
        line = f"sample 1:2.0~rc1+dev all pool/main/s/sample.deb {SHA}\n"
        older = record(Version="1", Architecture="amd64", SHA256=None)
        for separator in ("\n", " \t \n", "\n\n"):
            with self.subTest(separator=separator):
                self.assertEqual(
                    self.read(record() + separator + older),
                    (0, line + "sample 1 amd64 pool/main/s/sample.deb\n", ""),
                )
        self.assertEqual(self.read(record().rstrip("\n")), (0, line, ""))
        self.assertEqual(self.read(record(SHA256=SHA.upper()).replace("\n", "\r\n")), (0, line, ""))

    def test_an_index_may_be_empty(self):
        for contents in ("", "\n\n", " \t\n\t  "):
            with self.subTest(contents=contents):
                self.assertEqual(self.read(contents), (0, "", ""))

    def test_refuses_a_record_without_a_field_it_needs(self):
        for name in ("Package", "Version", "Architecture", "Filename"):
            broken = record(**{name: None})
            for contents in (broken, record() + "\n" + broken, broken + "\n" + record()):
                with self.subTest(missing=name, contents=contents):
                    self.assert_refused(contents, "incomplete package record")
        self.assert_refused("Description: part of a record\n", "incomplete package record")

    def test_refuses_two_records_run_together(self):
        self.assert_refused(record() + record(Package="other"), "repeated package field")

    def test_refuses_a_field_given_twice_empty_folded_or_with_two_values(self):
        for name, value in FIELDS.items():
            key = name.lower()
            with self.subTest(field=name):
                self.assert_refused(record() + f"{name.upper()}: {value}\n", f"repeated {key} field")
                self.assert_refused(record(**{name: ""}), f"no single value in a {key} field")
                self.assert_refused(record(**{name: f"{value} more"}), f"no single value in a {key} field")
                self.assert_refused(record(**{name: f"{value}\n more"}), f"folded {key} field")


if __name__ == "__main__":
    unittest.main()
