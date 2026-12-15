"""Exercise real media staging with disposable files instead of SCP."""

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("remote-stage-media-pool.sh")


def digest(data):
    return hashlib.sha256(data).hexdigest()


@unittest.skipUnless(sys.platform == "linux", "the staging script uses GNU tools")
class MediaStageResumeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="anas-media-stage-")
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)

    def setup_pool(self, kind, payloads):
        staging = self.home / kind / "apps/a-nas" / kind
        objects = staging / "objects"
        pools = staging / "pools"
        objects.mkdir(parents=True)
        pools.mkdir()
        blobs = [(digest(body), body) for body in payloads]
        suffix = ".mp4" if kind == "screensavers" else ""
        manifest = "".join(
            f"{hash_}  {f'screensaver-{i:03d}.mp4' if suffix else f'animation-{i}.webm'}\n"
            for i, (hash_, _) in enumerate(blobs)
        ).encode()
        return staging, objects, pools, dict(blobs), suffix, manifest

    def stage(self, kind, action, blobs, pool, **env):
        args = list(blobs) if kind == "screensavers" else [pool] if action == "commit" else []
        result = subprocess.run(
            ["bash", str(SCRIPT), kind, action, *args],
            env={"HOME": str(self.home / kind), "PATH": os.defpath, **env},
            capture_output=True, text=True, timeout=10, check=False,
        )
        if action == "missing" and result.returncode == 0:
            self.assertEqual(result.stderr, "")
        return result

    def test_reuses_completed_upload_without_touching_pending_state(self):
        for kind in ("screensavers", "companion"):
            with self.subTest(kind=kind):
                _, objects, pools, blobs, suffix, manifest = self.setup_pool(
                    kind, [b"committed", b"previous full upload" * (1 << 18), b"partial copy", b"not sent"]
                )
                canonical, complete, partial, absent = blobs
                pool = digest(manifest)[:16]
                if kind == "companion":
                    (pools / ".incoming.sums").write_bytes(manifest)
                (objects / f"{canonical}{suffix}").write_bytes(blobs[canonical])
                completed = objects / f"{complete}{suffix}.incoming"
                completed.write_bytes(blobs[complete])
                completed.chmod(0o600)
                original = completed.stat()
                incomplete = objects / f"{partial}{suffix}.incoming"
                incomplete.write_bytes(blobs[partial][:2])

                # The caller uploads exactly the hashes returned by missing.
                check = self.stage(kind, "missing", blobs, pool)
                self.assertEqual(check.returncode, 0, check.stderr)
                hashes = check.stdout.splitlines()
                self.assertCountEqual(hashes, [partial, absent])
                if kind == "screensavers":
                    self.assertEqual(hashes, [partial, absent])
                self.assertEqual(sum(len(blobs[h]) for h in hashes), len(blobs[partial]) + len(blobs[absent]))
                self.assertEqual(completed.stat().st_ino, original.st_ino)
                self.assertEqual(completed.stat().st_mtime_ns, original.st_mtime_ns)
                self.assertEqual(completed.stat().st_mode & 0o777, 0o600)
                self.assertEqual(incomplete.read_bytes(), blobs[partial][:2])
                self.assertFalse((objects / f"{complete}{suffix}").exists())
                self.assertFalse((pools / f"{pool}.sums").exists())
                for hash_ in hashes:
                    (objects / f"{hash_}{suffix}.incoming").write_bytes(blobs[hash_])

                committed = self.stage(kind, "commit", blobs, pool)
                self.assertEqual(committed.returncode, 0, committed.stderr)
                self.assertEqual(committed.stdout, f"{pool}\n")
                self.assertEqual((pools / f"{pool}.sums").read_bytes(), manifest)
                self.assertFalse(completed.exists())
                self.assertEqual((objects / f"{complete}{suffix}").stat().st_mode & 0o777, 0o640)
                for hash_, body in blobs.items():
                    self.assertEqual((objects / f"{hash_}{suffix}").read_bytes(), body)

                after = self.stage(kind, "missing", blobs, pool)
                self.assertEqual(after.returncode, 0, after.stderr)
                self.assertEqual(after.stdout, "")

    def test_missing_clears_what_a_killed_run_left_a_day_ago(self):
        _, objects, pools, blobs, _, manifest = self.setup_pool("companion", [b"wanted"])
        (pools / ".incoming.sums").write_bytes(manifest)
        for age, name in ((2, "old"), (0, "new")):
            seed = objects / f".seed.{name}"
            seed.mkdir()
            (seed / "object").write_bytes(b"video")
            copy = pools / f".manifest.{name}"
            copy.write_bytes(manifest)
            changed = time.time() - age * 86400
            for path in (seed, copy):
                os.utime(path, (changed, changed))
        result = self.stage("companion", "missing", blobs, None)
        self.assertEqual((result.returncode, result.stdout.split()), (0, list(blobs)), result.stderr)
        self.assertEqual([path.name for path in objects.iterdir()], [".seed.new"])
        self.assertEqual({path.name for path in pools.iterdir()}, {".incoming.sums", ".manifest.new"})

    def test_commit_rechecks_a_pending_object_after_the_probe(self):
        kind = "screensavers"
        _, objects, pools, blobs, suffix, manifest = self.setup_pool(kind, [b"before"])
        hash_, = blobs
        pool = digest(manifest)[:16]
        pending = objects / f"{hash_}{suffix}.incoming"
        pending.write_bytes(blobs[hash_])
        checked = self.stage(kind, "missing", blobs, pool)
        self.assertEqual((checked.returncode, checked.stdout), (0, ""), checked.stderr)
        pending.write_bytes(b"modifi")

        rejected = self.stage(kind, "commit", blobs, pool)
        self.assertEqual(rejected.returncode, 2, rejected.stderr)
        self.assertIn("upload does not match its SHA-256", rejected.stderr)
        self.assertFalse((pools / f"{pool}.sums").exists())
        self.assertFalse((objects / f"{hash_}{suffix}").exists())
        self.assertEqual(pending.read_bytes(), b"modifi")
        retry = self.stage(kind, "missing", blobs, pool)
        self.assertEqual((retry.returncode, retry.stdout), (0, f"{hash_}\n"), retry.stderr)

    def test_missing_does_not_use_the_legacy_seed_to_overwrite_an_upload(self):
        kind = "screensavers"
        staging, objects, _, blobs, suffix, manifest = self.setup_pool(kind, [b"pending file", b"legacy only", b"partial"])
        complete, legacy, partial = blobs
        release = staging.parent / "releases/early"
        movies = release / "screensavers"
        movies.mkdir(parents=True)
        (release / "RELEASE").write_text(
            f"screensaver_000_sha256={complete}\nscreensaver_001_sha256={legacy}\nscreensaver_002_sha256={partial}\n",
            encoding="utf-8",
        )
        (movies / "screensaver-000.mp4").write_bytes(b"no longer matches its release hash")
        (movies / "screensaver-001.mp4").write_bytes(blobs[legacy])
        (movies / "screensaver-002.mp4").write_bytes(blobs[partial])
        completed = objects / f"{complete}{suffix}.incoming"
        incomplete = objects / f"{partial}{suffix}.incoming"
        completed.write_bytes(blobs[complete])
        incomplete.write_bytes(b"par")
        check = self.stage(kind, "missing", blobs, digest(manifest)[:16])
        self.assertEqual((check.returncode, check.stdout), (0, f"{partial}\n"), check.stderr)
        self.assertEqual(completed.read_bytes(), blobs[complete])
        self.assertEqual(incomplete.read_bytes(), b"par")
        self.assertEqual((objects / f"{legacy}{suffix}").read_bytes(), blobs[legacy])

    def test_missing_does_not_open_a_non_regular_pending_path(self):
        kind = "screensavers"
        _, objects, _, blobs, suffix, manifest = self.setup_pool(kind, [b"not a pipe"])
        hash_, = blobs
        pending = objects / f"{hash_}{suffix}.incoming"
        os.mkfifo(pending)
        check = self.stage(kind, "missing", blobs, digest(manifest)[:16])
        self.assertEqual((check.returncode, check.stdout), (0, f"{hash_}\n"), check.stderr)
        self.assertTrue(pending.is_fifo())


    def test_missing_does_not_accept_a_link_as_a_complete_pending_file(self):
        kind = "screensavers"
        _staging, objects, _, blobs, suffix, manifest = self.setup_pool(kind, [b"complete fixture"])
        hash_, = blobs
        original = self.home / "ordinary fixture"
        original.write_bytes(blobs[hash_])
        pending = objects / f"{hash_}{suffix}.incoming"
        pending.symlink_to(original)

        check = self.stage(kind, "missing", blobs, digest(manifest)[:16])
        self.assertEqual((check.returncode, check.stdout), (0, f"{hash_}\n"), check.stderr)
        self.assertTrue(pending.is_symlink())
        self.assertEqual(pending.readlink(), original)
        self.assertFalse((objects / f"{hash_}{suffix}").exists())

    def stage_while_file_arrives(self, when, body):
        kind = "screensavers"
        staging, objects, pools, blobs, suffix, manifest = self.setup_pool(kind, [b"correct bytes"])
        hash_, = blobs
        pool = digest(manifest)[:16]
        target = objects / f"{hash_}{suffix}"
        pending = objects / f"{hash_}{suffix}.incoming"
        earlier = staging.parent / "releases/earlier"
        (earlier / "screensavers").mkdir(parents=True)
        (earlier / "RELEASE").write_text(f"screensaver_000_sha256={hash_}\n", encoding="utf-8")
        legacy = earlier / "screensavers" / "screensaver-000.mp4"
        legacy.write_bytes(blobs[hash_])

        bindir = self.home / "bin"
        bindir.mkdir(exist_ok=True)
        command = "sed" if when == "lookup" else "ln"
        shim = bindir / command
        shim.write_text(
            """#!/bin/bash
set -euo pipefail
last=''
for last in "$@"; do :; done
if [[ "$FIXTURE_WHEN" == lookup || "$last" == "$FIXTURE_CANONICAL" ]]; then
  printf %s "$FIXTURE_BODY" >"$FIXTURE_ARRIVING"
  stat -c %i "$FIXTURE_ARRIVING" >"$FIXTURE_INODE"
fi
exec "$FIXTURE_REAL" "$@"
""",
            encoding="utf-8",
        )
        shim.chmod(0o755)
        inode = self.home / "captured_inode"
        arriving = target if when == "publish-canonical" else pending
        result = self.stage(
            kind, "missing", blobs, pool,
            PATH=f"{bindir}{os.pathsep}{os.defpath}", FIXTURE_REAL=shutil.which(command),
            FIXTURE_WHEN=when, FIXTURE_CANONICAL=str(target), FIXTURE_ARRIVING=str(arriving),
            FIXTURE_BODY=body.decode(), FIXTURE_INODE=str(inode),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(inode.exists())
        self.assertEqual(arriving.stat().st_ino, int(inode.read_text()))
        self.assertEqual(arriving.read_bytes(), body)
        self.assertEqual(list(objects.glob(".seed.*")), [])
        self.assertEqual(legacy.read_bytes(), blobs[hash_])
        return result, target, pending, pools, blobs, pool

    def test_a_late_complete_upload_during_seed_lookup_is_reused_without_replacement(self):
        checked, target, pending, _, _, _ = self.stage_while_file_arrives("lookup", b"correct bytes")
        self.assertEqual(checked.stdout, "")
        self.assertFalse(target.exists())
        self.assertTrue(pending.is_file())

    def test_newly_published_legacy_object_does_not_hide_a_partial_pending_file(self):
        checked, target, pending, pools, blobs, pool = self.stage_while_file_arrives("publish-pending", b"partial")
        kind = "screensavers"
        hash_, = blobs
        self.assertEqual(checked.stdout, f"{hash_}\n")
        self.assertEqual(target.read_bytes(), blobs[hash_])
        self.assertEqual(pending.read_bytes(), b"partial")
        inode = target.stat().st_ino
        retry = self.stage(kind, "missing", blobs, pool)
        self.assertEqual((retry.returncode, retry.stdout), (0, f"{hash_}\n"), retry.stderr)
        self.assertEqual(target.stat().st_ino, inode)
        premature = self.stage(kind, "commit", blobs, pool)
        self.assertEqual(premature.returncode, 2, premature.stderr)
        self.assertEqual(target.stat().st_ino, inode)
        self.assertFalse((pools / f"{pool}.sums").exists())

        # An ordinary reupload repairs the pending object; commit remains
        # responsible for its checksum, mode and publication.
        pending.write_bytes(blobs[hash_])
        committed = self.stage(kind, "commit", blobs, pool)
        self.assertEqual((committed.returncode, committed.stdout), (0, f"{pool}\n"), committed.stderr)
        self.assertEqual(target.read_bytes(), blobs[hash_])
        self.assertFalse(pending.exists())

    def test_a_new_canonical_object_created_during_seed_is_never_replaced(self):
        checked, target, pending, _, blobs, _ = self.stage_while_file_arrives("publish-canonical", b"correct bytes")
        hash_, = blobs
        self.assertEqual(checked.stdout, "")
        self.assertEqual(target.read_bytes(), blobs[hash_])
        self.assertFalse(pending.exists())


if __name__ == "__main__":
    unittest.main()
