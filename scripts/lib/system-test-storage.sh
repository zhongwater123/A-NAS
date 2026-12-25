# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${data?}" "${hidden?}" "${ip?}" "${lan?}" "${shared?}"
: "${owner_password?}" "${owner_csrf?}" "${alice_id?}" "${alice_password?}" "${alice_csrf?}" "${alice_file?}" "${alice_private?}"

# --- A data volume the Host Agent cannot reconcile leaves it serving (issue
# #166). Btrfs turns a volume read-only when it finds errors; a remount stands
# in. The photo, share, family, montage and workspace services hold databases
# open for writing on it, which a read-only remount refuses.
entries /tmp/alice.jar "$alice_private" >/dev/null || true
scopes_before=$(systemctl list-units --plain --no-legend 'anas-files-*' 'anas-terminal-*' | awk '{print $1}')
systemctl stop anas-photos anas-shares anas-family anas-montage anas-workspace
check "the data volume remounts read-only" mount -o remount,ro "$data"
systemctl start anas-montage
montage_unavailable() {
  for _ in $(seq 1 50); do
    [[ "$(curl -s -b /tmp/alice.jar "$api/api/v1/montage/projects" | jq -r .error.code)" == montage_unavailable ]] && return 0
    sleep 0.2
  done
  return 1
}
check "on a read-only volume the montage center answers montage_unavailable" montage_unavailable
systemctl stop anas-montage
systemctl start anas-workspace
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
workspace_unavailable() {
  for _ in $(seq 1 50); do
    [[ "$(curl -s -b /tmp/owner.jar "$api/api/v1/workspace/pages" | jq -r .error.code)" == workspace_unavailable ]] && return 0
    sleep 0.2
  done
  return 1
}
check "on a read-only volume the shared workspace answers workspace_unavailable" workspace_unavailable
systemctl stop anas-workspace
readonly_at=$(journal_mark)
systemctl restart anas-host-agent
journal_wait 10 "$readonly_at" 'data-volume reconciliation failed' -u anas-host-agent || true
check "restarting the Host Agent ends the scopes it started" \
  test -n "$scopes_before" -a -z "$(for scope in $scopes_before; do systemctl is-active --quiet "$scope" && echo "$scope"; done)"
check "the Host Agent serves on a read-only data volume" systemctl is-active --quiet anas-host-agent
check "it logs that it cannot reconcile the volume" journal_has anas-host-agent "$readonly_at" 'data-volume reconciliation failed'
check "and reports that in the host state" \
  bash -c "curl -fsS --unix-socket /run/a-nas/host-agent.sock http://host-agent/v1/state | jq -e '.reconcileFailed == true' >/dev/null"
check "Web files still list" grep -qx alice.txt <(entries /tmp/alice.jar "$alice_private")
check "the terminal still opens" grep -qx 'close 1000 exit 0' <<<"$(terminal "$api" /tmp/owner.jar $'exit 0\n' || true)"
check "the Host Agent's log still reads in Settings" \
  bash -c "curl -fsS -b /tmp/owner.jar '$api/api/v1/system-logs?service=host-agent&q=reconciliation' | jq -e '.items | length > 0' >/dev/null"
check "the health check names the read-only data volume" \
  bash -c "curl -fsS -b /tmp/owner.jar '$api/api/v1/system' | jq -e '[.healthFindings[].code] | index(\"volume_read_only\")' >/dev/null"
mount -o remount,rw "$data"
writable_at=$(journal_mark)
systemctl restart anas-host-agent
systemctl start anas-photos anas-shares anas-family anas-montage anas-workspace
check "once the volume is writable, the Host Agent reconciles it" \
  journal_wait 10 "$writable_at" 'data volume reconciled' -u anas-host-agent
check "and reports nothing wrong" \
  bash -c "curl -fsS --unix-socket /run/a-nas/host-agent.sock http://host-agent/v1/state | jq -e '.reconcileFailed != true' >/dev/null"
check "sharing recovers on the writable volume" shares_ready
check "the montage center recovers on the writable volume" \
  bash -c "for _ in \$(seq 1 50); do [[ \$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/alice.jar '$api/api/v1/montage/projects') == 200 ]] && exit 0; sleep 0.2; done; exit 1"
check "the shared workspace recovers on the writable volume" \
  bash -c "for _ in \$(seq 1 50); do [[ \$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/owner.jar '$api/api/v1/workspace/pages') == 200 ]] && exit 0; sleep 0.2; done; exit 1"

