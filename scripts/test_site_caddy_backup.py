"""The site apply script preserves a synthetic local Caddyfile before first takeover."""

import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "deploy/site/apply.sh"
ADMIN = b"synthetic administrator site\n"
MANAGED = b"# Managed by A-NAS.\nsynthetic product site\n"


class SiteCaddyBackupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.etc = self.root / "etc"
        self.caddy = self.etc / "caddy"
        self.caddy.mkdir(parents=True)
        (self.etc / "a-nas").mkdir()
        # This is only a fixture, so apply does not try to create a key.
        (self.etc / "a-nas/search.env").write_text(f"SEARXNG_SECRET={'0' * 64}\n")
        self.live = self.caddy / "Caddyfile"
        self.backup = self.caddy / "Caddyfile.before-a-nas"
        self.live.write_bytes(ADMIN)
        self.live.chmod(0o640)
        os.utime(self.live, (1_760_000_000, 1_760_000_000))
        self.share = self.root / "share"
        self.share.mkdir()
        (self.share / "Caddyfile").write_bytes(MANAGED)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.trace = self.root / "trace"
        self.entry = self.root / "apply.sh"
        # Point the production control flow at synthetic files. There is no
        # enabled internet entry, and we never invoke Caddy or system services.
        self.entry.write_text(SCRIPT.read_text().replace("/etc/", f"{self.etc}/"))
        for name in ("chown", "systemd-creds", "modprobe"):
            self.stub(name, "exit 0")
        self.stub("install", 'for path; do :; done\nmkdir -p -- "$path"')
        self.stub("caddy", 'printf "caddy %s\\n" "$*" >>"$TRACE"\n[ "${FAIL_STEP:-}" != validate ]')
        self.stub("systemctl", 'printf "systemctl %s\\n" "$*" >>"$TRACE"')
        self.wrap(
            "cp",
            """if [ "$1" = -p ]; then
  echo backup-copy >>"$TRACE"
  if [ "${FAIL_STEP:-}" = copy ]; then
    for dest; do :; done
    printf 'partial administrator backup' >"$dest"
    echo 'synthetic copy error' >&2
    exit 74
  fi
fi""",
        )
        self.wrap(
            "ln",
            """echo backup-publish >>"$TRACE"
case "${FAIL_STEP:-}" in
  publish) echo 'synthetic link error' >&2; exit 75 ;;
  late-backup)
    for dest; do :; done
    printf 'late existing backup' >"$dest"
    ;;
esac""",
        )

    def stub(self, name, code):
        executable = self.bin / name
        executable.write_text(f"#!/bin/sh\n{code}\n")
        executable.chmod(0o755)

    def wrap(self, name, code):
        real = shutil.which(name)
        self.assertIsNotNone(real)
        self.stub(name, f'{code}\nexec "{real}" "$@"')

    def apply(self, failure=""):
        self.trace.write_text("")
        return subprocess.run(
            ["bash", str(self.entry)],
            env={
                **os.environ,
                "ANAS_INTERNET_ENV": str(self.root / "absent-internet.env"),
                "ANAS_SHARE": str(self.share),
                "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
                "TRACE": str(self.trace),
                "FAIL_STEP": failure,
            },
            capture_output=True,
            text=True,
            check=False,
        )

    def called(self):
        return self.trace.read_text().splitlines()

    def assert_no_staging(self):
        self.assertEqual(list(self.caddy.glob(".a-nas-backup.*")), [])
        self.assertFalse((self.caddy / "Caddyfile.incoming").exists())

    def check_takeover(self):
        ran = self.apply()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(self.live.read_bytes(), MANAGED)
        self.assertEqual(self.backup.read_bytes(), ADMIN)
        self.assertEqual(stat.S_IMODE(self.backup.stat().st_mode), 0o640)
        self.assertEqual(self.backup.stat().st_mtime, 1_760_000_000)
        self.assertTrue(any(call.startswith("caddy validate ") for call in self.called()))
        self.assertTrue(any(call.endswith("try-reload-or-restart caddy.service") for call in self.called()))
        self.assert_no_staging()

    def test_partial_copy_fails_closed_and_can_retry(self):
        ran = self.apply("copy")
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertIn("Caddyfile.before-a-nas", ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.called(), ["backup-copy"])
        self.assert_no_staging()
        self.check_takeover()

    def test_publication_failure_fails_closed_and_can_retry(self):
        ran = self.apply("publish")
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertIn("Caddyfile.before-a-nas", ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.called(), ["backup-copy", "backup-publish"])
        self.assert_no_staging()
        self.check_takeover()

    def test_backup_appearing_before_publication_is_not_overwritten(self):
        ran = self.apply("late-backup")
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertEqual(self.backup.read_bytes(), b"late existing backup")
        self.assertEqual(self.called(), ["backup-copy", "backup-publish"])
        self.assert_no_staging()

    def test_existing_backup_is_not_modified_and_does_not_block_takeover(self):
        self.backup.write_bytes(b"earlier backup")
        ran = self.apply("copy")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(self.live.read_bytes(), MANAGED)
        self.assertEqual(self.backup.read_bytes(), b"earlier backup")
        self.assertNotIn("backup-copy", self.called())
        self.assert_no_staging()

    def test_existing_managed_config_does_not_create_backup_or_reload(self):
        self.live.write_bytes(MANAGED)
        ran = self.apply("copy")
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(self.live.read_bytes(), MANAGED)
        self.assertFalse(self.backup.exists())
        self.assertFalse(any(call.startswith(("systemctl ", "backup-")) for call in self.called()))
        self.assert_no_staging()

    def test_admin_file_with_a_later_marker_is_preserved(self):
        self.live.write_bytes(ADMIN + MANAGED)
        ran = self.apply()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(self.backup.read_bytes(), ADMIN + MANAGED)
        self.assertEqual(self.live.read_bytes(), MANAGED)

    def test_directory_is_not_a_backup(self):
        self.backup.mkdir()
        ran = self.apply()
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertTrue(self.backup.is_dir())
        self.assertEqual(self.called(), [])

    def test_link_back_to_live_file_is_not_a_backup(self):
        self.backup.symlink_to(self.live)
        ran = self.apply()
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertTrue(self.backup.is_symlink())
        self.assertEqual(self.called(), [])

    def test_generation_failure_never_installs_a_stale_candidate(self):
        (self.share / "Caddyfile").unlink()
        (self.caddy / "Caddyfile.incoming").write_bytes(MANAGED)
        ran = self.apply()
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertFalse(any(call.startswith(("caddy ", "systemctl ")) for call in self.called()))
        self.assert_no_staging()

    def test_failed_replacement_does_not_report_success(self):
        self.stub("mv", "exit 1")
        ran = self.apply()
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertFalse(any(call.startswith("systemctl ") for call in self.called()))
        self.assert_no_staging()

    def test_rejected_new_config_does_not_replace_the_admin_file(self):
        ran = self.apply("validate")
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertIn("does not validate", ran.stderr)
        self.assertEqual(self.live.read_bytes(), ADMIN)
        self.assertEqual(self.backup.read_bytes(), ADMIN)
        self.assertFalse(any(call.startswith("systemctl ") for call in self.called()))
        self.assert_no_staging()


if __name__ == "__main__":
    unittest.main()
