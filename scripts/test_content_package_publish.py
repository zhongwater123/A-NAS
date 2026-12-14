#!/usr/bin/env python3
"""Local, tiny content-package publication tests; no signing or package install."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts/build-content-packages.sh"
REAL_DPKG = shutil.which("dpkg-deb")
DPKG_SHIM = r"""#!/bin/bash
set -euo pipefail
"$REAL_DPKG_DEB" "$@"
touch "$FIXTURE_DEB_BUILT"
case "$FIXTURE_FAILURE" in
  wait|wait-move) timeout 10 bash -c 'until [[ -f "$FIXTURE_RESUME" ]]; do sleep .02; done' ;;
  dpkg) exit 91 ;;
esac
"""
MV_SHIM = r"""#!/bin/bash
set -euo pipefail
if [[ "$*" == "--update=none --version" ]]; then
  case "$FIXTURE_MV_MODE" in
    legacy|gnu92) exit 64 ;;
    gnu94) exit 0 ;;
  esac
  exec "$REAL_MV" "$@"
fi
if [[ "$FIXTURE_FAILURE" == move || "$FIXTURE_FAILURE" == wait-move ]]; then
  echo "fixture: move failed" >&2
  exit 92
fi
if [[ -f "${!#}" ]]; then
  case "$FIXTURE_MV_MODE:$1" in
    legacy:-nT|gnu94:--update=none) exit 0 ;;
    gnu92:-nT) exit 1 ;;
    gnu94:-nT) echo "fixture: not replacing existing file" >&2; exit 1 ;;
  esac
fi
exec "$REAL_MV" "$@"
"""


@unittest.skipUnless(REAL_DPKG, "requires local dpkg-deb")
class ContentPackagePublishTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.bins = self.root / "bin"
        self.bins.mkdir()
        self.out = self.root / "packages"
        self.out.mkdir()
        self.work = self.root / "work"
        self.work.mkdir()
        self.resume = self.root / "resume"
        self.built = self.root / "built"
        for exe, source in (("dpkg-deb", DPKG_SHIM), ("mv", MV_SHIM)):
            path = self.bins / exe
            path.write_text(source)
            path.chmod(0o755)
        manifest = REPO / "deploy/models/qwen35-4b-aesthetic-scorer.json"
        self.model = json.loads(manifest.read_text())
        name = re.sub(r"_", "-", self.model["name"]).lower()
        self.package = f"a-nas-model-{name}-{self.model['sha256'][:12]}"
        self.dest = self.out / f"{self.package}_1_all.deb"

    def env(self, failure, built=None, mv_mode="native"):
        env = {
            **os.environ,
            "PATH": f"{self.bins}{os.pathsep}{os.environ['PATH']}",
            "REAL_DPKG_DEB": REAL_DPKG,
            "REAL_MV": shutil.which("mv"),
            "ANAS_CONTENT_WORK": str(self.work),
            "SOURCE_DATE_EPOCH": "1700000000",
            "FIXTURE_DEB_BUILT": str(self.built if built is None else built),
            "FIXTURE_RESUME": str(self.resume),
            "FIXTURE_FAILURE": failure,
            "FIXTURE_MV_MODE": mv_mode,
        }
        env.pop("ANAS_CONTENT_REPOSITORY", None)
        return env

    def command(self):
        return [
            "bash", str(SCRIPT), "--stand-in", "--aesthetic-scorer-only",
            str(self.out), str(self.root),
        ]

    def build(self, failure="", built=None, mv_mode="native"):
        return subprocess.run(
            self.command(), env=self.env(failure, built, mv_mode),
            capture_output=True, text=True, timeout=14, check=False,
        )

    def assert_deb(self):
        meta = subprocess.check_output(
            [REAL_DPKG, "-f", str(self.dest), "Package"], text=True,
        )
        self.assertEqual(meta.strip(), self.package)
        extracted = self.root / "unpacked"
        subprocess.run([REAL_DPKG, "-x", str(self.dest), str(extracted)], check=True)
        target = extracted / "opt/a-nas/models" / self.model["sha256"]
        self.assertEqual(
            {str(path.relative_to(target)) for path in target.rglob("*") if path.is_file()},
            set(self.model["members"]),
        )
        self.assertTrue(all((target / member).stat().st_size == 4096 for member in self.model["members"]))

    def assert_overlap(self, mv_mode, failure="wait", returncode=0):
        with subprocess.Popen(
            self.command(), env=self.env(failure, mv_mode=mv_mode), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True,
        ) as first:
            try:
                end = time.monotonic() + 10
                while not self.built.exists() and time.monotonic() < end and first.poll() is None:
                    time.sleep(.02)
                self.assertTrue(self.built.exists(), "first package did not reach publication boundary")
                self.assertFalse(self.dest.exists())
                other = self.root / "other-built"
                second = self.build(built=other, mv_mode=mv_mode)
                self.assertEqual(second.returncode, 0, second.stderr)
                self.assertTrue(other.exists())
                self.assertEqual(second.stdout.strip(), self.package)
                self.assert_deb()
                winner = hashlib.sha256(self.dest.read_bytes()).digest()
            finally:
                self.resume.touch()
                stdout, stderr = first.communicate(timeout=14)
            self.assertEqual(first.returncode, returncode, stderr)
            self.assertEqual(stdout.strip(), self.package if returncode == 0 else "")
            if failure == "wait-move":
                self.assertIn("fixture: move failed", stderr)
        self.assertEqual(hashlib.sha256(self.dest.read_bytes()).digest(), winner)
        self.assertEqual(list(self.out.iterdir()), [self.dest])
        self.assertEqual(list(self.work.iterdir()), [])
        self.built.unlink()
        cached = self.build("dpkg")
        self.assertEqual(cached.returncode, 0, cached.stderr)
        self.assertFalse(self.built.exists())
        self.assertEqual(hashlib.sha256(self.dest.read_bytes()).digest(), winner)

    def test_overlap_keeps_first_published_complete_package(self):
        self.assert_overlap("native")

    def test_old_no_clobber_success_keeps_winner(self):
        self.assert_overlap("legacy")

    def test_gnu_94_does_not_treat_skip_as_failed_publication(self):
        self.assert_overlap("gnu94")

    def test_gnu_92_preserves_fallback_status_when_option_unavailable(self):
        # 9.2 changed -n before 9.3 added --update=none, so this fallback
        # keeps its error and the winning archive rather than guessing.
        self.assert_overlap("gnu92", returncode=1)

    def test_genuine_move_failure_remains_error_even_with_winner(self):
        self.assert_overlap("gnu94", failure="wait-move", returncode=92)

    def test_failed_build_or_publish_removes_only_its_stage_and_retries(self):
        for failure in ("dpkg", "move"):
            with self.subTest(failure=failure):
                broken = self.build(failure)
                self.assertNotEqual(broken.returncode, 0)
                self.assertTrue(self.built.exists())
                self.assertEqual(broken.stdout, "")
                self.assertEqual(list(self.out.iterdir()), [])
                self.assertEqual(list(self.work.iterdir()), [])
        self.assertEqual(self.build().returncode, 0)
        self.assert_deb()

    def test_directory_at_package_path_is_not_publication(self):
        self.dest.mkdir()
        original = self.dest / "keep"
        original.write_text("original")
        broken = self.build()
        self.assertNotEqual(broken.returncode, 0)
        self.assertEqual(broken.stdout, "")
        self.assertEqual(list(self.dest.iterdir()), [original])
        self.assertEqual(original.read_text(), "original")
        self.assertEqual(list(self.out.iterdir()), [self.dest])


if __name__ == "__main__":
    unittest.main()