# --- No service identity reaches a space.
check "Product Service account cannot list a private space" denied a-nas ls "$data/spaces/private/alice"
check "Product Service account cannot list Shared" denied a-nas ls "$data/spaces/shared"
check "photo service cannot list Shared" denied a-nas-photos ls "$data/spaces/shared"

# --- SMB: the same users, the same files, the same ACLs.
smb_auth() { printf 'username = %s\npassword = %s\n' "$1" "$2" > "/tmp/$1.smb"; chmod 0600 "/tmp/$1.smb"; }
smb_auth owner "$owner_password"
smb_auth alice "$alice_password"
smb() { local user=$1 share=$2; shift 2; smbclient "//$ip/$share" -A "/tmp/$user.smb" -m SMB3 --client-protection=encrypt -c "$*"; }
# smb_refused STATUS USER SHARE COMMAND...: Samba refuses with STATUS, such as
# NT_STATUS_ACCESS_DENIED. smbd being down, a missing credentials file or a
# misspelled share (NT_STATUS_BAD_NETWORK_NAME) fail the check (#423).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
smb_refused() {
  local status=$1 out
  shift
  if out=$(smb "$@" 2>&1); then
    printf '%s\n(it succeeded)\n' "$out" >>"$hidden"
    return 1
  fi
  printf '%s\n' "$out" >>"$hidden"
  [[ $out == *"$status"* ]]
}
check "member opens her home over SMB and sees her Web upload" grep -q alice.txt <(smb alice alice ls 2>/dev/null)
printf 'from smb %s\n' "$(secret)" > /tmp/alice-smb.txt
check "member writes over SMB" quiet smb alice alice "put /tmp/alice-smb.txt alice-smb.txt"
check "SMB write is owned by the member's UID" \
  test "$(owner_uid "$data/spaces/private/alice/alice-smb.txt")" = "$alice_id"
check "Web lists the file written over SMB" grep -qx alice-smb.txt <(entries /tmp/alice.jar "$alice_private")
check "administrator cannot open the member's home over SMB" smb_refused NT_STATUS_ACCESS_DENIED owner alice ls
check "member cannot open the administrator's home over SMB" smb_refused NT_STATUS_ACCESS_DENIED alice owner ls
# smbclient indents "N blocks of size S. F blocks available" with tabs.
smb_free_bytes() {
  local out unit blocks told
  out=$(smb "$1" "$2" du 2>&1) || { printf '%s\n' "$out" >>"$hidden"; return 1; }
  printf '%s\n' "$out" >>"$hidden"
  read -r blocks unit told < <(sed -n 's/^[^0-9]*\([0-9][0-9]*\) blocks of size \([0-9][0-9]*\)\. \([0-9][0-9]*\) blocks available.*/\1 \2 \3/p' <<<"$out")
  [[ -n ${told:-} && $blocks -gt 0 && $unit -gt 0 ]] || return 1
  echo "$((told * unit))"
}
# Allow for service writes to the 64 GiB data volume between the two queries.
# shellcheck disable=SC2317,SC2329 # invoked through check
smb_keeps_the_reserve() {
  local told avail
  told=$(smb_free_bytes alice alice) || return 1
  avail=$(($(stat -f -c '%a * %S' "$data") - (10 << 30)))
  printf 'told %s free, beyond the reserve %s\n' "$told" "$avail" >>"$hidden"
  ((told <= avail + (64 << 20) && told >= avail - (64 << 20)))
}
# The tiny filesystem puts this disposable share below the reserve without
# filling the data volume. Query the installed smbd, including its dfree parser.
# shellcheck disable=SC2317,SC2329 # invoked through check
smb_below_reserve() (
  local share="$data/spaces/private/owner"
  mount -t tmpfs -o "size=16M,uid=$(id -u owner),mode=0700" tmpfs "$share" || return 1
  trap 'umount "$share"' EXIT
  [[ $(smb_free_bytes owner owner) == 0 ]]
)
check "SMB clients are told the space beyond the data volume's reserve" smb_keeps_the_reserve
check "SMB reports exactly zero available bytes below the reserve" smb_below_reserve
check "administrator reads Shared over SMB" quiet smb owner Shared "get shared.txt /tmp/shared-smb.txt"
check "SMB read of Shared returns the Web upload" cmp -s /tmp/shared.txt /tmp/shared-smb.txt

