# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${ip?}"
: "${owner_password?}" "${owner_private?}" "${owner_csrf?}" "${alice_password?}" "${alice_private?}" "${alice_csrf?}"

# --- One password for Web and SMB.
new_password=$(secret)
check "member changes her password on the Web" test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -H 'Content-Type: application/json' -d "{\"currentPassword\":\"$alice_password\",\"newPassword\":\"$new_password\"}" \
  "$api/api/v1/session/password")" = 204
check "the old password no longer opens SMB" smb_refused NT_STATUS_LOGON_FAILURE alice alice ls
smb_auth alice "$new_password"
check "the new password opens SMB" quiet smb alice alice ls

# --- Disabling an account ends its SMB sessions. Under the Host Agent's
# RestrictAddressFamilies=AF_UNIX, smbstatus warns on standard error that it
# found no network interfaces; read together with its JSON, the warning
# failed every disable and every start's identity synchronization
# (docs/investigations/2026-10-26-smbstatus-warning-fails-identity-sync.md).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
smb_sessions_of() { # USER -> how many SMB sessions USER has
  smbstatus --processes --user="$1" --json 2>/dev/null | jq --arg user "$1" '[.sessions[] | select(.username == $user)] | length'
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
smb_sessions_end() { for _ in $(seq 1 50); do [[ "$(smb_sessions_of "$1")" == 0 ]] && return; sleep 0.2; done; return 1; }
carol_password=$(secret)
carol_user=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d "{\"username\":\"carol\",\"password\":\"$carol_password\"}" "$api/api/v1/users" | jq -r .id || true)
smb_auth carol "$carol_password"
# A client that stays connected, as a mapped drive does.
smbclient "//$ip/carol" -A /tmp/carol.smb -m SMB3 --client-protection=encrypt < <(sleep 60) >/dev/null 2>&1 &
carol_client=$!
for _ in $(seq 1 50); do [[ "$(smb_sessions_of carol)" -gt 0 ]] && break; sleep 0.2; done
check "a member stays connected over SMB" test "$(smb_sessions_of carol)" -gt 0
check "the administrator disables the member" test "$(status_of -X POST -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/users/$carol_user/disable")" = 204
check "disabling ends the member's SMB session" smb_sessions_end carol
check "the disabled member cannot open SMB" smb_refused NT_STATUS_ACCOUNT_DISABLED carol carol ls
kill "$carol_client" 2>/dev/null || true
# Every start synchronizes identities, the disabled member's SMB entry too.
synced_at=$(journal_mark)
systemctl restart anas-api
for _ in $(seq 1 100); do curl -fsS "$api/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
check "the Product Service's start synchronizes identities with a disabled SMB account" \
  journal_wait 30 "$synced_at" 'identity synchronization succeeded' -u anas-api

# --- Enabling the member again gives back her sign-in and SMB with the
# password she had (docs/specs/account-enable-and-delete.md).
check "the administrator enables the member again" test "$(status_of -X POST -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/users/$carol_user/enable")" = 204
check "the enabled member signs in with her password" login carol "$carol_password" /tmp/carol.jar
check "the enabled member opens SMB again" quiet smb carol carol ls

# --- Deleting the member: she waits, can be kept, and then goes, with her
# personal space handed to the administrator; her name can be used again.
carol_csrf=$(login carol "$carol_password" /tmp/carol.jar || true)
printf 'carol keeps this\n' > /tmp/carol.txt
upload /tmp/carol.jar "$carol_csrf" "$(space_of /tmp/carol.jar private)" /tmp/carol.txt carol.txt >/dev/null || true
carol_uid=$(id -u carol)
# The administrator already has a folder of the name her files get, so theirs
# gets a number, which the notice must name.
check "the administrator has a folder named like the handover" test "$(status_of -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' -d '{"parentId":"","name":"carol 的文件"}' \
  "$api/api/v1/spaces/$owner_private/directories")" = 201
check "the administrator lets her use the shared workspace" test "$(status_of -X PUT -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/workspace/admin/members/$carol_user")" = 204
check "the administrator disables the member before deleting her" test "$(status_of -X POST -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/users/$carol_user/disable")" = 204
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
delete_carol() { # STATUS
  test "$(status_of -X PUT -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
    -d "{\"password\":\"$owner_password\",\"personalSpace\":\"transfer\",\"library\":\"delete\"}" \
    "$api/api/v1/users/$carol_user/deletion")" = "$1"
}
check "the administrator deletes the member" delete_carol 200
check "the administrator keeps her before the time is up" test "$(status_of -X DELETE -b /tmp/owner.jar \
  -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/users/$carol_user/deletion")" = 204
check "the kept member is still there" getent passwd carol
check "the administrator deletes the member again" delete_carol 200
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
carol_gone() {
  for _ in $(seq 1 120); do
    curl -fsS -b /tmp/owner.jar "$api/api/v1/users" | jq -e --arg id "$carol_user" 'all(.items[]; .id != $id)' >/dev/null && return
    sleep 0.5
  done
  return 1
}
check "the member is removed once her time is up" carol_gone
check "her Linux account is gone" bash -c '! getent passwd carol && ! getent group carol'
check "her Samba account is gone" bash -c '! pdbedit --user carol >/dev/null 2>&1'
check "her personal space is gone" test ! -e /srv/a-nas/data/spaces/private/carol
check "the shared workspace forgot her" test "$(python3 -c 'import sqlite3, sys
print(sqlite3.connect("file:/srv/a-nas/data/workspace/workspace.db?mode=ro", uri=True).execute(
    "SELECT COUNT(*) FROM members WHERE account_id = ?", (sys.argv[1],)).fetchone()[0])' "$carol_user")" = 0
handed="/srv/a-nas/data/spaces/private/owner/carol 的文件 (2)"
check "her files are in the administrator's personal space" grep -qx 'carol keeps this' "$handed/carol.txt"
check "the handed-over files belong to the administrator" test "$(stat -c %U "$handed/carol.txt")" = owner
check "the administrator is told where they are" bash -c "curl -fsS -b /tmp/owner.jar $api/api/v1/notifications |
  jq -e '[.items[] | select(.kind == \"account_deleted\" and .folder == \"carol 的文件 (2)\")] | length == 1' >/dev/null"
check "the name can be used for a new member" test "$(status_of -X POST -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" \
  -H 'Content-Type: application/json' -d "{\"username\":\"carol\",\"password\":\"$(secret)$(secret)\"}" "$api/api/v1/users")" = 201
check "the new member gets a new UID" test "$(id -u carol)" != "$carol_uid"
check "the new member's personal space starts empty" test ! -e /srv/a-nas/data/spaces/private/carol/carol.txt

# --- Restarting the Host Agent keeps all of the above.
restarted_at=$(journal_mark)
systemctl restart anas-host-agent
check "Host Agent proves the identity switch again after a restart" \
  journal_wait 30 "$restarted_at" 'file broker identity switch verified' -u anas-host-agent
login alice "$new_password" /tmp/alice.jar >/dev/null || true
check "sharing recovers after the Host Agent restarts" shares_ready
check "Web files work after the restart" grep -qx alice.txt <(entries /tmp/alice.jar "$alice_private")
