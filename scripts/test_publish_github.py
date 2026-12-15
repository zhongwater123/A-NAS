"""Build a disposable flat package set, stopping at a stand-in for the signing container."""

import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("publish-github.sh").resolve()


class FlatPackageTest(unittest.TestCase):
    def setUp(self):
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.repo = scratch / "repository"
        self.index = self.repo / "dists/dev/main/binary-amd64/Packages"
        self.index.parent.mkdir(parents=True)
        self.pool = self.repo / "pool"
        self.pool.mkdir()
        self.scratch = scratch
        self.home = scratch / "empty"
        self.home.mkdir()
        self.bin = scratch / "bin"
        self.bin.mkdir()
        docker = self.bin / "docker"
        docker.write_text(
            """#!/bin/sh
echo call >> "$CALLS"
case " $* " in
    *" --list-secret-keys "*) printf 'sec:::::::::::s:::+:\\nfpr:::::::::FIXTURE:\\n' ;;
    *) printf 'Package: fixture\\n' > "$OUT/Packages" ;;
esac
""",
            encoding="utf-8",
        )
        docker.chmod(0o755)

    def entry(self, name, version, *, digest=True):
        file = f"pool/{name}_{version}_all.deb"
        data = f"{name} {version}".encode()
        (self.repo / file).write_bytes(data)
        sha = hashlib.sha256(data).hexdigest()
        fields = f"Package: {name}\nVersion: {version}\nArchitecture: all\nFilename: {file}\n"
        if digest:
            fields += f"SHA256: {sha}\n"
        return fields

    def flat(self, index, *args):
        run = Path(tempfile.mkdtemp(dir=self.scratch))
        self.out = run / "flat"
        self.log = run / "container-calls"
        self.index.write_text(index, encoding="utf-8")
        return subprocess.run(
            ["/bin/bash", SCRIPT, "flat", self.out, self.repo, "dev", self.home, *args],
            env={
                "PATH": f"{self.bin}:{os.defpath}",
                "ANAS_TARGET_ARCH": "amd64",
                "CALLS": str(self.log),
                "OUT": str(self.out),
                "POOL": str(self.pool),
            },
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )

    def test_inrelease_detects_a_lost_complete_record_before_signing(self):
        first = self.entry("one", "1")
        complete = first + "\n" + self.entry("two", "2")
        digest = hashlib.sha256(complete.encode()).hexdigest()
        (self.repo / "dists/dev/InRelease").write_text(
            f"SHA256:\n {digest} {len(complete)} main/binary-amd64/Packages\n"
        )
        for changed in (first, complete.replace("Package: two", "Package: ten")):
            with self.subTest(index=changed):
                result = self.flat(changed)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.log.exists())
        result = self.flat(complete)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_missing_fields_never_carry_over_from_the_previous_package(self):
        complete = self.entry("a-nas", "1")
        last = self.entry("a-nas-host", "2")
        for field in ("Package:", "Version:", "Architecture:", "Filename:"):
            with self.subTest(field=field):
                truncated = "\n".join(line for line in last.splitlines() if not line.startswith(field))
                result = self.flat(complete + "\n" + truncated)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Packages", result.stderr)
                self.assertFalse(self.log.exists())
                self.assertFalse(self.out.exists())

    def test_missing_record_separator_is_not_a_single_package(self):
        result = self.flat(self.entry("a-nas", "1") + self.entry("a-nas", "2"))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.log.exists())

    def test_different_bytes_at_the_indexed_name_never_reach_the_signer(self):
        entry = self.entry("a-nas", "1")
        (self.pool / "a-nas_1_all.deb").write_bytes(b"a-nas 2")
        result = self.flat(entry)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("a-nas_1_all.deb", result.stderr)
        self.assertFalse(self.log.exists())
        self.assertFalse(list(self.out.glob("*.deb")))

    def test_a_file_missing_from_the_pool_leaves_nothing_half_staged(self):
        entry = self.entry("a-nas", "1")
        (self.pool / "a-nas_1_all.deb").unlink()
        result = self.flat(entry)
        self.assertEqual(result.returncode, 2)
        self.assertIn("cannot take pool/a-nas_1_all.deb", result.stderr)
        self.assertFalse(self.log.exists())
        self.assertEqual(list(self.out.iterdir()), [])

    def test_an_index_without_packages_is_not_published(self):
        for index in ("", "\n"):
            with self.subTest(index=index):
                result = self.flat(index)
                self.assertEqual(result.returncode, 2)
                self.assertIn("no packages in", result.stderr)
                self.assertFalse(self.out.exists())

    def test_copy_fallback_checks_the_staged_bytes(self):
        entry = self.entry("a-nas", "1")
        # A refreshed pool file becomes visible just as the hard link fails.
        (self.pool / "replacement").write_bytes(b"different")
        link = self.bin / "ln"
        link.write_text(
            '#!/bin/sh\nmv "$POOL/replacement" "$POOL/a-nas_1_all.deb"\nexit 1\n',
            encoding="utf-8",
        )
        link.chmod(0o755)
        result = self.flat(entry)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("a-nas_1_all.deb", result.stderr)
        self.assertFalse(self.log.exists())

    def test_invalid_or_repeated_digest_is_not_an_absent_digest(self):
        entry = self.entry("a-nas", "1")
        fields, digest = entry.rsplit("SHA256:", 1)
        for invalid in ("", "abc", digest + "SHA256:" + digest, digest + " continuation"):
            with self.subTest(invalid=invalid):
                result = self.flat(fields + "SHA256:" + invalid + "\n")
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.log.exists())

    def test_valid_stanzas_keep_debian_order_and_skip_pruned_files(self):
        stale = self.entry("a-nas", "1~rc.1")
        chosen = self.entry("a-nas", "1") + "Description: test\n Filename: not a field\n"
        other = self.entry("a-nas-content", "1", digest=False)
        (self.pool / "a-nas_1~rc.1_all.deb").unlink()
        result = self.flat(stale + "\n" + chosen + "\n" + other.rstrip(), "1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.log.read_text().splitlines(), ["call", "call"])
        self.assertEqual(
            {path.name: path.read_bytes() for path in self.out.glob("*.deb")},
            {hashlib.sha256(data).hexdigest() + ".deb": data for data in (b"a-nas 1", b"a-nas-content 1")},
        )


if __name__ == "__main__":
    unittest.main()
