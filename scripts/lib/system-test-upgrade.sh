# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${data?}" "${hidden?}" "${repository?}" "${previous?}" "${version?}" "${next?}"
: "${owner_password?}" "${new_password?}" "${alice_private?}" "${workspace_page?}"

# --- Upgrade, roll back and upgrade again (ADR 0034), with apt from the
# signed repository. The next release adds a step to control.db; rolling back,
# this release takes the database back with the Down that step stored.
# probe_table: control.db's user_version and whether it has the next
# release's table.
probe_table() {
  python3 - <<'PY'
import sqlite3
db = sqlite3.connect("file:/var/lib/a-nas/control.db?mode=ro", uri=True)
version = db.execute("PRAGMA user_version").fetchone()[0]
probe = db.execute("SELECT COUNT(*) FROM sqlite_master WHERE name = 'rollback_probe'").fetchone()[0]
print(f"{version}:{probe}")
PY
}
# This release's own steps, which the next release's step follows.
steps=$(probe_table)
steps=${steps%%:*}
# Out of room while preinst copies the databases, the upgrade stops before the
# product is unpacked: dpkg's old postinst starts what preinst stopped, and no
# part of a copy stays. A small file system over the copies stands for the full
# disk; with it gone, the upgrade below is the administrator's second try, with
# the runbook's command: dpkg has unpacked the next a-nas-host without
# configuring it, which apt cannot --reinstall.
mount -t tmpfs -o size=16k,mode=0700 tmpfs /var/backups/a-nas
check "an upgrade without room for the databases' copies stops" fails reinstall upgrade-no-room "$next"
check "apt shows why" grep -q 'No space left on device' /tmp/upgrade-no-room.log
check "no part of a copy stays on either disk" \
  test -z "$(find /var/backups/a-nas -mindepth 1; find "$data/.a-nas-backups" -name '.incoming.*')"
umount /var/backups/a-nas
check "this release stays installed" test "$(dpkg-query -W -f='${Version} ${db:Status-Status}' a-nas)" = "$version installed"
for unit in anas-api anas-photos anas-shares anas-family anas-videocut anas-workspace; do
  check "$unit runs again after the stopped upgrade" systemctl is-active --quiet "$unit"
done
check "apt upgrades to a release with a newer database step" install_release upgrade-next "$next"
check "the newer release applied its step" test "$(probe_table)" = "$((steps + 1)):1"
check "the newer release brought its keyring" test "$(dpkg-query -W -f='${Version}' a-nas-archive-keyring)" = "$next"
check "the upgrade copied the databases first" \
  test -n "$(find /var/backups/a-nas -mindepth 2 -maxdepth 3 -path "*$version*/system-disk/control.db")"
check "apt rolls back to this release" reinstall rollback-this "$version"
check "this release took the database back with the newer release's Down" test "$(probe_table)" = "$steps:0"
check "a-nas-check passes after the rollback" quiet a-nas-check
login alice "$new_password" /tmp/alice.jar >/dev/null || true
check "the rollback keeps the member's files" grep -qx alice.txt <(entries /tmp/alice.jar "$alice_private")
check "the upgrade copied the VideoCut database on the data volume" \
  test -n "$(find "$data/.a-nas-backups" -mindepth 3 -maxdepth 3 -path '*/videocut/videocut.db')"
check "and the workspace database" \
  test -n "$(find "$data/.a-nas-backups" -mindepth 3 -maxdepth 3 -path '*/workspace/workspace.db')"
check "the compute worker is running before rollback" python3 /usr/local/lib/videocut-compute-client.py
check "apt rolls back to the previous release" reinstall rollback-previous "$previous"
check "the previous release, which came before VideoCut, has no VideoCut unit" \
  test "$(systemctl show -p LoadState --value anas-videocut.service):$(systemctl show -p ActiveState --value anas-videocut.service)" = \
  not-found:inactive
check "and the VideoCut service stopped before its unit went" fails pgrep -u a-nas-videocut
check "nor a workspace unit, whose service stopped before its unit went" \
  test "$(systemctl show -p LoadState --value anas-workspace.service):$(systemctl show -p ActiveState --value anas-workspace.service)" = \
  not-found:inactive