# Carry the same resumed LAN upload through encrypted SMB and back to Web.
resumed_smb_folder="cd 续传; cd 2026"
resumed_web_name=resumable-renamed.bin
check "Alice reads the resumed LAN upload over encrypted SMB" \
  quiet smb alice alice "$resumed_smb_folder; get resumable.bin /tmp/resumable-smb.bin"
check "SMB returns the exact resumed LAN upload" cmp -s /tmp/resumable.bin /tmp/resumable-smb.bin

# An equal-sized replacement rules out a metadata-only check.
python3 - /tmp/resumable.bin /tmp/resumable-replacement.bin <<'PY'
import sys
from pathlib import Path

data = bytearray(Path(sys.argv[1]).read_bytes())
data[0] ^= 0xff
Path(sys.argv[2]).write_bytes(data)
PY
resumed_original_hash=$(sha256sum /tmp/resumable.bin | cut -d' ' -f1)
resumed_replacement_hash=$(sha256sum /tmp/resumable-replacement.bin | cut -d' ' -f1)
check "the SMB overwrite fixture keeps the length" \
  test "$(stat -c %s /tmp/resumable.bin)" = "$(stat -c %s /tmp/resumable-replacement.bin)"
check "the SMB overwrite fixture changes the hash" test "$resumed_original_hash" != "$resumed_replacement_hash"

