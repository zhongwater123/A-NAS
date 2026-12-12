"""Exercise upstream package staging with disposable Debian archives and a local fetch stand-in."""

import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("fetch-upstream-packages.sh")
NAME = "anas-upstream-fixture.deb"
STAND_IN = r"""
import os
import sys
import time
from pathlib import Path

output = Path(sys.argv[sys.argv.index("--output") + 1])
Path(os.environ["OBSERVED"]).write_text(str(output), encoding="utf-8")
assert sys.argv[-1] == "https://unused.invalid/pool/anas-upstream-fixture.deb"
mode = os.environ["MODE"]
if mode == "unexpected":
    raise SystemExit("a cache hit downloaded again")
data = Path(os.environ["PAYLOAD"]).read_bytes()
if mode == "mismatched":
    data = b"x" * len(data)
with output.open("wb") as stream:
    if mode == "wait":
        stream.write(data[:len(data) // 2])
        stream.flush()
        Path(os.environ["READY"]).touch()
        for _ in range(1000):
            if Path(os.environ["RESUME"]).exists():
                break
            time.sleep(0.01)
        else:
            raise SystemExit("fixture never resumed")
        stream.write(data[len(data) // 2:])
    elif mode == "incomplete":
        stream.write(data[:len(data) // 2])
        raise SystemExit(18)
    else:
        stream.write(data)
"""


@unittest.skipUnless(
    all(shutil.which(command) for command in ("dpkg-deb", "jq")),
    "requires Debian's dpkg-deb and jq for the Bash fetch entry point",
)
class FetchUpstreamPackagesTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.cache = self.home / "cache"
        self.lock = self.home / "lock.json"
        self.ready = self.home / "ready"
        self.resume = self.home / "resume"
        self.payload = self.home / NAME
        root = self.home / "package"
        (root / "DEBIAN").mkdir(parents=True)
        (root / "DEBIAN" / "control").write_text(
            "Package: anas-upstream-fixture\n"
            "Version: 1\n"
            "Architecture: amd64\n"
            "Maintainer: Fixture <fixture@invalid>\n"
            "Description: synthetic shell test package, never installed\n",
            encoding="utf-8",
        )
        subprocess.run(
            ["dpkg-deb", "--root-owner-group", "--build", root, self.payload],
            check=True, capture_output=True, timeout=10,
        )
        self.original = self.payload.read_bytes()
        self.sha = hashlib.sha256(self.original).hexdigest()
        self.target = self.cache / self.sha / NAME
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        curl = bin_dir / "curl"
        curl.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} - \"$@\" <<'PY'\n{STAND_IN}PY\n", encoding="utf-8")
        curl.chmod(0o755)
        self.env = {
            "PATH": f"{bin_dir}{os.pathsep}{os.defpath}",
            "PAYLOAD": str(self.payload),
            "READY": str(self.ready),
            "RESUME": str(self.resume),
        }
        self.write_lock()

    def write_lock(self, architecture="amd64"):
        lock = {
            "sources": {"synthetic": {"uri": "https://unused.invalid"}},
            "packages": [{
                "source": "synthetic", "file": f"pool/{NAME}", "sizeBytes": len(self.original), "sha256": self.sha,
            }],
        }
        if architecture is not None:
            lock["architecture"] = architecture
        self.lock.write_text(json.dumps(lock), encoding="utf-8")

    def fetch(self, mode, asynchronous=False):
        run = subprocess.Popen(
            ["bash", str(SCRIPT), str(self.cache), str(self.lock)], text=True,
            env={**self.env, "MODE": mode, "OBSERVED": str(self.home / f"{mode}.observed")},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, umask=0o022,
        )
        if asynchronous:
            self.addCleanup(self.clean_process, run)
            return run
        with run:
            stdout, stderr = run.communicate(timeout=12)
            return run.returncode, stdout, stderr

    def clean_process(self, process):
        self.resume.touch()
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()

    def contents(self):
        return set(self.target.parent.iterdir())

    def assert_fetched(self, result):
        status, stdout, stderr = result
        self.assertEqual(status, 0, stderr)
        self.assertEqual(stdout, f"{self.target}\n")
        self.assertEqual(self.target.read_bytes(), self.original)
        self.assertEqual(self.contents(), {self.target})

    def test_both_downloads_of_the_same_package_succeed_on_a_shared_miss(self):
        waiting = self.fetch("wait", asynchronous=True)
        until = time.monotonic() + 5
        while not self.ready.exists() and waiting.poll() is None and time.monotonic() < until:
            time.sleep(0.005)
        self.assertTrue(self.ready.exists(), "the overlapping download did not start")
        other = self.fetch("complete")
        self.resume.touch()
        first_stdout, first_stderr = waiting.communicate(timeout=12)
        self.assert_fetched(other)
        self.assert_fetched((waiting.returncode, first_stdout, first_stderr))
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o644)
        a = (self.home / "wait.observed").read_text(encoding="utf-8")
        b = (self.home / "complete.observed").read_text(encoding="utf-8")
        self.assertNotEqual(a, b)

    def test_transport_failure_leaves_no_partial_or_final_cache_entry(self):
        code, stdout, _ = self.fetch("incomplete")
        self.assertEqual(code, 18)
        self.assertEqual(stdout, "")
        self.assertEqual(self.contents(), set())
        self.assert_fetched(self.fetch("complete"))

    def test_wrong_architecture_keeps_verified_bytes_out_of_the_cache(self):
        self.write_lock("arm64")
        code, stdout, stderr = self.fetch("complete")
        self.assertEqual(code, 4)
        self.assertEqual(stdout, "")
        self.assertIn(f"wrong architecture in {self.lock}: pool/{NAME} (amd64)", stderr)
        self.assertEqual(self.contents(), set())

    def test_cached_package_still_checks_the_requested_architecture_without_downloading(self):
        self.write_lock("arm64")
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(self.original)
        code, stdout, stderr = self.fetch("unexpected")
        self.assertEqual(code, 4)
        self.assertEqual(stdout, "")
        self.assertIn(f"wrong architecture in {self.lock}: pool/{NAME} (amd64)", stderr)
        self.assertEqual(self.target.read_bytes(), self.original)
        self.assertEqual(self.contents(), {self.target})
        self.assertFalse((self.home / "unexpected.observed").exists())

    def test_checksum_failure_keeps_existing_cache_file_until_a_valid_retry(self):
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(b"previous incomplete file")
        code, stdout, stderr = self.fetch("mismatched")
        self.assertEqual(code, 4)
        self.assertEqual(stdout, "")
        self.assertIn("does not match", stderr)
        self.assertEqual(self.target.read_bytes(), b"previous incomplete file")
        self.assertEqual(self.contents(), {self.target})
        self.assert_fetched(self.fetch("complete"))

    def test_directory_at_the_final_path_is_not_reported_as_a_package(self):
        self.write_lock(None)
        self.target.mkdir(parents=True)
        code, stdout, _ = self.fetch("complete")
        self.assertNotEqual(code, 0)
        self.assertEqual(stdout, "")
        self.assertEqual(self.contents(), {self.target})
        self.assertEqual(set(self.target.iterdir()), set())

    def test_valid_cached_file_with_optional_architecture_absent_does_not_download(self):
        self.write_lock(None)
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(self.original)
        self.assert_fetched(self.fetch("unexpected"))
        self.assertFalse((self.home / "unexpected.observed").exists())


if __name__ == "__main__":
    unittest.main()
