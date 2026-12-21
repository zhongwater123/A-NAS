"""Run the package's preinst against disposable paths, without systemd, a mount, or root."""

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

PREINST = Path(__file__).resolve().parents[1] / "deploy/debian/a-nas/DEBIAN/preinst"
# Relocate the script's host paths, not its backup logic. The command stubs
# never stop services, query real users, or touch a real mount.
HOST_PATHS = re.compile(r"/(?:var/lib/a-nas|var/backups/a-nas|srv/a-nas/data|run/systemd/system|opt/a-nas/current|spike)")
PREVIOUS = "20261210T000000Z-1.2.3"
OLDER = "20261209T000000Z-1.2.3"
CURRENT = "20261211T000000Z-1.2.3"
NEXT = "20261211T000001Z-1.2.3"
DATA = {
    "var/lib/a-nas/control.db": b"control database",
    "var/lib/a-nas/control.db-wal": b"control WAL",
    "var/lib/a-nas/control.db-shm": b"control SHM",
    "srv/a-nas/data/photos/catalog.db": b"photo database",
    "srv/a-nas/data/photos/catalog.db-wal": b"photo WAL",
    "srv/a-nas/data/shares/catalog.db": b"share database",
    "srv/a-nas/data/shares/catalog.db-wal": b"share WAL",
    "srv/a-nas/data/family/family.db": b"family database",
    "srv/a-nas/data/family/family.db-wal": b"family WAL",
    "srv/a-nas/data/videocut/videocut.db": b"VideoCut database",
    "srv/a-nas/data/videocut/videocut.db-wal": b"VideoCut WAL",
    "srv/a-nas/data/workspace/workspace.db": b"workspace database",
    "srv/a-nas/data/workspace/workspace.db-wal": b"workspace WAL",
}
# The services that write the databases above, and the socket through which a
# connection would start the VideoCut service again.
WRITERS = {
    "anas-api.service",
    "anas-photos.service",
    "anas-shares.service",
    "anas-family.service",
    "anas-videocut.service",
    "anas-workspace.service",
    "anas-videocut-assistant.socket",
}
# preinst stops this before the backup, for a release before #669; it writes
# none of the databases.
LEGACY_PLANNER = "anas-videocut-planner.service"
STAND_INS = {
    "getent": "exit 2",
    "systemctl": """
echo "systemctl $1" >> "$FIXTURE/order"
[ "$1" != stop ] || echo "$*" >> "$FIXTURE/stops"
case "$1" in
  is-active) [ "$3" = anas-api.service ] ;;
  start) echo "$*" >> "$FIXTURE/starts" ;;
  stop) [ "$2" != anas-videocut-assistant.socket ] || exit 0; exit "${STOP_STATUS:-0}" ;;
  show) echo "${WRITER_STATE-inactive}" ;;
esac
""",
    "mountpoint": '[ "$1" = -q ] && [ "$2" = "$FIXTURE/srv/a-nas/data" ] && [ "$MOUNTED" = yes ]',
    "date": '''
echo date >> "$FIXTURE/order"
if [ ! -e "$FIXTURE/date-called" ]; then
  : > "$FIXTURE/date-called"
  if [ -n "$REMOVE_PRIMARY" ]; then
    rm -- "$FIXTURE/$REMOVE_PRIMARY" || exit 1
  fi
  echo "$STAMP"
else
  echo "${NEXT_STAMP:-$STAMP}"
fi
''',
    "sleep": "exit 0",
    "cp": '''
source=$4
destination=$5
if [ "$CHECK_UNPUBLISHED" = yes ]; then
  for parent in "$FIXTURE/var/backups/a-nas" "$FIXTURE/srv/a-nas/data/.a-nas-backups"; do
    if [ -e "$parent/$STAMP-1.2.3" ]; then
      echo "backup visible while still copying" >&2
      exit 1
    fi
  done
  directory=${destination%/}
  stage=${directory%/*}
  case ${stage##*/} in
    .incoming.*) [ "$(stat -c %a -- "$stage")" = 700 ] || exit 1 ;;
    *) echo "staging can match a backup name" >&2; exit 1 ;;
  esac
fi
if [ "$source" = "$FIXTURE/$STOP_COPY" ]; then
  echo "partial" > "$destination/${source##*/}"
  kill -TERM "$PPID"
  exit 1
fi
if [ "$source" = "$FIXTURE/$FAIL_COPY" ]; then
  echo "partial" > "$destination/${source##*/}"
  echo "injected copy error" >&2
  exit 1
fi
exec "$REAL_CP" "$@"
''',
    "mv": '''
for final; do :; done
if [ "${final%/*}" = "$FIXTURE/$FAIL_RENAME" ]; then
  echo "injected rename error" >&2
  exit 1
fi
if [ "${final%/*}" = "$FIXTURE/$COLLIDE_RENAME" ]; then
  mkdir -- "$final"
  echo "other backup" > "$final/owner"
fi
if [ "$CHECK_UNPUBLISHED" = yes ] && [ "${final%/*}" = "$FIXTURE/var/backups/a-nas" ]; then
  volume="$FIXTURE/srv/a-nas/data/.a-nas-backups/${final##*/}"
  if [ ! -s "$volume/photos/catalog.db-wal" ]; then
    echo "system backup exposed before its matching volume copy" >&2
    exit 1
  fi
fi
if [ "${final%/*}" = "$FIXTURE/$STOP_RENAME" ]; then
  "$REAL_MV" "$@" || exit
  kill -TERM "$PPID"
  exit
fi
exec "$REAL_MV" "$@"
''',
}


class PreinstBackupsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.system = self.root / "var/backups/a-nas"
        self.volume = self.root / "srv/a-nas/data/.a-nas-backups"
        self.script = self.root / "preinst"
        script = HOST_PATHS.sub(lambda match: f"{self.root}{match[0]}", PREINST.read_text(encoding="utf-8"))
        self.script.write_text(script, encoding="utf-8")
        for path, contents in DATA.items():
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(contents)
        for destination in (self.system, self.volume):
            for name in (OLDER, PREVIOUS):
                backup = destination / name
                backup.mkdir(parents=True)
                (backup / "retained").write_text(name, encoding="utf-8")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command, body in STAND_INS.items():
            stand_in = bin_dir / command
            stand_in.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
            stand_in.chmod(0o755)
        self.env = {
            "PATH": f"{bin_dir}{os.pathsep}{os.defpath}",
            "FIXTURE": str(self.root),
            "MOUNTED": "yes",
            "DPKG_MAINTSCRIPT_PACKAGE": "a-nas",
            "REAL_CP": shutil.which("cp", path=os.defpath),
            "REAL_MV": shutil.which("mv", path=os.defpath),
            "FAIL_COPY": "none",
            "FAIL_RENAME": "none",
            "COLLIDE_RENAME": "none",
            "STOP_COPY": "none",
            "STOP_RENAME": "none",
            "REMOVE_PRIMARY": "",
            "CHECK_UNPUBLISHED": "no",
        }

    def upgrade(self, *, stamp=CURRENT, **environment):
        (self.root / "date-called").unlink(missing_ok=True)
        return subprocess.run(
            ["bash", str(self.script), "upgrade", "1.2.3"],
            env={**self.env, "STAMP": stamp.split("-")[0], **environment},
            capture_output=True,
            text=True,
            check=False,
            timeout=10,
        )

    def assert_names(self, path, *names):
        self.assertEqual({entry.name for entry in path.iterdir()}, set(names))
        if PREVIOUS in names:
            self.assertEqual((path / PREVIOUS / "retained").read_text(), PREVIOUS)

    def assert_backup_bytes(self, name):
        for path, contents in DATA.items():
            if path.startswith("var"):
                backup = self.system / name / "system-disk" / Path(path).name
            else:
                backup = self.volume / name / Path(path).parent.name / Path(path).name
            if path.endswith("-shm"):
                self.assertFalse(backup.exists())
            else:
                self.assertEqual(backup.read_bytes(), contents)
            self.assertEqual((self.root / path).read_bytes(), contents)
        for path in (self.system, self.volume):
            self.assertEqual(path.stat().st_mode & 0o777, 0o700)

    def test_success_keeps_two_matching_backups_without_shm(self):
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, PREVIOUS, CURRENT)
        self.assert_backup_bytes(CURRENT)

    def test_no_dated_directory_during_copy_and_system_copy_publishes_last(self):
        ran = self.upgrade(CHECK_UNPUBLISHED="yes")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_backup_bytes(CURRENT)

    def test_selected_primary_disappearing_does_not_publish_or_prune(self):
        for source in ("var/lib/a-nas/control.db", "srv/a-nas/data/photos/catalog.db"):
            with self.subTest(source=source):
                failed = self.upgrade(REMOVE_PRIMARY=source)
                self.assertNotEqual(failed.returncode, 0)
                self.assertFalse((self.root / source).exists())
                self.assertIn(f"cannot back up the selected database {self.root / source}:", failed.stderr)
                self.assertNotIn("are copied to", failed.stdout)
                for path in (self.system, self.volume):
                    self.assert_names(path, OLDER, PREVIOUS)
                    self.assertEqual((path / OLDER / "retained").read_text(), OLDER)
                (self.root / source).write_bytes(DATA[source])

    def test_failed_primary_copy_does_not_publish_or_prune(self):
        failed = self.upgrade(FAIL_COPY="srv/a-nas/data/photos/catalog.db")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("injected copy error", failed.stderr)
        self.assertNotIn("are copied to", failed.stdout)
        for path in (self.system, self.volume):
            self.assert_names(path, OLDER, PREVIOUS)

    def test_absent_wal_still_publishes_matching_primary_backups(self):
        for path in DATA:
            if path.endswith("-wal"):
                (self.root / path).unlink()
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        for parent, relative, source in (
            (self.system, "system-disk/control.db", "var/lib/a-nas/control.db"),
            (self.volume, "photos/catalog.db", "srv/a-nas/data/photos/catalog.db"),
        ):
            self.assert_names(parent, PREVIOUS, CURRENT)
            copied = parent / CURRENT / relative
            self.assertEqual(copied.read_bytes(), DATA[source])
            self.assertFalse(copied.with_name(copied.name + "-wal").exists())

    def test_failed_volume_wal_copy_cannot_displace_previous_recovery_on_retry(self):
        failed = self.upgrade(FAIL_COPY="srv/a-nas/data/photos/catalog.db-wal")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("injected copy error", failed.stderr)
        retry = self.upgrade(stamp=NEXT)
        self.assertEqual(retry.returncode, 0, retry.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, PREVIOUS, NEXT)
        self.assert_backup_bytes(NEXT)

    def test_failed_system_wal_copy_leaves_both_previous_backups(self):
        failed = self.upgrade(FAIL_COPY="var/lib/a-nas/control.db-wal")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("injected copy error", failed.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, OLDER, PREVIOUS)

    def test_second_publication_failure_does_not_leave_a_one_sided_backup(self):
        failed = self.upgrade(FAIL_RENAME=str(self.system.relative_to(self.root)))
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("injected rename error", failed.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, OLDER, PREVIOUS)

    def test_late_collision_keeps_the_other_backups(self):
        failed = self.upgrade(COLLIDE_RENAME=str(self.system.relative_to(self.root)))
        self.assertNotEqual(failed.returncode, 0)
        self.assert_names(self.volume, OLDER, PREVIOUS)
        self.assert_names(self.system, OLDER, PREVIOUS, CURRENT)
        self.assertEqual((self.system / CURRENT / "owner").read_text(), "other backup\n")

    def test_stop_failure_must_not_copy_a_live_database(self):
        (self.root / "run/systemd/system").mkdir(parents=True)
        for state in ("active", "deactivating", ""):
            with self.subTest(state=state):
                failed = self.upgrade(STOP_STATUS="1", WRITER_STATE=state)
                self.assertNotEqual(failed.returncode, 0)
                self.assertNotIn("date", (self.root / "order").read_text())
                for path in (self.system, self.volume):
                    self.assert_names(path, OLDER, PREVIOUS)

    def test_image_copy_failure_restarts_only_previously_active_units(self):
        (self.root / "run/systemd/system").mkdir(parents=True)
        starts = self.root / "starts"
        for reason in ({"FAIL_COPY": "var/lib/a-nas/control.db"}, {"STOP_STATUS": "1", "WRITER_STATE": "active"}):
            with self.subTest(reason=reason):
                failed = self.upgrade(DPKG_MAINTSCRIPT_PACKAGE="", **reason)
                self.assertNotEqual(failed.returncode, 0)
                self.assertEqual(starts.read_text(), "start anas-api.service\n")
                starts.unlink()
        success = self.upgrade(DPKG_MAINTSCRIPT_PACKAGE="")
        self.assertEqual(success.returncode, 0, success.stderr)
        self.assertFalse(starts.exists())

    def test_previous_release_can_lack_units(self):
        (self.root / "run/systemd/system").mkdir(parents=True)
        ran = self.upgrade(STOP_STATUS="5", WRITER_STATE="inactive")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_backup_bytes(CURRENT)

    def test_power_loss_between_renames_does_not_displace_a_matching_copy(self):
        (self.volume / CURRENT).mkdir()
        ran = self.upgrade(stamp=NEXT)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_names(self.system, PREVIOUS, NEXT)
        self.assertTrue((self.volume / PREVIOUS / "retained").is_file())
        self.assertFalse((self.volume / OLDER).exists())
        self.assert_backup_bytes(NEXT)

    def test_the_backup_is_named_once_the_writers_have_stopped(self):
        (self.root / "run/systemd/system").mkdir(parents=True)
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        order = (self.root / "order").read_text().splitlines()
        # The first stop is the planner of a release before #669 (preinst), no writer.
        self.assertEqual(order, ["systemctl stop", "systemctl stop", "systemctl stop", "date"])

    def test_every_writer_stops_before_the_copies(self):
        (self.root / "run/systemd/system").mkdir(parents=True)
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        stopped = [line.split()[1:] for line in (self.root / "stops").read_text().splitlines()]
        self.assertEqual(stopped[0], [LEGACY_PLANNER])
        stopped = stopped[1:]
        self.assertEqual({unit for units in stopped for unit in units}, WRITERS)
        # The socket first: after it nothing starts the VideoCut service again.
        self.assertEqual(stopped[0], ["anas-videocut-assistant.socket"])

    def test_staging_that_a_power_cut_left_goes_with_the_next_upgrade(self):
        for path in (self.system, self.volume):
            left = path / ".incoming.Ab12Cd34/system-disk"
            left.mkdir(parents=True)
            (left / "control.db").write_bytes(b"part of a database")
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, PREVIOUS, CURRENT)
        self.assert_backup_bytes(CURRENT)

    def test_signal_during_copy_cleans_the_private_staging(self):
        failed = self.upgrade(STOP_COPY="srv/a-nas/data/photos/catalog.db-wal")
        self.assertNotEqual(failed.returncode, 0)
        for path in (self.system, self.volume):
            self.assert_names(path, OLDER, PREVIOUS)

    def test_signal_after_last_rename_does_not_remove_previous_copies(self):
        failed = self.upgrade(STOP_RENAME=str(self.system.relative_to(self.root)))
        self.assertNotEqual(failed.returncode, 0)
        for path in (self.system, self.volume):
            self.assert_names(path, OLDER, PREVIOUS)

    def test_retry_in_the_same_second_does_not_overwrite_either_backup(self):
        first = self.upgrade()
        self.assertEqual(first.returncode, 0, first.stderr)
        (self.root / "var/lib/a-nas/control.db").write_bytes(b"changed database")
        second = self.upgrade(NEXT_STAMP=NEXT.split("-")[0])
        self.assertEqual(second.returncode, 0, second.stderr)
        for path in (self.system, self.volume):
            self.assert_names(path, CURRENT, NEXT)
        self.assertEqual((self.system / CURRENT / "system-disk/control.db").read_bytes(), DATA["var/lib/a-nas/control.db"])
        self.assertEqual((self.system / NEXT / "system-disk/control.db").read_bytes(), b"changed database")

    def test_no_volume_copy_when_data_mount_is_missing(self):
        ran = self.upgrade(MOUNTED="no")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_names(self.system, PREVIOUS, CURRENT)
        self.assert_names(self.volume, OLDER, PREVIOUS)

    def test_same_named_directory_on_unmounted_volume_does_not_delay_system_backup(self):
        (self.volume / CURRENT).mkdir()
        ran = self.upgrade(MOUNTED="no", NEXT_STAMP=NEXT.split("-")[0])
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_names(self.system, PREVIOUS, CURRENT)
        self.assert_names(self.volume, OLDER, PREVIOUS, CURRENT)

    def test_no_empty_system_copy_when_only_the_volume_has_databases(self):
        (self.root / "var/lib/a-nas/control.db").unlink()
        ran = self.upgrade()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_names(self.system, OLDER, PREVIOUS)
        self.assert_names(self.volume, PREVIOUS, CURRENT)


if __name__ == "__main__":
    unittest.main()