check "no workspace process runs on the previous release" fails pgrep -u a-nas-workspace
check "nor the photo service's grant socket, which stopped before its unit went" \
  test "$(systemctl show -p LoadState --value anas-photos-grants.socket):$(systemctl show -p ActiveState --value anas-photos-grants.socket)" = \
  not-found:inactive
for unit in anas-videocut-compute.socket anas-videocut-compute.service anas-videocut-assistant.socket anas-videocut-planner.service; do
  check "rollback removed and stopped $unit" \
    test "$(systemctl show -p LoadState --value "$unit"):$(systemctl show -p ActiveState --value "$unit")" = not-found:inactive
done
check "the compute worker is no longer running" fails systemctl is-active --quiet anas-videocut-compute.service
legacy_without_policy() {
  ! dpkg-query -W -f='${Depends}' a-nas-host | grep -Fq a-nas-docker-policy
}
policy_stays() {
  local file
  for file in /usr/lib/systemd/system/docker.{service,socket}.d/a-nas-docker-policy.conf \
    /usr/lib/a-nas-docker-policy/check-address-pool; do
    [[ "$(dpkg-query -S "$file")" == "a-nas-docker-policy: $file" ]] || return 1
  done
}
check "the previous host package has no Docker policy dependency" legacy_without_policy
check "Docker policy remains independently installed after a historical-layout rollback" policy_stays
systemctl start docker.socket docker.service >>"$hidden" 2>&1 || true
check "Docker stays stopped without a pool after rolling back to a pre-policy package" \
  bash -c '! systemctl is-active --quiet docker.service docker.socket && ! ip link show docker0 >/dev/null 2>&1'
printf '{}\n' >/etc/docker/daemon.json
systemctl reset-failed docker.socket docker.service
systemctl start docker.socket docker.service >>"$hidden" 2>&1 || true
check "an empty config cannot bypass the policy after rolling back" \
  bash -c '! systemctl is-active --quiet docker.service docker.socket && ! ip link show docker0 >/dev/null 2>&1'
systemctl reset-failed docker.socket docker.service
rm /etc/docker/daemon.json
check "a-nas-check passes on the previous release" quiet a-nas-check
check "a rollback keeps the newer keyring" test "$(dpkg-query -W -f='${Version}' a-nas-archive-keyring)" = "$next"
check "apt upgrades to this release again" reinstall upgrade-again "$version"
check "a-nas-check passes after upgrading again" quiet a-nas-check
check "after upgrading again the VideoCut service has its account, store and socket" \
  test "$(systemctl is-active anas-videocut):$(id -u a-nas-videocut):$(stat -c '%a %U' "$data/videocut"):$(stat -c '%a %G' /run/a-nas-videocut/videocut.sock)" = \
  "active:31005:700 a-nas-videocut:660 a-nas-videocut"
check "after upgrading again the workspace service has its account, store and socket" \
  test "$(systemctl is-active anas-workspace):$(id -u a-nas-workspace):$(stat -c '%a %U' "$data/workspace"):$(stat -c '%a %G' /run/a-nas-workspace/workspace.sock)" = \
  "active:31004:700 a-nas-workspace:660 a-nas-workspace"
check "and the shared page is still there" \
  bash -c "for _ in \$(seq 1 50); do [[ \$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/owner.jar '$api/api/v1/workspace/pages/$workspace_page') == 200 ]] && exit 0; sleep 0.2; done; exit 1"
check "and its socket for members' scheduled tasks is held again, in a directory only root enters" \
  test "$(systemctl is-active anas-videocut-assistant.socket):$(stat -c '%a %U' /run/a-nas-videocut-assistant)" = "active:700 root"
