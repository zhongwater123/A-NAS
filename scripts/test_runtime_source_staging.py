"""Concurrent source cache fills through the Search and VideoCut music Bash commands; curl, uv and Docker are stand-ins."""

import io
import json
import stat
import subprocess
import tarfile
import tempfile
import time
import unittest
from contextlib import ExitStack
from pathlib import Path

from test_runtime_manifest import TARGET_PYTHON, CachedRuntime, sha

CURL = r"""
while (($#)); do
  case $1 in --output) output=$2; shift ;; esac
  shift
done
[[ -n "$output" ]] || exit 98
printf '%s\n' "$output" >"$SIGNALS/$RUN.path"
cat -- "$SOURCE_BYTES" >"$output"
: >"$SIGNALS/$RUN.wrote"
for ((i=0; i<500; i++)); do
  if [[ -f "$SIGNALS/$RUN.continue" ]]; then
    exit "${CURL_STATUS:-0}"
  fi
  sleep 0.02
done
exit 98
"""
KINDS = ("search", "videocut-music")


class RuntimeSourceStagingTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)

    def source(self, kind):
        root = Path(tempfile.mkdtemp(prefix=f"{kind} ", dir=self.scratch))
        fixture = CachedRuntime(root, kind)
        if kind == "search":
            pin = root / "deploy/search/searxng.json"
            data = json.loads(pin.read_bytes())
            stream = io.BytesIO()
            with tarfile.open(fileobj=stream, mode="w:gz") as archive:
                for name in ("requirements.txt", "requirements-server.txt"):
                    member = tarfile.TarInfo(f"searxng-{data['commit']}/{name}")
                    contents = b"synthetic==0.0.0\n"
                    member.size = len(contents)
                    archive.addfile(member, io.BytesIO(contents))
            content = stream.getvalue()
            checksum = sha(content)
            pin.write_text(json.dumps({**data, "sha256": checksum, "sizeBytes": len(content)}), encoding="utf-8")
            cached = root / "build/search-source" / checksum / "searxng.tar.gz"
            lock = (root / "deploy/search/requirements.txt").read_bytes()
            id_ = sha(lock + f"python={TARGET_PYTHON}\nsearxng={checksum}\n".encode())[:16]
            fixture.put(f"build/search-runtime/{id_}.tar.gz", b"synthetic runtime")
            fixture.stub(
                "uv",
                'if [[ "$*" == --version ]]; then echo "uv 0.0.0"; exit 0; fi\n[[ "$1 $2" == "pip compile" ]]',
            )
        else:
            cached = root / "build/videocut-music-sources/natten.tar.gz"
            content = cached.read_bytes()
            cached.unlink()
        good = fixture.put("source-bytes", content)
        bad = fixture.put("bad-source-bytes", b"\x00" * len(content))
        signals = root / "signals"
        signals.mkdir()
        fixture.stub("curl", CURL)
        return fixture, signals, cached, good, bad

    def start(self, stack, fixture, signals, source, name, *, lock=False, curl_status=0):
        arguments = ["--lock"] if lock else []
        process = stack.enter_context(
            subprocess.Popen(
                ["bash", "-c", 'umask 027; exec bash "$@"', "runtime-test", str(fixture.script), *arguments],
                cwd=fixture.root,
                env={
                    **fixture.environment,
                    "RUN": name,
                    "SIGNALS": str(signals),
                    "SOURCE_BYTES": str(source),
                    "CURL_STATUS": str(curl_status),
                },
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
        )
        stack.callback((signals / f"{name}.continue").touch)
        reached = signals / f"{name}.wrote"
        deadline = time.monotonic() + 5
        while not reached.exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(reached.exists(), f"curl fixture did not reach {name}")
        return process, Path((signals / f"{name}.path").read_text().strip())

    def finish(self, process, signals, name, returncode):
        (signals / f"{name}.continue").touch()
        stdout, stderr = process.communicate(timeout=8)
        self.assertEqual(process.returncode, returncode, stderr)
        return stdout, stderr

    def test_concurrent_valid_downloads_use_separate_files_and_both_succeed(self):
        for kind in KINDS:
            with self.subTest(kind=kind), ExitStack() as stack:
                fixture, signals, cached, good, _ = self.source(kind)
                first, path_a = self.start(stack, fixture, signals, good, "first")
                second, path_b = self.start(stack, fixture, signals, good, "second", lock=kind == "search")
                self.assertNotEqual(path_a, path_b)
                self.assertEqual(path_a.parent.parent, cached.parent)
                self.assertEqual(path_b.parent.parent, cached.parent)
                self.assertFalse(cached.exists())
                self.finish(first, signals, "first", 0)
                self.finish(second, signals, "second", 0)
                self.assertEqual(cached.read_bytes(), good.read_bytes())
                self.assertEqual(stat.S_IMODE(cached.stat().st_mode), 0o640)
                self.assertFalse(path_a.parent.exists())
                self.assertFalse(path_b.parent.exists())
                if kind == "search":
                    requirements = (fixture.root / "deploy/search/requirements.in").read_bytes()
                    self.assertTrue(requirements.endswith(b"synthetic==0.0.0\n" * 2))

    def test_bad_download_neither_uses_nor_erases_a_neighbors_good_bytes(self):
        for kind in KINDS:
            with self.subTest(kind=kind), ExitStack() as stack:
                fixture, signals, cached, good, bad = self.source(kind)
                first, path_a = self.start(stack, fixture, signals, bad, "first", lock=kind == "search")
                second, path_b = self.start(stack, fixture, signals, good, "second")
                if kind == "search":
                    self.assertFalse((fixture.root / "deploy/search/requirements.in").exists())
                # Finish the bad transfer first, after its neighbor completed its own write.
                stdout, stderr = self.finish(first, signals, "first", 4)
                self.assertEqual(stdout, b"")
                self.assertIn(b"does not match its manifest", stderr)
                self.assertFalse(cached.exists())
                self.finish(second, signals, "second", 0)
                self.assertEqual(cached.read_bytes(), good.read_bytes())
                self.assertFalse(path_a.parent.exists())
                self.assertFalse(path_b.parent.exists())
                if kind == "search":
                    self.assertFalse((fixture.root / "deploy/search/requirements.in").exists())

    def test_transport_failure_preserves_prior_file_and_removes_only_own_stage(self):
        for kind in KINDS:
            with self.subTest(kind=kind), ExitStack() as stack:
                fixture, signals, cached, good, _ = self.source(kind)
                cached.parent.mkdir(parents=True, exist_ok=True)
                cached.write_bytes(b"older unverified cache")
                pending, stage = self.start(stack, fixture, signals, good, "first", curl_status=56)
                self.finish(pending, signals, "first", 56)
                self.assertEqual(cached.read_bytes(), b"older unverified cache")
                self.assertFalse(stage.parent.exists())


if __name__ == "__main__":
    unittest.main()
