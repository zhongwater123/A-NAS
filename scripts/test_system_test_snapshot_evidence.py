"""Exercise the system test's exact snapshot checks with disposable local fixtures."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("system-test.sh")

# The full guest suite requires Docker/systemd and a loop-backed filesystem.
# Run only the real Bash checks, with shell stand-ins for its three external
# calls. All paths any fixture can read or remove are below its temp directory.
FIXTURES = r"""
set -euo pipefail
api=fixture://backup
alice_private=space:alice
alice_csrf=fixture
large_snapshot_id=snapshot:large
hidden=$data/hidden.log
failures=0

curl() {
  case "${*: -1}" in
    "$api/api/v1/spaces/$alice_private/snapshots")
      if [[ " $* " == *' -d '* ]]; then
        case "$scenario" in
          no_id) printf '%s\n' '{"id":null}' ;;
          partial_create) printf '%s\n' '{"id":"snapshot:missing"}'; return 18 ;;
          extra_creation_document) printf '%s\n' '{"id":"snapshot:missing"}' '{"id":"snapshot:missing"}' ;;
          *) printf '%s\n' '{"id":"snapshot:missing"}' ;;
        esac
        return 0
      fi
      if [[ ! -f "$data/delete.called" && "$scenario" != restart_* ]]; then
        printf '%s\n' '{"items":[{"id":"snapshot:large"},{"id":"snapshot:missing"}]}'
        return 0
      fi
      case "$scenario" in
        read_failed | restart_read_failed) return 22 ;;
        partial_list) printf '%s\n' '{"items":[{"id":"snapshot:large"}]}'; return 18 ;;
        invalid_json) printf '%s\n' '{"items":[' ;;
        empty_body) return 0 ;;
        empty_items) printf '%s\n' '{"items":[]}' ;;
        invalid_items) printf '%s\n' '{"items":{"first":{"id":"snapshot:large"}}}' ;;
        invalid_id) printf '%s\n' '{"items":[{"id":"snapshot:large"},{"id":null}]}' ;;
        extra_document) printf '%s\n' '{"items":[{"id":"snapshot:large"}]}' '{"items":[]}' ;;
        record_remains) printf '%s\n' '{"items":[{"id":"snapshot:large"},{"id":"snapshot:missing"}]}' ;;
        restart_lost_remains) printf '%s\n' '{"items":[{"id":"snapshot:large"},{"id":"snapshot:lost"}]}' ;;
        missing_survivor) printf '%s\n' '{"items":[{"id":"snapshot:other"}]}' ;;
        *) printf '%s\n' '{"items":[{"id":"snapshot:large"}]}' ;;
      esac
      ;;
    "$api/api/v1/snapshots/$large_snapshot_id/entries")
      case "$scenario" in
        wrong_kind) printf '%s\n' '{"items":[{"snapshotId":"snapshot:large","name":"快照压力","kind":"file"}]}' ;;
        wrong_snapshot)
          printf '%s\n' '{"items":[{"snapshotId":"snapshot:other","name":"快照压力","kind":"directory"}]}' ;;
        partial_folder | restart_partial_folder)
          printf '%s\n' '{"items":[{"snapshotId":"snapshot:large","name":"快照压力","kind":"directory"}]}'; return 18 ;;
        *) printf '%s\n' '{"items":[{"snapshotId":"snapshot:large","name":"快照压力","kind":"directory"}]}' ;;
      esac
      ;;
    *) return 99 ;;
  esac
}
btrfs() {
  printf '%s\n' "$*" >"$data/btrfs.called"
  [[ "$*" == "subvolume delete $fixture" ]] || return 99
  case "$scenario" in
    no_remove) return 0 ;;
    btrfs_failed) return 5 ;;
    *) rmdir -- "$fixture" ;;
  esac
}
sha256sum() {
  if [[ "$scenario" == hash_failed ]]; then return 5; fi
  command sha256sum "$@"
}
status_of() {
  printf '%s\n' "$*" >"$data/delete.called"
  printf %s 204
  [[ "$scenario" != delete_failed ]]
}
"""


# Use the same Bash proof with file/HTTP substitutions, without running the
# guest, creating a real snapshot or contacting a service.
RESTORE_FIXTURES = r"""
alice_root=$data
alice_id=123
snapshot_source=snapshot-restore-source.txt
snapshot_copy=snapshot-restore-copy.txt
[[ "$scenario" != restore_no_snapshot ]] || large_snapshot_id=
as() { [[ "$1" == alice ]] || return 99; shift; "$@"; }
owner_uid() {
  [[ -f "$1" ]] || return 99
  if [[ "$scenario" == restore_wrong_owner ]]; then echo 456; else echo 123; fi
}

