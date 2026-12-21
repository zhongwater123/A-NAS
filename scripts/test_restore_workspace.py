"""What scripts/restore-workspace.sh does with a backup, and that the live database survives every failure.

systemctl and df are stand-ins on PATH: the service's state comes from SERVICE_STATE, the volume's size and free
space from VOLUME (in bytes), so the switch and the reserve run without root or a nearly full disk.
"""

import gzip
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("restore-workspace.sh").resolve()
DAY = "2026-12-02"
TIB = 1 << 40
# The schema steps the script takes for this build's (Go's tests hold it to databaseSchema).
STEPS = int(re.search(r"^schema_steps=(\d+)$", SCRIPT.read_text(encoding="utf-8"), re.MULTILINE)[1])

STAND_INS = {
    "systemctl": '#!/bin/sh\necho "$SERVICE_STATE"\n[ "$SERVICE_STATE" = active ]\n',
    "df": '#!/bin/sh\necho "1B-blocks Avail"\necho "$VOLUME"\n',
}


def database(path, version, downgrades=(), pages="pages"):
    """A workspace database at schema version, with the reverse steps of the versions in downgrades; its bytes."""
    with sqlite3.connect(path) as db:
        db.execute(f"CREATE TABLE {pages}(id, latest_version)")
        db.execute("CREATE TABLE versions(page_id, version)")
        if downgrades:
            db.execute("CREATE TABLE schema_downgrades(version INTEGER PRIMARY KEY, statements TEXT NOT NULL)")
            db.executemany("INSERT INTO schema_downgrades VALUES (?, '')", [(step,) for step in downgrades])
        db.execute(f"PRAGMA user_version = {version}")
    db.close()
    return Path(path).read_bytes()


class RestoreWorkspaceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.scratch = Path(directory.name)
        self.root = self.scratch / "workspace"
        (self.root / "backups").mkdir(parents=True)
        self.live = self.root / "workspace.db"
        self.live.write_bytes(b"running database")
        self.backup = database(self.scratch / "backup.db", 1)
        self.archive = self.root / "backups" / f"workspace-{DAY}.db.gz"
        self.archive.write_bytes(gzip.compress(self.backup))
        self.bin = self.scratch / "bin"
        self.bin.mkdir()
        for name, body in STAND_INS.items():
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        self.environment = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "ANAS_WORKSPACE_ROOT": str(self.root),
            "SERVICE_STATE": "inactive",
            "VOLUME": f"{4 * TIB} {2 * TIB}",
        }

    def run_script(self, *arguments, **environment):
        return subprocess.run(
            ["bash", str(SCRIPT), *arguments],
            env={**self.environment, **environment},
            capture_output=True,
            text=True,
            check=False,
        )

    def prepare(self):
        ran = self.run_script("prepare", DAY, SERVICE_STATE="active")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        return Path(ran.stdout.strip())

    def assert_untouched(self):
        self.assertEqual(self.live.read_bytes(), b"running database")
        self.assertEqual(list(self.root.glob("restore-*")), [])

    def test_prepare_checks_a_copy_while_the_service_runs(self):
        stage = self.prepare()
        self.assertEqual(stage.parent, self.root)
        self.assertEqual((stage / "workspace.db").read_bytes(), self.backup)
        self.assertEqual((stage / "workspace.db").stat().st_mode & 0o777, 0o600)
        self.assertEqual(stage.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.live.read_bytes(), b"running database")

    def test_prepare_leaves_nothing_of_a_backup_that_fails(self):
        archives = {
            "a cut gzip": gzip.compress(self.backup)[:-2],
            "not SQLite": gzip.compress(b"not SQLite"),
            "SQLite without the workspace's tables": gzip.compress(b""),
        }
        for case, archive in archives.items():
            with self.subTest(case):
                self.archive.write_bytes(archive)
                self.assertEqual(self.run_script("prepare", DAY).returncode, 1)
                self.assert_untouched()
        with self.subTest("a day without a backup"):
            ran = self.run_script("prepare", "2026-11-30")
            self.assertEqual(ran.returncode, 1)
            self.assertIn(f"workspace-{DAY}.db.gz", ran.stderr)
            self.assert_untouched()

    def test_prepare_takes_a_schema_version_the_service_opens(self):
        cases = {
            "0, which the workspace never writes": (0, (), "pages", False),
            "this build's": (STEPS, (), "pages", True),
            "this build's without its pages": (STEPS, (), "documents", False),
            "a newer one with the steps back": (STEPS + 1, (STEPS + 1,), "pages", True),
            # Its tables are its own until the service runs the steps back.
            "a newer one that renamed pages, with the steps back": (STEPS + 1, (STEPS + 1,), "documents", True),
            "a newer one without them": (STEPS + 1, (), "pages", False),
        }
        for number, (case, (version, downgrades, pages, admitted)) in enumerate(cases.items()):
            with self.subTest(case):
                backup = database(self.scratch / f"{number}.db", version, downgrades, pages)
                self.archive.write_bytes(gzip.compress(backup))
                ran = self.run_script("prepare", DAY)
                self.assertEqual(ran.returncode, 0 if admitted else 1, ran.stderr)
                for stage in self.root.glob("restore-*"):
                    (stage / "workspace.db").unlink()
                    stage.rmdir()
        self.assert_untouched()

    def test_prepare_keeps_the_volume_reserve(self):
        # 10 GiB stays free on a volume of 100 GiB, where 5% is less.
        size = len(self.backup)
        for free, admitted in ((10 << 30, False), ((10 << 30) + size, True)):
            with self.subTest(free=free):
                ran = self.run_script("prepare", DAY, VOLUME=f"{100 << 30} {free}")
                self.assertEqual(ran.returncode, 0 if admitted else 1, ran.stderr)
                for stage in self.root.glob("restore-*"):
                    (stage / "workspace.db").unlink()
                    stage.rmdir()
        self.assert_untouched()

    def test_prepare_stages_the_same_archive_it_checked_for_space(self):
        # A second valid backup is moved into the date's pathname between the
        # size check and staging. Only the originally opened backup fits.
        replacement_db = self.scratch / "replacement.db"
        database(replacement_db, 1)
        with sqlite3.connect(replacement_db) as db:
            db.execute("CREATE TABLE extra(contents BLOB)")
            db.execute("INSERT INTO extra VALUES (zeroblob(65536))")
        db.close()
        replacement = self.scratch / "replacement.db.gz"
        replacement_bytes = replacement_db.read_bytes()
        self.assertGreater(len(replacement_bytes), len(self.backup))
        replacement.write_bytes(gzip.compress(replacement_bytes))
        df = self.bin / "df"
        df.write_text('#!/bin/sh\nmv -- "$REPLACEMENT" "$ARCHIVE" || exit\necho "1B-blocks Avail"\necho "$VOLUME"\n')

        with SCRIPT.open(encoding="utf-8") as script:
            ran = subprocess.run(
                ["/bin/bash", "--noprofile", "--norc", "-s", "--", "prepare", DAY],
                stdin=script, text=True, capture_output=True, check=False, timeout=10,
                env={
                    "PATH": f"{self.bin}:/usr/bin:/bin",
                    "LC_ALL": "C",
                    "ANAS_WORKSPACE_ROOT": str(self.root),
                    "SERVICE_STATE": "active",
                    "REPLACEMENT": str(replacement),
                    "ARCHIVE": str(self.archive),
                    "VOLUME": f"{100 << 30} {(10 << 30) + len(self.backup)}",
                },
            )
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(gzip.decompress(self.archive.read_bytes()), replacement_bytes)
        self.assertEqual((Path(ran.stdout.strip()) / "workspace.db").read_bytes(), self.backup)
        self.assertEqual(self.live.read_bytes(), b"running database")

    def test_switch_and_rollback_need_the_service_stopped(self):
        stage = self.prepare()
        for command in ("switch", "rollback"):
            for state in ("active", "deactivating", "activating"):
                with self.subTest(command=command, state=state):
                    ran = self.run_script(command, str(stage), SERVICE_STATE=state)
                    self.assertEqual(ran.returncode, 1)
                    self.assertIn(f"is {state}: stop it first", ran.stderr)
        self.assertEqual(self.live.read_bytes(), b"running database")
        self.assertEqual(sorted(path.name for path in stage.iterdir()), ["workspace.db"])

    def test_switch_puts_the_copy_in_place_and_rollback_puts_it_back(self):
        (self.root / "workspace.db-wal").write_bytes(b"running wal")
        stage = self.prepare()
        switched = self.run_script("switch", str(stage), SERVICE_STATE="failed")
        self.assertEqual(switched.returncode, 0, switched.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertFalse((self.root / "workspace.db-wal").exists())
        self.assertEqual((stage / "original" / "workspace.db").read_bytes(), b"running database")
        self.assertEqual((stage / "original" / "workspace.db-wal").read_bytes(), b"running wal")
        self.assertEqual(self.run_script("switch", str(stage)).returncode, 1)

        (self.root / "workspace.db-shm").write_bytes(b"restored shm")
        rolled = self.run_script("rollback", str(stage))
        self.assertEqual(rolled.returncode, 0, rolled.stderr)
        self.assertEqual(self.live.read_bytes(), b"running database")
        self.assertEqual((self.root / "workspace.db-wal").read_bytes(), b"running wal")
        self.assertFalse((self.root / "workspace.db-shm").exists())
        self.assertEqual((stage / "restored" / "workspace.db").read_bytes(), self.backup)
        self.assertEqual((stage / "restored" / "workspace.db-shm").read_bytes(), b"restored shm")
        again = self.run_script("rollback", str(stage))
        self.assertEqual(again.returncode, 1)
        self.assertIn("a rollback already ran here", again.stderr)
        self.assertEqual(self.live.read_bytes(), b"running database")

    def test_rollback_refuses_when_a_switch_stopped_before_publishing(self):
        source = self.scratch / "wal-source.db"
        database(source, 1)
        with sqlite3.connect(source) as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("PRAGMA wal_autocheckpoint = 0")
            db.execute("INSERT INTO pages VALUES ('committed-in-wal', 1)")
            db.commit()
            original_files = {
                f"workspace.db{suffix}": Path(f"{source}{suffix}").read_bytes()
                for suffix in ("", "-wal", "-shm")
            }
        db.close()
        names = list(original_files)
        # Recreate the on-disk boundaries of swap without killing a process.
        for moved in range(len(names) + 1):
            with self.subTest(moved=moved):
                for name, body in original_files.items():
                    (self.root / name).write_bytes(body)
                stage = self.prepare()
                original = stage / "original"
                original.mkdir()
                for name in names[:moved]:
                    (self.root / name).rename(original / name)
                files = [self.root / name for name in names] + [original / name for name in names]
                files.append(stage / "workspace.db")
                before = {path: path.read_bytes() for path in files if path.exists()}
                ran = self.run_script("rollback", str(stage))
                self.assertEqual(ran.returncode, 1, (ran.stdout, ran.stderr))
                self.assertIn("switch did not finish", ran.stderr)
                self.assertIn("keep the service stopped", ran.stderr)
                self.assertNotIn("rolled back", ran.stdout)
                self.assertFalse((stage / "restored").exists())
                self.assertEqual({path: path.read_bytes() for path in files if path.exists()}, before)

    def test_rollback_refuses_when_the_restore_replaced_no_primary_database(self):
        self.live.unlink()
        wal = self.root / "workspace.db-wal"
        wal.write_bytes(b"old wal without a primary database")
        stage = self.prepare()

        switched = self.run_script("switch", str(stage))
        self.assertEqual(switched.returncode, 0, switched.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertFalse(wal.exists())
        original = stage / "original"
        self.assertFalse((original / "workspace.db").exists())
        self.assertEqual((original / "workspace.db-wal").read_bytes(), b"old wal without a primary database")

        wal.write_bytes(b"wal of the restored database")
        rolled = self.run_script("rollback", str(stage))
        self.assertEqual(rolled.returncode, 1, rolled.stderr)
        self.assertIn("holds no original workspace.db to roll back to", rolled.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertEqual(wal.read_bytes(), b"wal of the restored database")
        self.assertEqual((original / "workspace.db-wal").read_bytes(), b"old wal without a primary database")
        self.assertFalse((stage / "restored").exists())

    def rollback_fixture(self):
        stage = Path(tempfile.mkdtemp(prefix="restore-test-", dir=self.root))
        original = stage / "original"
        original.mkdir()
        names = ("workspace.db", "workspace.db-wal", "workspace.db-shm")
        old = {name: f"original {name}".encode() for name in names}
        current = {name: f"restored {name}".encode() for name in names}
        for name in names:
            (original / name).write_bytes(old[name])
            (self.root / name).write_bytes(current[name])
        return stage, old, current

    def rollback_with_move_failure(self, stage, mode):
        wrapper = self.bin / "mv"
        real_mv = shutil.which("mv", path=os.defpath)
        wrapper.write_text(
            r'''#!/bin/bash
set -eu
if [[ "$3" == "$SWAP_STAGE/original/workspace.db-wal" && "$4" == workspace.db-wal ]]; then
  case "$SWAP_FAILURE" in
    collision) ln -s -- missing-original "$SWAP_STAGE/original/workspace.db" ;;
    cleanup) touch "$SWAP_STAGE/restored/failure-marker" ;;
  esac
  exit 73
fi
if [[ "$SWAP_FAILURE" == placed && "$3" == workspace.db && "$4" == "$SWAP_STAGE/original/workspace.db" ]]; then
  exit 74
fi
if [[ "$SWAP_FAILURE" == aside && "$3" == "$SWAP_STAGE/restored/workspace.db" && "$4" == workspace.db ]]; then
  exit 75
fi
''' + f'exec "{real_mv}" "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o755)
        return self.run_script("rollback", str(stage), SWAP_STAGE=str(stage), SWAP_FAILURE=mode)

    def assert_file_set(self, directory, expected):
        self.assertEqual({name: (directory / name).read_bytes() for name in expected}, expected)

    def assert_unfinished_rollback(self, result):
        self.assertEqual(result.returncode, 1, (result.stdout, result.stderr))
        self.assertNotIn("rolled back", result.stdout)
        self.assertNotIn("the files are back where they were", result.stderr)
        self.assertIn("keep the service stopped", result.stderr)
        self.assertIn("do not retry", result.stderr)

    def test_rollback_move_failure_can_isolate_both_sets_and_undo_cleanly(self):
        stage, old, current = self.rollback_fixture()
        ran = self.rollback_with_move_failure(stage, "ordinary")
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertIn("the files are back where they were", ran.stderr)
        self.assert_file_set(self.root, current)
        self.assert_file_set(stage / "original", old)
        self.assertFalse((stage / "restored").exists())
        (self.bin / "mv").unlink()
        retry = self.run_script("rollback", str(stage))
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assert_file_set(self.root, old)
        self.assert_file_set(stage / "restored", current)

    def test_failed_undo_cannot_overwrite_the_only_original_primary(self):
        for mode in ("placed", "collision"):
            with self.subTest(mode):
                stage, old, current = self.rollback_fixture()
                ran = self.rollback_with_move_failure(stage, mode)
                self.assert_unfinished_rollback(ran)
                self.assertIn("could not put back workspace.db", ran.stderr)
                self.assertEqual(self.live.read_bytes(), old["workspace.db"])
                self.assert_file_set(stage / "original", {name: old[name] for name in old if name != "workspace.db"})
                self.assert_file_set(stage / "restored", current)
                for sidecar in ("workspace.db-wal", "workspace.db-shm"):
                    self.assertFalse((self.root / sidecar).exists())
                destination = stage / "original" / "workspace.db"
                if mode == "collision":
                    self.assertEqual(destination.readlink(), Path("missing-original"))
                else:
                    self.assertFalse(destination.exists())

    def test_failed_aside_restore_stops_before_placing_sidecars(self):
        stage, old, current = self.rollback_fixture()
        ran = self.rollback_with_move_failure(stage, "aside")
        self.assert_unfinished_rollback(ran)
        self.assertIn("could not put back", ran.stderr)
        self.assert_file_set(stage / "original", old)
        self.assert_file_set(stage / "restored", current)
        for name in current:
            self.assertFalse((self.root / name).exists())

    def test_undo_cleanup_failure_does_not_claim_safe_retry(self):
        stage, old, current = self.rollback_fixture()
        ran = self.rollback_with_move_failure(stage, "cleanup")
        self.assert_unfinished_rollback(ran)
        self.assertIn("could not remove", ran.stderr)
        self.assert_file_set(self.root, current)
        self.assert_file_set(stage / "original", old)
        self.assertTrue((stage / "restored" / "failure-marker").is_file())

    @unittest.skipIf(os.geteuid() == 0, "root moves files out of a folder it may not write")
    def test_a_move_that_fails_puts_the_files_back(self):
        stage = self.prepare()
        self.assertEqual(self.run_script("switch", str(stage)).returncode, 0)
        # Taking the originals out of a folder that cannot be written fails,
        # after the restored database has been moved aside.
        (stage / "original").chmod(0o500)
        self.addCleanup((stage / "original").chmod, 0o700)
        ran = self.run_script("rollback", str(stage))
        self.assertEqual(ran.returncode, 1)
        self.assertIn("the files are back where they were", ran.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertFalse((stage / "restored").exists())
        # Nothing of the failed try stands in the way of the next.
        (stage / "original").chmod(0o700)
        self.assertEqual(self.run_script("rollback", str(stage)).returncode, 0)
        self.assertEqual(self.live.read_bytes(), b"running database")

    def test_a_hangup_does_not_stop_a_switch_halfway(self):
        (self.root / "workspace.db-wal").write_bytes(b"running wal")
        stage = self.prepare()
        # Every mv first hangs up on the script, as a closed terminal would.
        (self.bin / "mv").write_text(f'#!/bin/sh\nkill -HUP "$PPID"\nexec {shutil.which("mv")} "$@"\n')
        (self.bin / "mv").chmod(0o755)
        ran = self.run_script("switch", str(stage))
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertEqual(sorted(path.name for path in (stage / "original").iterdir()), ["workspace.db", "workspace.db-wal"])

    def test_switch_and_rollback_cannot_move_the_other_half_of_a_live_database(self):
        first, second = self.prepare(), self.prepare()
        wal = self.root / "workspace.db-wal"
        wal.write_bytes(b"live journal")
        ready, release = self.scratch / "moved-db", self.scratch / "resume"
        real_mv = shutil.which("mv")
        wrapper = self.bin / "mv"
        wrapper.write_text(
            '#!/bin/sh\n'
            'if [ "$3" = workspace.db ] && [ "$4" = "$SWAP_FIRST/original/workspace.db" ]; then\n'
            f'  "{real_mv}" "$@" || exit\n'
            '  : >"$SWAP_READY"\n'
            '  until [ -e "$SWAP_RELEASE" ]; do sleep 0.01; done\n'
            'else\n'
            f'  exec "{real_mv}" "$@"\n'
            'fi\n'
        )
        wrapper.chmod(0o755)
        env = {**self.environment, "SWAP_FIRST": str(first), "SWAP_READY": str(ready), "SWAP_RELEASE": str(release)}
        with subprocess.Popen(
            ["bash", str(SCRIPT), "switch", str(first)],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) as running:
            try:
                deadline = time.monotonic() + 10
                while not ready.exists() and running.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(ready.exists(), "the first switch did not reach the synthetic rename barrier")
                # Try another stage's switch while workspace.db has moved and its
                # WAL has not. Try rolling back the first stage at that same point.
                results = [
                    subprocess.run(
                        ["bash", str(SCRIPT), command, str(stage)],
                        env=self.environment, capture_output=True, text=True, check=False, timeout=10,
                    )
                    for command, stage in (("switch", second), ("rollback", first))
                ]
            finally:
                release.touch()
            stdout, stderr = running.communicate(timeout=10)
        self.assertEqual(running.returncode, 0, stderr)
        self.assertIn("switched", stdout)
        for result in results:
            self.assertEqual(result.returncode, 1, (result.stdout, result.stderr))
            self.assertIn("another workspace restore is already switching or rolling back", result.stderr)
        self.assertEqual(self.live.read_bytes(), self.backup)
        self.assertFalse(wal.exists())
        self.assertEqual((first / "original" / "workspace.db").read_bytes(), b"running database")
        self.assertEqual((first / "original" / "workspace.db-wal").read_bytes(), b"live journal")
        self.assertFalse((first / "restored").exists())
        self.assertEqual((second / "workspace.db").read_bytes(), self.backup)
        self.assertFalse((second / "original").exists())
        self.assertEqual(self.run_script("rollback", str(first)).returncode, 0)
        self.assertEqual(self.live.read_bytes(), b"running database")
        self.assertEqual(wal.read_bytes(), b"live journal")

    def test_switch_takes_only_a_folder_prepare_made(self):
        stage = self.prepare()
        (stage / "nested").mkdir()
        others = ("/tmp", self.root, self.root / "backups", stage / "nested", stage / ".." / "backups")
        for other in others:
            with self.subTest(stage=str(other)):
                ran = self.run_script("switch", str(other))
                self.assertEqual(ran.returncode, 1)
                self.assertIn("is not a folder prepare made", ran.stderr)
        self.assertEqual(self.live.read_bytes(), b"running database")


if __name__ == "__main__":
    unittest.main()