# These assertions return 1 for a verified mismatch and 2 for unusable input.
# shellcheck disable=SC2317,SC2329 # invoked through check
resumed_entry_id() { # LISTING KIND NAME
  local id
  id=$(jq -er --arg kind "$2" --arg name "$3" '
    if (.items | type) != "array" then error("expected an entry listing")
    else [.items[] | select(.name == $name)]
      | if length == 0 then ""
        elif length == 1 and (.[0] | .kind == $kind and (.id | type == "string" and length > 0)) then .[0].id
        else error("unexpected entry kind, ID or duplicate name")
        end
    end
  ' <<<"$1") || return 2
  [[ -n $id ]] || return 1
  printf '%s\n' "$id"
}
# shellcheck disable=SC2317,SC2329 # invoked through check
resumed_hash_matches() { # FILE EXPECTED_SHA256
  local digest
  digest=$(sha256sum "$1") || return 2
  [[ ${digest%% *} == "$2" ]]
}
# shellcheck disable=SC2317,SC2329 # invoked through check
resumed_expected_mismatch() {
  local status=0
  "$@" || status=$?
  [[ $status == 1 ]]
}
resumed_web_level() {
  curl -fsS --max-time 15 -b /tmp/lan.jar --get --data-urlencode "parentId=${1:-}" \
    "$lan/api/v1/spaces/$alice_private/entries"
}
resumed_web_listing() {
  local listing parent
  listing=$(resumed_web_level) || return 2
  parent=$(resumed_entry_id "$listing" directory 续传) || return 2
  listing=$(resumed_web_level "$parent") || return 2
  parent=$(resumed_entry_id "$listing" directory 2026) || return 2
  resumed_web_level "$parent"
}
# shellcheck disable=SC2317,SC2329 # invoked through check
resumed_web_read() { # LOCAL_FILE
  local listing id
  listing=$(resumed_web_listing) || return 2
  id=$(resumed_entry_id "$listing" file "$resumed_web_name") || {
    echo "Web did not resolve the renamed LAN upload" >&2; return 2;
  }
  resumed_expected_mismatch resumed_entry_id "$listing" file resumable.bin || {
    echo "Web still lists the old LAN upload name or could not verify it" >&2; return 2;
  }
  curl -fsS --max-time 15 -b /tmp/lan.jar -o "$1" "$lan/api/v1/files/$id/content"
}

resumed_before_rename=$(resumed_web_listing) || resumed_before_rename=
check "Web sees the original upload before SMB rename" quiet resumed_entry_id "$resumed_before_rename" file resumable.bin
check "negative control: without SMB rename Web cannot resolve the new name" \
  resumed_expected_mismatch resumed_entry_id "$resumed_before_rename" file "$resumed_web_name"
check "Alice renames that LAN upload over encrypted SMB" \
  quiet smb alice alice "$resumed_smb_folder; rename resumable.bin $resumed_web_name"
check "Web reopens the SMB-renamed upload under its new name only" \
  quiet resumed_web_read /tmp/resumable-before-overwrite.bin
check "the renamed upload still has its original bytes" \
  resumed_hash_matches /tmp/resumable-before-overwrite.bin "$resumed_original_hash"
check "negative control: without SMB overwrite the new hash does not match" \
  resumed_expected_mismatch resumed_hash_matches /tmp/resumable-before-overwrite.bin "$resumed_replacement_hash"
check "Alice overwrites the renamed LAN upload over encrypted SMB" \
  quiet smb alice alice "$resumed_smb_folder; put /tmp/resumable-replacement.bin $resumed_web_name"
check "after SMB closes, Web resolves the new name and not the old name" \
  quiet resumed_web_read /tmp/resumable-after-overwrite.bin
check "Web reads the replacement bytes, not the equal-sized original" \
  resumed_hash_matches /tmp/resumable-after-overwrite.bin "$resumed_replacement_hash"

# --- One recycle bin per user for Web and SMB deletes.
# shellcheck source=system-test-recycle-bin.sh
. /src/scripts/lib/system-test-recycle-bin.sh
# Keep the CSRF token out of check's logged arguments.
# shellcheck disable=SC2317,SC2329 # invoked through quiet (SC2317 in older ShellCheck)
recycle_alice_round_trip() {
  recycle_round_trip "$api" "$alice_private" "$alice_csrf" "$data/spaces/private/alice" "$@"
}
check "Web-deleted file can be restored from the recycle bin and read intact through Web and SMB" \
  quiet recycle_alice_round_trip web alice.txt /tmp/alice.txt "$alice_file"
check "SMB-deleted file can be restored from the recycle bin and read intact through Web and SMB" \
  quiet recycle_alice_round_trip smb alice-smb.txt /tmp/alice-smb.txt

# --- Cross-space moves (#180) preserve times through the confined Worker
# and recycle the source instead of deleting it permanently.
move_source="$data/spaces/private/alice/move-times"
move_target="$data/spaces/shared/move-times"
as alice mkdir "$move_source"
as alice cp /tmp/alice.txt "$move_source/dated.txt"
as alice touch -m -d '2020-01-02 03:04:05.123456789 UTC' "$move_source/dated.txt" "$move_source"
move_file_time=$(stat -c %y "$move_source/dated.txt")
move_dir_time=$(stat -c %y "$move_source")
move_source_id=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/spaces/$alice_private/entries" | jq -r '.items[] | select(.name == "move-times") | .id')
move_id=$(curl -fsS -X PATCH -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -H 'Content-Type: application/json' -d "$(jq -nc --arg space "$shared" '{spaceId:$space}')" \
  "$api/api/v1/files/$move_source_id" | jq -r .id || true)
check "cross-space move publishes a new entry" test -n "$move_id" -a "$move_id" != null -a "$move_id" != "$move_source_id"
check "cross-space move preserves file nanosecond mtime" test "$(stat -c %y "$move_target/dated.txt" 2>/dev/null)" = "$move_file_time"
check "cross-space move preserves directory nanosecond mtime" test "$(stat -c %y "$move_target" 2>/dev/null)" = "$move_dir_time"
check "cross-space move inherits Shared read permissions" as owner cmp -s /tmp/alice.txt "$move_target/dated.txt"
check "cross-space move removes the source from its old location" test ! -e "$move_source"
move_trash_id=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/trash" | jq -r '.items[] | select(.name == "move-times") | .id')
check "cross-space move leaves an operator recycle item" test -n "$move_trash_id" -a "$move_trash_id" != null
check "another user cannot restore the moved source" test "$(status_of -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" \
  -H 'Content-Type: application/json' -d '{}' "$api/api/v1/trash/$move_trash_id/restore")" = 403
check "the operator restores the moved source" test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -H 'Content-Type: application/json' -d '{}' "$api/api/v1/trash/$move_trash_id/restore")" = 200
check "the restored source keeps its content" cmp -s /tmp/alice.txt "$move_source/dated.txt"

# --- Snapshots (#162): a space of 100,000 files, far beyond the 1 MiB the
# Host Agent's reply used to be cut at, and the sweep that removes what a
# failed or interrupted snapshot leaves on the volume or in the catalog.
alice_root="$data/spaces/private/alice"
# shellcheck source=system-test-snapshots.sh
. /src/scripts/lib/system-test-snapshots.sh
as alice python3 - "$alice_root/快照压力" <<'PY'
import os, sys
for folder in range(100):
    path = os.path.join(sys.argv[1], f"文件夹 {folder:03d}")
    os.makedirs(path)
    for index in range(1000):
        open(os.path.join(path, f"照片_{index:04d}.jpg"), "wb").close()