login alice "$new_password" /tmp/alice.jar >/dev/null || true
check "the files are there after upgrading again" grep -qx alice.txt <(entries /tmp/alice.jar "$alice_private")
check "two copies of the databases stay, under the same names on both disks" \
  test "$(find /var/backups/a-nas -mindepth 1 -maxdepth 1 -name '2*' -printf '%f\n' | sort | paste -sd ' ')" = \
  "$(find "$data/.a-nas-backups" -mindepth 1 -maxdepth 1 -name '2*' -printf '%f\n' | sort | paste -sd ' ')" \
  -a "$(find /var/backups/a-nas -mindepth 1 -maxdepth 1 -name '2*' | wc -l)" = 2

# --- The system update service (docs/specs/system-update.md), driven through
# the Product Service as 设置 → 系统更新 drives it. A development machine's
# push lands in the staging directory site.conf names, here the signed
# repository itself; the service takes it into the local repository apt now
# reads. It installs the next release and goes back, rolls back a release
# whose check fails, and finishes an install a killed run left.
check "the package started the system update timer" systemctl is-active --quiet anas-update.timer
check "the package started the system update request watcher" systemctl is-active --quiet anas-update.path
staging=/home/system-test-staging
install -d "$staging"
mount --bind "$repository" "$staging"
printf 'ANAS_UPDATE_STAGING=%s\n' "$staging" >>/etc/a-nas/site.conf
sed -i 's|^URIs: .*|URIs: file:/var/local/a-nas-repository|' /etc/apt/sources.list.d/a-nas.sources
update_jar=/tmp/owner-update.jar
update_csrf=$(login owner "$owner_password" "$update_jar" || true)
alice_update_csrf=$(login alice "$new_password" /tmp/alice-update.jar || true)
update_state() { curl -fsS -b "$update_jar" "$api/api/v1/system/update"; }
# update_ask ACTION: asks for ACTION as the page does; prints the HTTP status.
update_ask() {
  status_of -b "$update_jar" -H "X-CSRF-Token: $update_csrf" -H 'Content-Type: application/json' \
    -d "{\"action\":\"$1\"}" "$api/api/v1/system/update/actions"
}
# update_settled: waits until no run is in progress, reading on through the
# Product Service's restart an install brings, and prints the state.
update_settled() {
  local state=""
  for _ in $(seq 1 900); do
    if state=$(update_state 2>/dev/null) &&
      jq -e '(.running or (.phase | IN("downloading", "installing", "rolling-back"))) | not' <<<"$state" >/dev/null; then
      printf '%s\n' "$state"
      return
    fi
    sleep 0.4
  done
  echo "  the system update did not settle; the last state read: $state" >&2
  return 1
}
# update_logged ACTION...: the activity log's 系统 category has each action.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
update_logged() {
  local actions action
  actions=$(curl -fsS -b "$update_jar" "$api/api/v1/activity?category=system" | jq -r '.items[].action') || return 1
  for action in "$@"; do
    grep -qx "$action" <<<"$actions" || { echo "no $action in: $actions" >>"$hidden"; return 1; }
  done
}
a_nas_version() { dpkg-query -W -f='${Version}' a-nas; }

check "members cannot read the system update" \
  test "$(status_of -b /tmp/alice-update.jar "$api/api/v1/system/update")" = 403
check "members cannot ask for an install" \
  test "$(status_of -b /tmp/alice-update.jar -H "X-CSRF-Token: $alice_update_csrf" -H 'Content-Type: application/json' \
    -d '{"action":"install"}' "$api/api/v1/system/update/actions")" = 403

check "an administrator asks for a check" test "$(update_ask check)" = 202
state=$(update_settled || true)
check "the check took the push into the local repository" test -s /var/local/a-nas-repository/dists/dev/InRelease
check "the check offers the next release, ready to install from the push" \
  test "$(jq -r '"\(.phase)|\(.candidate)|\(.current)|\(.downloadBytes)"' <<<"$state")" = "ready|$next|$version|0"

