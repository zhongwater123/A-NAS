"""Stage tiny fixture files in a disposable HOME; never call a NAS."""

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("remote-stage-media-pool.sh")
BASH = shutil.which("bash")
REPLACE_AFTER_HASH = """\
#!/bin/bash
if (($#)); then exec "$FIXTURE_SHA256SUM" "$@"; fi
value=$("$FIXTURE_SHA256SUM")
if [[ ! -e "$FIXTURE_MARK" ]]; then
  : > "$FIXTURE_MARK"
  if [[ "$FIXTURE_UPDATE" == in-place ]]; then
    "$FIXTURE_CAT" -- "$FIXTURE_REPLACEMENT" > "$FIXTURE_INBOX"
  else
    "$FIXTURE_MV" -T -- "$FIXTURE_REPLACEMENT" "$FIXTURE_INBOX"
  fi
fi
printf '%s\\n' "$value"
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


@unittest.skipUnless(sys.platform == "linux", "the staging script uses GNU tools")
class StageCompanionManifestTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="anas-stage-companion-")
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.staging = self.home / "apps/a-nas/companion"
        self.objects = self.staging / "objects"
        self.pools = self.staging / "pools"
        self.inbox = self.pools / ".incoming.sums"
        self.objects.mkdir(parents=True)
        self.pools.mkdir()
        self.a = f"{digest(b'a')}  a.webm\n".encode()
        self.b = f"{digest(b'b')}  b.mov\n".encode()
        self.inbox.write_bytes(self.a)
        (self.objects / digest(b"a")).write_bytes(b"a")

    def run_stage(self, *args, kind="companion", **fixture):
        return subprocess.run(
            [BASH, str(SCRIPT), kind, *args],
            env={"HOME": str(self.home), "PATH": os.defpath, **fixture},
            capture_output=True, text=True, timeout=5, check=False,
        )

    def assert_no_temporary_snapshot(self):
        self.assertEqual(list(self.pools.glob(".manifest.*")), [])

    def assert_concurrent_upload_preserved(self, update):
        # Refresh the shared inbox right after expected-ID verification read
        # its input, before the outer command can continue to publish.
        replacement = self.home / "next-upload"
        replacement.write_bytes(self.b)
        bindir = self.home / "bin"
        bindir.mkdir()
        sha = bindir / "sha256sum"
        sha.write_text(REPLACE_AFTER_HASH, encoding="utf-8")
        sha.chmod(0o755)
        a_id = digest(self.a)[:16]
        b_id = digest(self.b)[:16]
        result = self.run_stage(
            "commit", a_id, PATH=f"{bindir}{os.pathsep}{os.defpath}",
            FIXTURE_SHA256SUM=shutil.which("sha256sum"),
            FIXTURE_MV=shutil.which("mv"),
            FIXTURE_CAT=shutil.which("cat"),
            FIXTURE_UPDATE=update,
            FIXTURE_MARK=str(self.home / "replacement-done"),
            FIXTURE_REPLACEMENT=str(replacement),
            FIXTURE_INBOX=str(self.inbox),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f"{a_id}\n")
        self.assertEqual((self.pools / f"{a_id}.sums").read_bytes(), self.a)
        self.assertFalse((self.pools / f"{b_id}.sums").exists())
        self.assertEqual(self.inbox.read_bytes(), self.b)
        self.assert_no_temporary_snapshot()

        missing = self.run_stage("missing")
        self.assertEqual(missing.returncode, 0, missing.stderr)
        self.assertEqual(missing.stdout, f"{digest(b'b')}\n")
        (self.objects / digest(b"b")).write_bytes(b"b")
        committed = self.run_stage("commit", b_id)
        self.assertEqual(committed.returncode, 0, committed.stderr)
        self.assertEqual(committed.stdout, f"{b_id}\n")
        self.assertEqual((self.pools / f"{b_id}.sums").read_bytes(), self.b)
        self.assert_no_temporary_snapshot()

    def test_concurrent_atomic_replacement_is_not_used_or_consumed_by_commit(self):
        self.assert_concurrent_upload_preserved("atomic")

    def test_concurrent_in_place_upload_is_not_used_or_consumed_by_commit(self):
        self.assert_concurrent_upload_preserved("in-place")

    def test_existing_inbox_mismatch_is_refused_without_filing(self):
        self.inbox.write_bytes(self.b)
        result = self.run_stage("commit", digest(self.a)[:16])
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("not pool", result.stderr)
        self.assertEqual(self.inbox.read_bytes(), self.b)
        self.assertEqual(sorted(p.name for p in self.pools.iterdir()), [".incoming.sums"])

    def test_missing_object_leaves_the_upload_for_a_retry(self):
        self.inbox.write_bytes(self.b)
        b_id = digest(self.b)[:16]
        result = self.run_stage("commit", b_id)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(self.inbox.read_bytes(), self.b)
        self.assertFalse((self.pools / f"{b_id}.sums").exists())
        self.assert_no_temporary_snapshot()

    def test_manual_commit_can_still_omit_an_expected_identity(self):
        result = self.run_stage("commit")
        a_id = digest(self.a)[:16]
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f"{a_id}\n")
        self.assertEqual((self.pools / f"{a_id}.sums").read_bytes(), self.a)
        self.assert_no_temporary_snapshot()

    def test_incomplete_manifest_is_rejected_without_leaving_a_snapshot(self):
        self.inbox.write_bytes(self.a[:-1])
        result = self.run_stage("commit", digest(self.a[:-1])[:16])
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("does not end with a newline", result.stderr)
        self.assertEqual(sorted(p.name for p in self.pools.iterdir()), [".incoming.sums"])

    def test_screensaver_commit_id_is_still_computed_from_generated_manifest(self):
        screensavers = self.home / "apps/a-nas/screensavers"
        objects = screensavers / "objects"
        objects.mkdir(parents=True)
        movie = digest(b"video")
        (objects / f"{movie}.mp4").write_bytes(b"video")
        manifest = f"{movie}  screensaver-000.mp4\n".encode()
        pool = digest(manifest)[:16]
        result = self.run_stage("commit", movie, kind="screensavers")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f"{pool}\n")
        self.assertEqual((screensavers / f"pools/{pool}.sums").read_bytes(), manifest)


if __name__ == "__main__":
    unittest.main()