PY
snapshot_restore_seed
if ! large_snapshot=$(take_snapshot 十万个文件); then large_snapshot=; fi
if ! large_snapshot_id=$(snapshot_id <<<"$large_snapshot" 2>/dev/null); then large_snapshot_id=; fi
check "a snapshot of a space with 100,000 files succeeds" quiet jq -es '
  length == 1 and (.[0] | (.id | type == "string" and length > 0)
    and (.fileCount | type == "number" and . >= 100000))' <<<"$large_snapshot"
check "the backup center lists it" quiet snapshot_catalog_contains "$large_snapshot_id"
check "its folders can be browsed" quiet snapshot_browses_folder "$large_snapshot_id" 快照压力
# Later sections list this space; keep them quick.
rm -rf "$alice_root/快照压力"
check "restoring a snapshot copy serves the captured bytes without replacing the live file" quiet snapshot_restore_proof "$large_snapshot_id"
rm -f -- "$alice_root/$snapshot_source" "$alice_root/$snapshot_copy"
check "a snapshot already gone from the volume can still be deleted" quiet delete_missing_snapshot "$large_snapshot_id"
# What a crash leaves: a subvolume noted as pending and a record without a
# subvolume. The Product Service sweeps both when it starts, and leaves a
# subvolume the catalog never noted, as one of a lost catalog (#269).
systemctl stop anas-api
orphan=$(subvolume_of snapshot:crashed)
foreign="$data/.a-nas-snapshots/ffffffffffffffffffffffffffffffff"
btrfs subvolume snapshot -r "$alice_root" "$orphan" >/dev/null
btrfs subvolume snapshot -r "$alice_root" "$foreign" >/dev/null
setpriv --reuid=a-nas --regid=a-nas --init-groups python3 - "$alice_private" <<'PY'
import sqlite3, sys
db = sqlite3.connect("/var/lib/a-nas/files.db")
db.execute("INSERT INTO snapshots(id, space_id, name, origin, created_by, created_at, file_count, size_bytes)"
           " VALUES(?,?,?,?,?,?,?,?)", ("snapshot:lost", sys.argv[1], "卷上已没有", "manual", "system", "2026-10-20T00:00:00Z", 0, 0))
db.execute("INSERT INTO pending_snapshots(id, space_id, created_at) VALUES(?,?,?)",
           ("snapshot:crashed", sys.argv[1], "2026-10-20T00:00:00Z"))
db.commit()
PY
systemctl start anas-api
for _ in $(seq 1 100); do curl -fsS "$api/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
check "after the Product Service restarts, Web resolves the SMB-renamed upload only by its new name" \
  quiet resumed_web_read /tmp/resumable-after-restart.bin
check "the SMB replacement hash survives the Product Service restart" \
  resumed_hash_matches /tmp/resumable-after-restart.bin "$resumed_replacement_hash"
for _ in $(seq 1 100); do
  test ! -e "$orphan" && snapshot_catalog_contains "$large_snapshot_id" snapshot:lost 2>/dev/null && break
  sleep 0.2
done
check "on start the Product Service deletes a snapshot whose taking never finished" test ! -e "$orphan"
check "the missing record is gone but the recorded snapshot remains in the catalog" quiet snapshot_catalog_contains "$large_snapshot_id" snapshot:lost
check "recorded snapshots survive the sweep" test -d "$(subvolume_of "$large_snapshot_id")"
check "the recorded snapshot can still be browsed after the sweep" quiet snapshot_browses_folder "$large_snapshot_id" 快照压力
check "a snapshot the catalog never noted survives too" test -d "$foreign"
curl -fsS -b /tmp/owner.jar "$api/api/v1/activity?category=file" | jq -r '.items[].action' >/tmp/sweep-actions.txt || true
check "the sweep is in the activity log" grep -qx snapshot.missing /tmp/sweep-actions.txt
check "so is the snapshot it left alone" grep -qx snapshot.unrecorded /tmp/sweep-actions.txt
btrfs subvolume delete "$foreign" >/dev/null 2>&1 || true
# A copy that a restart cut short leaves a hidden duplicate; listing the
# space removes it.
as alice mkdir -p "$alice_root/.a-nas-copy-0123456789abcdef/副本"
as alice touch "$alice_root/.a-nas-copy-0123456789abcdef/副本/a.jpg"
curl -fsS -o /dev/null -b /tmp/alice.jar "$api/api/v1/spaces/$alice_private/entries" || true
check "listing a space removes a copy that a restart cut short" test ! -e "$alice_root/.a-nas-copy-0123456789abcdef"