# Put a request after the service has already run its last request read,
# while systemd still considers that invocation to be starting.
update_dropin=/run/systemd/system/anas-update.service.d
install -d "$update_dropin"
cat >"$update_dropin/system-test-handoff.conf" <<'EOF'
[Service]
ExecStartPost=/bin/sh -c 'if [ ! -e /run/anas-update-test-finishing ]; then touch /run/anas-update-test-finishing; timeout 15 /bin/sh -c "until [ -e /run/anas-update-test-release ]; do sleep 0.1; done"; fi'
EOF
systemctl daemon-reload
systemctl start --no-block anas-update.service
for _ in $(seq 1 100); do
  if [[ -e /run/anas-update-test-finishing ]]; then break; fi
  sleep 0.1
done
check "the update is between its last request read and unit exit" test -e /run/anas-update-test-finishing
handoff_checked_at=$(jq -r .checkedAt /var/lib/a-nas-update/state.json)
printf '{"kind":"check","by":"owner"}\n' >/var/lib/a-nas-update/.system-test-request
mv -f /var/lib/a-nas-update/.system-test-request /var/lib/a-nas-update/request.json
touch /run/anas-update-test-release
for _ in $(seq 1 100); do
  state=$(update_state 2>/dev/null || true)
  if [[ ! -e /var/lib/a-nas-update/request.json ]] &&
    jq -e --arg before "$handoff_checked_at" '.checkedAt != $before and (.running | not)' <<<"$state" >/dev/null; then
    break
  fi
  sleep 0.2
done
check "the request watcher starts a new run for the late request" \
  test -n "$state" -a "$(jq -r .checkedAt <<<"$state")" != "$handoff_checked_at" -a ! -e /var/lib/a-nas-update/request.json
rm -f "$update_dropin/system-test-handoff.conf" /run/anas-update-test-finishing /run/anas-update-test-release
systemctl daemon-reload

check "an administrator asks for the install" test "$(update_ask install)" = 202
check "a second request waits for the run in progress" test "$(update_ask check)" = 409
state=$(update_settled || true)
check "the update service installed the next release, which passed its check" \
  test "$(jq -r '"\(.phase)|\(.current)|\(.previous)|\(.records[0].kind)|\(.records[0].by)"' <<<"$state")" = \
  "up-to-date|$next|$version|updated|owner"
check "dpkg has the next release, with its database step" test "$(a_nas_version):$(probe_table)" = "$next:$((steps + 1)):1"
check "the updated release includes the matching installed hotspot package" \
  test "$(dpkg-query -W -f='${Version}' a-nas-hotspot-radio)" = "$next"
