# shellcheck shell=bash
# shellcheck disable=SC2154 # the caller, scripts/system-test.sh, sets them
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older ShellCheck)
# The system test's evidence about snapshots, in a file of its own so that
# scripts/test_system_test_snapshot_evidence.py runs the same functions over
# stand-ins. The caller sets what they read: the data volume and Alice's
# private space on it, the Product Service's address, her session, and the
# helpers as, owner_uid and status_of.
snapshot_source='snapshot-restore-source.txt'
snapshot_copy='snapshot-restore-copy.txt'
subvolume_of() { # SNAPSHOT_ID -> the Host Agent's subvolume path for it
  local hash
  [[ -n "$1" ]] || return 1
  hash=$(printf 'a-nas:snapshot:v1\0%s' "$1" | sha256sum | cut -c1-32) || return 1
  [[ "$hash" =~ ^[[:xdigit:]]{32}$ ]] || return 1
  printf '%s/.a-nas-snapshots/%s' "$data" "$hash"
}
snapshot_id() { jq -ers 'select(length == 1) | .[0].id | strings | select(length > 0)'; }
snapshot_catalog_contains() { # PRESENT_ID [ABSENT_ID]
  local present=$1 absent=${2:-}
  [[ -n "$present" ]] || return 1
  if (($# > 1)) && [[ -z "$absent" || "$present" == "$absent" ]]; then return 1; fi
  # A successful list must contain the control record; neither a failed read
  # nor an empty or invalid collection can prove that another record is gone.
  curl -fsS -b /tmp/alice.jar "$api/api/v1/spaces/$alice_private/snapshots" |
    jq -es --arg present "$present" --arg absent "$absent" '
      length == 1 and (.[0].items | type == "array"
        and all(.[]; (.id | type == "string" and length > 0))
        and any(.[]; .id == $present)
        and all(.[]; .id != $absent))' >/dev/null
}
snapshot_browses_folder() { # SNAPSHOT_ID NAME
  local id=$1 name=$2
  [[ -n "$id" ]] || return 1
  curl -fsS -b /tmp/alice.jar "$api/api/v1/snapshots/$id/entries" |
    jq -es --arg id "$id" --arg name "$name" '
      length == 1 and (.[0].items | type == "array"
        and any(.[]; .snapshotId == $id and .name == $name and .kind == "directory"))' >/dev/null
}
take_snapshot() { # NAME -> the snapshot JSON
  curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\"}" "$api/api/v1/spaces/$alice_private/snapshots"
}
# A snapshot whose subvolume is gone from the volume can still be deleted, and
# only its record goes.
delete_missing_snapshot() { # SURVIVOR_ID
  local survivor=$1 snapshot path code
  snapshot=$(take_snapshot 卷上已删除 | snapshot_id) || return 1
  [[ -n "$survivor" && "$snapshot" != "$survivor" ]] || return 1
  path=$(subvolume_of "$snapshot") || return 1
  if [[ ! -d "$path" ]]; then echo "the snapshot fixture has no subvolume: $snapshot" >&2; return 1; fi
  snapshot_catalog_contains "$snapshot" || return 1
  btrfs subvolume delete "$path" || return 1
  if [[ -e "$path" ]]; then echo "the snapshot fixture subvolume still exists: $snapshot" >&2; return 1; fi
  code=$(status_of -X DELETE -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" "$api/api/v1/snapshots/$snapshot") || return 1
  [[ "$code" == 204 ]] && snapshot_catalog_contains "$survivor" "$snapshot"
}
# The file that snapshot_restore_proof restores, written before the snapshot.
snapshot_restore_seed() {
  printf 'captured A bytes\n' | as alice tee "$alice_root/$snapshot_source" >/dev/null
  as alice touch -m -d '2020-01-02 03:04:05.123456789 UTC' "$alice_root/$snapshot_source"
  snapshot_mtime=$(stat -c %y "$alice_root/$snapshot_source")
}
# Saving a copy from the snapshot returns the captured bytes and leaves the
# live file alone. The caller removes both files.
snapshot_restore_proof() ( # SNAPSHOT_ID
  local snapshot=$1 work code entry_id restored_id
  [[ -n "$snapshot" && ! -e "$alice_root/$snapshot_copy" && ! -L "$alice_root/$snapshot_copy" ]] || return 1
  work=$(mktemp -d) || return 1
  trap 'rm -rf -- "$work"' EXIT
  # A different, same-length live file must not be mistaken for the saved one.
  printf 'captured B bytes\n' | as alice tee "$alice_root/$snapshot_source" >/dev/null || return 1
  code=$(curl -fsS -b /tmp/alice.jar -o "$work/list" -w '%{http_code}' "$api/api/v1/snapshots/$snapshot/entries") || return 1
  [[ "$code" == 200 ]] || { echo "snapshot entries returned HTTP $code" >&2; return 1; }
  entry_id=$(jq -ers --arg snapshot "$snapshot" --arg name "$snapshot_source" '
    select(length == 1) | .[0].items | arrays
    | [.[] | select(.snapshotId == $snapshot and .name == $name and .kind == "file")]
    | select(length == 1) | .[0].id | strings | select(length > 0)' "$work/list") || return 1
  code=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$snapshot_copy\"}" -o "$work/receipt" -w '%{http_code}' \
    "$api/api/v1/snapshots/$snapshot/entries/$entry_id/restore") || return 1
  [[ "$code" == 201 ]] || { echo "snapshot restore returned HTTP $code" >&2; return 1; }
  restored_id=$(jq -ers --arg space "$alice_private" --arg name "$snapshot_copy" '
    select(length == 1) | .[0]
    | select(.spaceId == $space and .name == $name and .kind == "file" and ((has("parentId") | not) or .parentId == ""))
    | .id | strings | select(length > 0)' "$work/receipt") || return 1
  code=$(curl -fsS -b /tmp/alice.jar -o "$work/content" -w '%{http_code}' \
    "$api/api/v1/files/$restored_id/content") || return 1
  [[ "$code" == 200 ]] || { echo "restored file download returned HTTP $code" >&2; return 1; }
  if ! cmp -s "$work/content" <(printf 'captured A bytes\n') ||
     ! cmp -s "$work/content" "$alice_root/$snapshot_copy"; then
    echo "restored file or download differs from the captured bytes" >&2
    return 1
  fi
  [[ $(stat -c %y "$alice_root/$snapshot_copy") == "$snapshot_mtime" &&
     $(owner_uid "$alice_root/$snapshot_copy") == "$alice_id" ]] ||
    { echo "restored file did not keep its modification time or belong to the member" >&2; return 1; }
  cmp -s "$alice_root/$snapshot_source" <(printf 'captured B bytes\n') ||
    { echo "restoring a copy changed the original live file" >&2; return 1; }
)
