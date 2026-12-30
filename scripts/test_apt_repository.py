"""Exercise the apt publish script's inventory reconciliation without Docker."""

import hashlib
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
while [[ "$1" != test-image ]]; do
  case "$1" in *:/packages-index.awk:ro) parser=${1%%:*} ;; esac
  shift
done
shift
case "$1" in
  gpg)
    printf 'sec:u:256:22:abc:0::::::s:::\n'
    printf 'fpr:::::::::ABCDEF:\n'
    ;;
  env)
    # Keep the exact nested Bash; rebase only its two mounts.
    [[ "$4" == PACKAGES_INDEX=/packages-index.awk ]]
    exec env "$2" "PUBLISHED=$FIXTURE/repo" "PACKAGES_INDEX=$parser" "${@:5}"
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
                    self.assertIn("incomplete package record", result.stderr)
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
        self.assertIn("repeated package field", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_first_publish_ignores_another_distribution_and_an_empty_directory(self):
        self.index.parent.rmdir()
        other = self.root / "repo/dists/release"
        other.mkdir()
        (other / "Release").write_text("Architectures: amd64\n")
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["add", "/debs/0/fixture.deb", "update"])

    def test_signed_metadata_without_its_index_is_an_incomplete_copy(self):
        dist = self.root / "repo/dists/dev"

        def dangling():
            self.index.symlink_to("not-copied")

        for metadata in ("Release", "InRelease"):
            (dist / metadata).write_text("Architectures: amd64\n")
            for leave in (lambda: None, self.index.mkdir, dangling):
                with self.subTest(metadata=metadata, leave=leave):
                    leave()
                    result = self.publish()
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(f"cannot read published package index {self.index}", result.stderr)
                    self.assertEqual(self.calls(), [])
                    if self.index.is_symlink():
                        self.index.unlink()
                    elif self.index.exists():
                        self.index.rmdir()
            (dist / metadata).unlink()

    def test_complete_record_lost_after_copy_prevents_republication(self):
        self.fixture([], [("sample", "2", "all", "pool/sample.deb")])
        expected = self.index.read_bytes()
        (self.root / "repo/dists/dev/Release").write_text(
            f"Architectures: amd64\nSHA256:\n {hashlib.sha256(expected).hexdigest()} {len(expected)} main/binary-amd64/Packages\n"
        )
        self.index.write_bytes(b"")
        ran = self.publish()
        self.assertNotEqual(ran.returncode, 0)
        self.assertEqual(self.calls(), [])
        self.index.write_bytes(expected)
        ran = self.publish()
        self.assertEqual(ran.returncode, 0, ran.stderr)

    def test_signed_metadata_with_an_empty_index_publishes(self):
        self.fixture([], [])
        (self.root / "repo/dists/dev/Release").write_text(
            f"Architectures: amd64\nSHA256:\n {hashlib.sha256(b'').hexdigest()} 0 main/binary-amd64/Packages\n"
        )
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), ["add", "/debs/0/fixture.deb", "update"])


if __name__ == "__main__":
    unittest.main()