check "a-nas-check passes after the update" quiet a-nas-check
check "an administrator goes back to the version before" test "$(update_ask revert)" = 202
state=$(update_settled || true)
check "the update service went back, and the database with it" \
  test "$(jq -r '"\(.phase)|\(.current)|\(.previous // "")|\(.records[0].kind)"' <<<"$state"):$(a_nas_version):$(probe_table)" = \
  "up-to-date|$version||reverted:$version:$steps:0"
check "a-nas-check passes after going back" quiet a-nas-check
update_ask check >/dev/null
state=$(update_settled || true)
check "a check does not offer the release left behind again" \
  test "$(jq -r '"\(.phase)|\(.candidate // "")"' <<<"$state")" = "up-to-date|"

# A release whose check fails: on the next release anas-site.service refuses
# to start, which its postinst lets pass and a-nas-check reports. The state
# starts anew, as on a device that never ran an update, since the release
# just left is not offered again.
rm /var/lib/a-nas-update/state.json
cat >/usr/local/sbin/system-test-refuse-next <<EOF
#!/bin/sh
[ "\$(dpkg-query -W -f='\${Version}' a-nas)" != "$next" ]
EOF
chmod 0755 /usr/local/sbin/system-test-refuse-next
install -d /etc/systemd/system/anas-site.service.d
printf '[Service]\nExecStartPre=+/usr/local/sbin/system-test-refuse-next\n' >/etc/systemd/system/anas-site.service.d/system-test.conf
systemctl daemon-reload
update_ask check >/dev/null
update_settled >/dev/null || true
check "an administrator installs a release whose check fails" test "$(update_ask install)" = 202
state=$(update_settled || true)
check "the update service rolled back when the check failed" \
  test "$(jq -r '"\(.phase)|\(.current)|\(.problem.code)|\(.records[0].kind)|\(.records[0].version)"' <<<"$state")" = \
  "rolled-back|$version|check|rolled-back|$next"
check "automatic rollback restores the installed hotspot package" \
  test "$(dpkg-query -W -f='${Version}' a-nas-hotspot-radio)" = "$version"
check "the rollback says which check failed" grep -q anas-site.service <<<"$(jq -r '.problem.detail' <<<"$state")"
check "dpkg is back on this release, and the database with it" test "$(a_nas_version):$(probe_table)" = "$version:$steps:0"
check "a-nas-check passes after the rollback" quiet a-nas-check
update_ask check >/dev/null
state=$(update_settled || true)
check "a check does not offer the release rolled back again, and the rollback stays on the page" \
  test "$(jq -r '"\(.phase)|\(.candidate // "")|\(.problem.code)"' <<<"$state")" = "rolled-back||check"
rm -r /etc/systemd/system/anas-site.service.d /usr/local/sbin/system-test-refuse-next
systemctl daemon-reload

# An install whose run is killed while dpkg works, as a power cut stops it.
# The next run, here the one the timer starts after boot, finishes it, goes
# back, or, when dpkg had not yet changed what it records of any package,
# offers it again; either way dpkg is whole and the check passes.
rm /var/lib/a-nas-update/state.json
update_ask check >/dev/null
update_settled >/dev/null || true
package_inventory() { dpkg-query -W -f='${binary:Package} ${db:Status-Status} ${Version}\n'; }
before_cut=$(package_inventory)
check "an administrator asks for an install that will be cut short" test "$(update_ask install)" = 202
caught=false
for _ in $(seq 1 1200); do
  # Apt also runs dpkg for read-only queries, including before the updater
  # records the install. Interrupt an actual unpack, not a preflight check.
  if jq -e '.phase == "installing"' /var/lib/a-nas-update/state.json >/dev/null 2>&1 &&
    pgrep -a -x dpkg | grep -Eq ' --unpack( |$)'; then
    systemctl kill --signal=KILL anas-update.service
    caught=true
    break
  fi
  sleep 0.05
done
check "the test stopped the install while dpkg worked" test "$caught" = true
for _ in $(seq 1 100); do systemctl is-active --quiet anas-update.service || break; sleep 0.1; done
check "the run cut short left the install in progress" \
  test "$(jq -r .phase /var/lib/a-nas-update/state.json 2>/dev/null)" = installing
systemctl start --no-block anas-update.service
state=$(update_settled || true)
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
finished_or_back() {
  local got after_cut
  got=$(jq -r '"\(.phase)|\(.current)|\(.records[0].kind)"' <<<"$state")
  echo "settled as $got" >>"$hidden"
  if [[ "$got" == "ready|$version|failed" ]]; then
    # Offering the install again is safe only when even its dependencies are unchanged.
    after_cut=$(package_inventory) && [[ -n "$before_cut" && "$after_cut" == "$before_cut" ]]
  else
    [[ "$got" == "up-to-date|$next|updated" || "$got" == "rolled-back|$version|rolled-back" ]]
  fi
}
check "the next run finished the install, went back, or offers it again" finished_or_back
# shellcheck disable=SC2317,SC2329 # invoked through check
clean_dpkg() { dpkg --audit >"$hidden" 2>&1 && test ! -s "$hidden"; }
check "dpkg has nothing left half done" clean_dpkg
check "a-nas-check passes after the run that finished the install" quiet a-nas-check
check "the activity log has the administrator's requests and the update's outcomes" \
  update_logged system.update.install system.update.revert system.update.result.updated \
  system.update.result.reverted system.update.result.rolled-back
check "members see none of it in their activity" \
  test "$(curl -fsS -b /tmp/alice-update.jar "$api/api/v1/activity?category=system" | jq '.items | length')" = 0
# The rest of the run is on this release, from the repository it began with.
umount "$staging"
if [[ "$(a_nas_version)" != "$version" ]]; then
  check "apt returns to this release after the update service's runs" reinstall update-end "$version"
fi
