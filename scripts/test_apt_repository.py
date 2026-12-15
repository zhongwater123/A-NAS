"""Exercise the apt publish script's inventory reconciliation without Docker."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("apt-repository.sh")
BASH = shutil.which("bash")
AWK = shutil.which("awk")


class AptRepositoryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.index = self.root / "repo/dists/dev/main/binary-amd64/Packages"
        self.index.parent.mkdir(parents=True)
        (self.root / "bin").mkdir()
        self.deb = self.root / "incoming/fixture.deb"
        self.deb.parent.mkdir()
        self.deb.touch()
        self.stub("dpkg-deb", "printf 'amd64\\n'")
        self.stub(
            "docker",
            r'''
while [[ "$1" != test-image ]]; do shift; done
shift
case "$1" in
  gpg)
    printf 'sec:u:256:22:abc:0::::::s:::\n'
    printf 'fpr:::::::::ABCDEF:\n'
    ;;
  env)
    # Keep the exact nested Bash; rebase only its repository mount.
    exec env "$2" "PUBLISHED=$FIXTURE/repo" "${@:4}"
    ;;
  *) exit 97 ;;
esac
''',
        )
        self.stub(
            "aptly",
            r'''
case "$2:$3:$4" in
  repo:show:-with-packages)
    printf 'Name: dev\nPackages:\n'
    cat "$FIXTURE/inventory"
    ;;
  repo:show:dev) printf 'Number of packages: 1\n' ;;
  repo:add:dev)
    shift 4
    { printf 'add\0'; printf '%s\0' "$@"; } >>"$FIXTURE/calls"
    ;;
  publish:show:dev) ;;
  publish:update:-batch) printf 'update\0' >>"$FIXTURE/calls" ;;
  *) exit 98 ;;
esac
''',
        )
        self.stub(
            "awk",
            r'''
if [[ "${INDEX_ERROR:-0}" != 0 && "${!#}" == */Packages ]]; then
  if [[ "$INDEX_ERROR" == 2 ]]; then printf 'sample_2_all pool/sample.deb\n'; fi
  printf 'fixture cannot read published index\n' >&2
  exit 74
fi
exec "$REAL_AWK" "$@"
''',
        )

    def stub(self, name, body):
        dest = self.root / "bin" / name
        dest.write_text(f"#!/usr/bin/env bash\nset -eu\n{body}\n")
        dest.chmod(0o755)

    def fixture(self, tracked, published):
        (self.root / "inventory").write_text("".join(f"  {item}\n" for item in tracked))
        if published is not None:
            self.index.write_text(
                "\n".join(
                    f"Package: {name}\nVersion: {version}\nArchitecture: {arch}\nFilename: {path}\n"
                    for name, version, arch, path in published
                )
            )

    def publish(self, index_error=0):
        env = {
            **os.environ,
            "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "FIXTURE": str(self.root),
            "IMAGE": "test-image",
            "ANAS_TARGET_ARCH": "amd64",
            "ANAS_RELEASE_PASSPHRASE_FILE": "",
            "INDEX_ERROR": str(index_error),
            "REAL_AWK": AWK,
        }
        return subprocess.run(
            [BASH, SCRIPT, "publish", self.root / "repo", "dev", self.root / "key", self.deb],
            capture_output=True,
            text=True,
            timeout=20,
            env=env,
            check=False,
        )

    def calls(self):
        log = self.root / "calls"
        return log.read_bytes().decode().split("\0")[:-1] if log.exists() else []

    def test_copies_only_missing_package_identities_in_index_order(self):
        old = "pool/main/o/one.deb"
        independent = "pool/main/a/all.deb"
        current = "pool/main/a/current.deb"
        self.fixture(
            ["sample_1:2.0~rc1+dev_amd64", "sample_1:2.0~rc1+dev_all.extra", "shared_3_all"],
            [
                ("sample", "1:2.0~rc1+dev", "amd64", current),
                ("sample", "1:2.0~rc1+dev", "all", independent),
                ("shared", "3", "all", "pool/main/s/shared.deb"),
                ("sample", "1:1.9", "amd64", old),
            ],
        )
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("took 2 package versions", result.stdout)
        self.assertEqual(
            self.calls(),
            [
                "add",
                str(self.root / "repo" / independent),
                str(self.root / "repo" / old),
                "add",
                "/debs/0/fixture.deb",
                "update",
            ],
        )

    def test_empty_inventory_can_import_an_index_without_final_blank_line(self):
        self.fixture([], [("sample", "2", "all", "pool/sample.deb")])
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            ["add", str(self.root / "repo/pool/sample.deb"), "add", "/debs/0/fixture.deb", "update"],
        )

    def test_first_publish_skips_inventory(self):
        self.fixture([], None)
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["add", "/debs/0/fixture.deb", "update"])

    def test_matching_inventory_skips_reimport(self):
        self.fixture(["sample_2_all"], [("sample", "2", "all", "pool/sample.deb")])
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["add", "/debs/0/fixture.deb", "update"])

    def test_index_read_failure_does_not_add_or_publish(self):
        self.fixture([], [("sample", "2", "all", "pool/sample.deb")])
        for status in (1, 2):
            with self.subTest(partial_result=status == 2):
                result = self.publish(index_error=status)
                self.assertEqual(result.returncode, 74)
                self.assertIn("cannot read published index", result.stderr)
                self.assertEqual(self.calls(), [])

    def test_empty_published_index_skips_reimport(self):
        self.fixture([], [])
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["add", "/debs/0/fixture.deb", "update"])

    def test_incomplete_published_stanza_does_not_add_or_publish(self):
        self.fixture([], [])
        fields = ["Package: sample", "Version: 2", "Architecture: all", "Filename: pool/sample.deb"]
        preceding = "Package: old\nVersion: 1\nArchitecture: all\nFilename: pool/old.deb\n\n"
        for prior in ("", preceding):
            for omitted in fields:
                with self.subTest(preceding=bool(prior), omitted=omitted):
                    self.index.write_text(prior + "\n".join(field for field in fields if field != omitted) + "\n")
                    result = self.publish()
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("incomplete package stanza", result.stderr)
                    self.assertEqual(self.calls(), [])


    def test_duplicate_published_fields_stop_before_any_add(self):
        conventional = "Package: one\nVersion: 1\nArchitecture: all\nFilename: pool/one.deb\n"
        earlier = conventional.replace("Package: one", "Package: earlier").replace("/one.", "/earlier.")
        later = conventional.replace("Package: one", "Package: later").replace("/one.", "/later.")
        # A valid earlier stanza lets the parser emit a partial result. The
        # next two records lost their blank separator, so do not use it.
        self.fixture([], [])
        self.index.write_text(earlier + "\n" + conventional + later)
        result = self.publish()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("duplicate required package field", result.stderr)
        self.assertEqual(self.calls(), [])


class PublishedIndexParserTest(unittest.TestCase):
    def parse(self, contents, *, inventory=""):
        # Exercise the production AWK program directly: no publish command,
        # container, signing key, or repository state is needed.
        source = SCRIPT.read_text(encoding="utf-8")
        program = source.split(r"files=$(awk '\''" + "\n", 1)[1].split(r"'\'' inventory=1 - inventory=0", 1)[0]
        with tempfile.TemporaryDirectory() as directory:
            index = Path(directory) / "index"
            index.write_text(contents, encoding="utf-8")
            return subprocess.run(
                [AWK, program, "inventory=1", "-", "inventory=0", index],
                input=inventory, capture_output=True, text=True, timeout=10, check=False,
            )

    def test_empty_and_whitespace_only_index_are_allowed(self):
        for contents in ("", "\n\n", " \t\n\t  "):
            with self.subTest(contents=contents):
                result = self.parse(contents)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_recognizes_whitespace_separators_without_splitting_continuation_lines(self):
        def record(version, arch, filename):
            return (
                "Package: sample\nDescription: historical record\n continued description\n .\n"
                f"Version: {version}\nArchitecture: {arch}\nFilename: {filename}\n"
            )

        records = [
            record("1:2.0~rc1", "all", "pool/older-all.deb"),
            record("1:2.0~rc1", "amd64", "pool/tracked-amd64.deb"),
            record("1:3.0", "amd64", "pool/newer-amd64.deb"),
        ]
        for separator in ("\n", " \t \n"):
            with self.subTest(separator=separator):
                result = self.parse(separator.join(records), inventory="  sample_1:2.0~rc1_amd64\n")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, "pool/older-all.deb\npool/newer-amd64.deb\n")

    def test_nonblank_incomplete_stanzas_are_rejected(self):
        complete = "Package: old\nVersion: 1\nArchitecture: all\nFilename: pool/old.deb\n"
        for fragment in ("Description: partially copied metadata\n", "Package: sample\nVersion: 2\nArchitecture: all\n"):
            for contents in (fragment + "\n" + complete, complete + "\n" + fragment):
                with self.subTest(contents=contents):
                    result = self.parse(contents)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("incomplete package stanza", result.stderr)


    def test_missing_separator_is_not_a_single_latest_record(self):
        old = "Package: old\nVersion: 1\nArchitecture: all\nFilename: pool/old.deb\n"
        latest = "Package: latest\nVersion: 2\nArchitecture: all\nFilename: pool/latest.deb\n"
        valid = self.parse(old + "\n" + latest)
        self.assertEqual((valid.returncode, valid.stdout), (0, "pool/old.deb\npool/latest.deb\n"))
        invalid = self.parse(old + latest)
        self.assertEqual((invalid.returncode, invalid.stdout), (2, ""))
        self.assertIn("duplicate required package field", invalid.stderr)

    def test_duplicate_required_field_is_rejected_even_with_the_same_value(self):
        fields = ["Package: sample", "Version: 2", "Architecture: all", "Filename: pool/sample.deb"]
        for repeated in fields:
            with self.subTest(field=repeated):
                result = self.parse("\n".join([*fields, repeated]) + "\n")
                self.assertEqual((result.returncode, result.stdout), (2, ""))
                self.assertIn("duplicate required package field", result.stderr)


class PublishedIndexPreflightTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.dist = self.root / "dists/dev"
        self.index = self.dist / "main/binary-amd64/Packages"

    def preflight(self, arch="amd64"):
        # Run only the pure path classifier from the production script.
        marker = "preflight_published_index() {"
        source = SCRIPT.read_text(encoding="utf-8")
        body = source.split(marker, 1)[1].split("\n}\n", 1)[0]
        program = marker + body + '\n}\npreflight_published_index "$@"'
        return subprocess.run(
            [BASH, "-c", program, "preflight", self.dist, arch],
            capture_output=True,
            text=True,
            timeout=10,
            env={},
            check=False,
        )

    def assert_classification(self, expected, arch="amd64"):
        result = self.preflight(arch)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, expected + "\n", ""))

    def assert_incomplete(self, arch="amd64"):
        result = self.preflight(arch)
        self.assertEqual((result.returncode, result.stdout), (2, ""))
        self.assertIn("cannot read published package index", result.stderr)
        self.assertIn(str(self.dist / f"main/binary-{arch}/Packages"), result.stderr)

    def test_first_publish_ignores_unrelated_distribution_and_empty_target_directory(self):
        self.assert_classification("absent")
        self.assertEqual(list(self.root.iterdir()), [])
        self.dist.mkdir(parents=True)
        other = self.dist.with_name("release")
        other.mkdir()
        (other / "Release").touch()
        self.assert_classification("absent")
        self.assertEqual(list(self.dist.iterdir()), [])

    def test_metadata_requires_expected_readable_index(self):
        self.dist.mkdir(parents=True)
        for name in ("Release", "InRelease"):
            with self.subTest(metadata=name):
                metadata = self.dist / name
                metadata.touch()
                self.assert_incomplete()
                metadata.unlink()

    def test_accepts_readable_empty_or_nonempty_regular_index(self):
        self.index.parent.mkdir(parents=True)
        self.index.touch()
        self.assert_classification("present")
        (self.dist / "InRelease").touch()
        for contents in ("", "Package: sample\n"):
            with self.subTest(empty=not contents):
                self.index.write_text(contents)
                self.assert_classification("present")
        self.assert_incomplete("arm64")

    def test_directory_at_index_path_is_rejected_only_with_target_metadata(self):
        self.index.mkdir(parents=True)
        self.assert_classification("absent")
        (self.dist / "Release").touch()
        self.assert_incomplete()

    def test_missing_symlink_target_is_rejected_only_with_target_metadata(self):
        self.index.parent.mkdir(parents=True)
        self.index.symlink_to("not-copied")
        self.assert_classification("absent")
        (self.dist / "InRelease").touch()
        self.assert_incomplete()