curl() {
  local out='' body='' url=''
  while (($#)); do
    case "$1" in
      -fsS) shift ;;
      -b | -H | -w) shift 2 ;;
      -o) out=$2; shift 2 ;;
      -d) body=$2; shift 2 ;;
      *) url=$1; shift ;;
    esac
  done
  [[ "$out" == "$data/"* ]] || return 99
  case "$url" in
    "$api/api/v1/snapshots/$large_snapshot_id/entries")
      local entry
      entry=$(jq -nc --arg name "$snapshot_source" \
        '{snapshotId:"snapshot:large",name:$name,kind:"file",id:"snapshot-entry:captured"}')
      case "$scenario" in
        restore_wrong_snapshot) entry=$(jq -c '.snapshotId = "snapshot:other"' <<<"$entry") ;;
        restore_wrong_kind) entry=$(jq -c '.kind = "directory"' <<<"$entry") ;;
        restore_ambiguous_entry) entry="$entry,$entry" ;;
        restore_untyped_list) printf '{"items":{"record":%s}}\n' "$entry" >"$out"; printf 200; return 0 ;;
      esac
      printf '{"items":[%s]}\n' "$entry" >"$out"
      if [[ "$scenario" == restore_list_redirect ]]; then printf 302; else printf 200; fi
      [[ "$scenario" != restore_partial_list ]]
      ;;
    "$api/api/v1/snapshots/$large_snapshot_id/entries/snapshot-entry:captured/restore")
      touch "$data/restore.called"
      jq -e --arg name "$snapshot_copy" '. == {name:$name}' <<<"$body" >/dev/null || return 99
      local receipt
      receipt=$(jq -nc --arg name "$snapshot_copy" --arg space "$alice_private" \
        '{id:"file:copy",spaceId:$space,name:$name,kind:"file"}')
      case "$scenario" in
        restore_wrong_name) receipt=$(jq -c '.name = "another.txt"' <<<"$receipt") ;;
        restore_wrong_space) receipt=$(jq -c '.spaceId = "space:other"' <<<"$receipt") ;;
        restore_wrong_parent) receipt=$(jq -c '.parentId = "folder:other"' <<<"$receipt") ;;
        restore_bad_id) receipt=$(jq -c '.id = null' <<<"$receipt") ;;
        restore_missing_file_id) receipt=$(jq -c '.id = "file:missing"' <<<"$receipt") ;;
        restore_bad_json) receipt='{"id":' ;;
      esac
      if [[ "$scenario" != restore_no_copy ]]; then
        printf 'captured A bytes\n' >"$alice_root/$snapshot_copy"
        if [[ "$scenario" != restore_wrong_mtime ]]; then
          touch -m -d "$snapshot_mtime" "$alice_root/$snapshot_copy"
        fi
      fi
      printf '%s\n' "$receipt" >"$out"
      if [[ "$scenario" == restore_extra_receipt ]]; then printf '%s\n' "$receipt" >>"$out"; fi
      if [[ "$scenario" == restore_wrong_post_status ]]; then printf 200; else printf 201; fi
      [[ "$scenario" != restore_partial_receipt ]]
      ;;
    "$api/api/v1/files/file:copy/content")
      touch "$data/download.called"
      local captured='captured A bytes'
      case "$scenario" in
        restore_wrong_bytes) captured='captured B bytes' ;;
        restore_wrong_disk_bytes)
          printf 'captured B bytes\n' >"$alice_root/$snapshot_copy"
          touch -m -d "$snapshot_mtime" "$alice_root/$snapshot_copy"
          ;;
        restore_overwrite_live) printf '%s\n' "$captured" >"$alice_root/$snapshot_source" ;;
      esac
      printf '%s\n' "$captured" >"$out"
      if [[ "$scenario" == restore_partial_content_status ]]; then printf 206; else printf 200; fi
      [[ "$scenario" != restore_partial_content ]]
      ;;
    "$api/api/v1/files/file:missing/content")
      touch "$data/download.called"
      printf 404
      return 22
      ;;
    *) return 99 ;;
  esac
}
"""


@unittest.skipUnless(shutil.which("bash") and shutil.which("jq") and shutil.which("sha256sum"),
                     "the snapshot checks need Bash, jq and sha256sum")
class SnapshotEvidenceTest(unittest.TestCase):
    def run_checks(self, scenario, first, last, *, existing=True):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            path_key = hashlib.sha256(b"a-nas:snapshot:v1\0snapshot:missing").hexdigest()[:32]
            fixture = data / ".a-nas-snapshots" / path_key
            if existing:
                fixture.mkdir(parents=True)
            if scenario.startswith("restart_"):
                large_key = hashlib.sha256(b"a-nas:snapshot:v1\0snapshot:large").hexdigest()[:32]
                (data / ".a-nas-snapshots" / large_key).mkdir(parents=True, exist_ok=True)
            src = SCRIPT.read_text(encoding="utf-8")
            common = src[src.index("\ncheck() {"):src.index("\n# refused USER")]
            snapshot = src[src.index("\nsubvolume_of()"):src.index("\nas alice python3 - \"$alice_root/快照压力\"")]
            start = src.rfind("\n", 0, src.index(first)) + 1
            checks = src[start:src.index(last)]
            run = subprocess.run(
                ["bash", "-c", FIXTURES + common + snapshot + '\norphan=$data/missing-orphan\n'
                 + checks + '\nexit "$failures"\n'],
                env={"PATH": os.environ["PATH"], "data": str(data), "fixture": str(fixture),
                     "scenario": scenario},
                capture_output=True, text=True, timeout=5, check=False,
            )
            return run, (data / "btrfs.called").exists(), (data / "delete.called").exists()

    def delete_checks(self, scenario, *, existing=True):
        return self.run_checks(scenario, "gone_snapshot=$(", "# What a crash leaves:",
                               existing=existing)

    def test_deleted_record_requires_an_actual_missing_subvolume(self):
        run, attempted_btrfs, attempted_delete = self.delete_checks("success")
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertTrue(attempted_btrfs and attempted_delete)
        for scenario, exists, want_btrfs in (
            ("btrfs_failed", True, True),
            ("no_remove", True, True),
            ("never_created", False, False),
            ("no_id", True, False),
            ("partial_create", True, False),
            ("hash_failed", True, False),
            ("extra_creation_document", True, False),
        ):
            with self.subTest(scenario=scenario):
                run, attempted_btrfs, attempted_delete = self.delete_checks(scenario, existing=exists)
                self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
                self.assertEqual(attempted_btrfs, want_btrfs)
                self.assertFalse(attempted_delete)

    def test_only_a_successful_catalog_read_proves_absence_and_survival(self):
        for scenario in (
            "delete_failed", "read_failed", "partial_list", "invalid_json", "empty_body", "empty_items",
            "invalid_items", "invalid_id", "extra_document", "record_remains", "missing_survivor",
        ):
            with self.subTest(scenario=scenario):
                run, _attempted_btrfs, attempted_delete = self.delete_checks(scenario)
                self.assertTrue(attempted_delete, run.stdout + run.stderr)
                self.assertEqual(run.returncode, 1, run.stdout + run.stderr)

    def test_folder_browse_requires_successful_read_and_directory(self):
        for scenario, expected in (("success", 0), ("partial_folder", 1), ("wrong_kind", 1), ("wrong_snapshot", 1)):
            with self.subTest(scenario=scenario):
                run, attempted_btrfs, attempted_delete = self.run_checks(
                    scenario, 'check "the backup center lists it"', "# Later sections",
                )
                self.assertFalse(attempted_btrfs or attempted_delete)
                self.assertEqual(run.returncode, expected, run.stdout + run.stderr)

    def test_restart_checks_catalog_and_existing_fixture_browse(self):
        for scenario, expected in (
            ("restart_success", 0), ("restart_read_failed", 1),
            ("restart_lost_remains", 1), ("restart_partial_folder", 1),
        ):
            with self.subTest(scenario=scenario):
                run, attempted_btrfs, attempted_delete = self.run_checks(
                    scenario, 'check "on start the Product Service deletes a snapshot',
                    'check "a snapshot the catalog never noted',
                )
                self.assertFalse(attempted_btrfs or attempted_delete)
                self.assertEqual(run.returncode, expected, run.stdout + run.stderr)

    def test_restore_proof_requires_the_downloaded_and_placed_bytes(self):
        src = SCRIPT.read_text(encoding="utf-8")
        common = src[src.index("\ncheck() {"):src.index("\n# refused USER")]
        begin = src.index("\nsnapshot_restore_proof()")
        proof = src[begin:src.index("\nas alice python3", begin)]
        begin = src.index("\nprintf 'captured A bytes")
        seed = src[begin:src.index("\nif ! large_snapshot=", begin)]
        begin = src.index('\ncheck "restoring a snapshot copy')
        check = src[begin:src.index("\nif ! gone_snapshot=", begin)]

        for scenario, post, download in (
            ("restore_success", True, True),
            ("restore_no_snapshot", False, False),
            ("restore_list_redirect", False, False),
            ("restore_partial_list", False, False),
            ("restore_wrong_snapshot", False, False),
            ("restore_wrong_kind", False, False),
            ("restore_ambiguous_entry", False, False),
            ("restore_untyped_list", False, False),
            ("restore_wrong_post_status", True, False),
            ("restore_wrong_name", True, False),
            ("restore_wrong_space", True, False),
            ("restore_wrong_parent", True, False),
            ("restore_bad_id", True, False),
            ("restore_missing_file_id", True, True),
            ("restore_bad_json", True, False),
            ("restore_extra_receipt", True, False),
            ("restore_partial_receipt", True, False),
            ("restore_partial_content_status", True, True),
            ("restore_partial_content", True, True),
            ("restore_wrong_bytes", True, True),
            ("restore_wrong_disk_bytes", True, True),
            ("restore_wrong_mtime", True, True),
            ("restore_wrong_owner", True, True),
            ("restore_no_copy", True, True),
            ("restore_overwrite_live", True, True),
        ):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as directory:
                data = Path(directory)
                run = subprocess.run(
                    ["bash", "-c", FIXTURES + RESTORE_FIXTURES + common + proof + seed + check
                     + '\nexit "$failures"\n'],
                    env={"PATH": os.environ["PATH"], "TMPDIR": str(data),
                         "data": str(data), "scenario": scenario},
                    capture_output=True, text=True, timeout=5, check=False,
                )
                self.assertEqual(run.returncode, 0 if scenario == "restore_success" else 1,
                                 run.stdout + run.stderr)
                self.assertEqual((data / "restore.called").exists(), post)
                self.assertEqual((data / "download.called").exists(), download)
                self.assertFalse((data / "snapshot-restore-source.txt").exists())
                self.assertFalse((data / "snapshot-restore-copy.txt").exists())
                self.assertFalse(any(path.is_dir() for path in data.iterdir()))
