# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${data?}" "${hidden?}" "${ip?}" "${version?}" "${unix_connect?}"
: "${owner_id?}" "${owner_private?}" "${owner_password?}" "${owner_csrf?}"
: "${alice_id?}" "${alice_private?}" "${alice_password?}" "${alice_csrf?}" "${shared?}"

# --- Web: every operation runs as the signed-in user.
printf 'owner %s\n' "$(secret)" > /tmp/owner.txt
printf 'alice %s\n' "$(secret)" > /tmp/alice.txt
printf 'shared %s\n' "$(secret)" > /tmp/shared.txt
owner_file=$(upload /tmp/owner.jar "$owner_csrf" "$owner_private" /tmp/owner.txt owner.txt || true)
check "Web upload works for the administrator" test -n "$owner_file" -a "$owner_file" != null
check "Web upload is owned by the administrator's UID" \
  test "$(owner_uid "$data/spaces/private/owner/owner.txt")" = "$owner_id"
alice_file=$(upload /tmp/alice.jar "$alice_csrf" "$alice_private" /tmp/alice.txt alice.txt || true)
check "Web upload is owned by the member's UID" \
  test "$(owner_uid "$data/spaces/private/alice/alice.txt")" = "$alice_id"
check "Web download returns the uploaded bytes" \
  cmp -s /tmp/alice.txt <(curl -fsS -b /tmp/alice.jar "$api/api/v1/files/$alice_file/content")
# The unit a process runs in: its cgroup's last part. The container's systemd
# may sit below the host's cgroup root, so only the end is fixed.
scope_of() { sed -n 's|^0::.*/||p' "/proc/$1/cgroup"; }
alice_worker=$(pgrep -u "$alice_id" -f 'anas-host-agent file-worker' | head -n 1 || true)
check "the member's file worker runs in a scope of its own, not the Host Agent's" \
  grep -Eqx 'anas-files-alice-[0-9]+\.scope' <<<"$(scope_of "$alice_worker" 2>/dev/null)"
check "member cannot list the administrator's private space" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/spaces/$owner_private/entries")" != 200
check "member cannot download the administrator's file" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/files/$owner_file/content")" != 200
check "administrator cannot list the member's private space" \
  test "$(status_of -b /tmp/owner.jar "$api/api/v1/spaces/$alice_private/entries")" != 200
shared_file=$(upload /tmp/alice.jar "$alice_csrf" "$shared" /tmp/shared.txt shared.txt || true)
check "Shared upload is owned by the member's UID" test "$(owner_uid "$data/spaces/shared/shared.txt")" = "$alice_id"
check "administrator reads the member's Shared file" \
  cmp -s /tmp/shared.txt <(curl -fsS -b /tmp/owner.jar "$api/api/v1/files/$shared_file/content")

# --- Member sharing crosses the product bridge, independent service and broker.
shares_ready() {
  for _ in $(seq 1 100); do
    curl -fsS -b /tmp/owner.jar "$api/api/v1/shares" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  return 1
}
sharing_smoke() {
  python3 /src/scripts/smoke-member-sharing.py "$api" /tmp/owner.jar /tmp/alice.jar \
    "$owner_csrf" "$alice_csrf" "$owner_file" "$alice_private" "${1:-initial}" && return 0
  journalctl -b -u anas-shares -u anas-api --no-pager -n 100 || true
  return 1
}
check "member sharing works through production service sandboxes" sharing_smoke
# --- Docker and Caddy (ADR 0015): apt installed them from A-NAS's repository
# as a-nas-host depends on them, at the versions deploy/upstream/packages.json
# pins. Docker waits for the address pool the App Center's runbook gives it
# (ADR 0013), then the container agent reaches it.
upstream_pinned() {
  local name pinned lock=${1:-/src/deploy/upstream/packages.json}
  while read -r name pinned; do
    [[ "$(dpkg-query -W -f='${Version}' "$name" 2>>"$hidden")" == "$pinned" ]] || { echo "$name is not $pinned" >>"$hidden"; return 1; }
  done < <(jq -r '.packages[] | "\(.name) \(.version)"' "$lock")
}
check "apt installed Docker and Caddy as A-NAS's repository pins them" upstream_pinned
check "a standard install leaves the hotspot radio package optional" \
  test "$(dpkg-query -W -f='${db:Status-Status}' a-nas-hotspot-radio 2>/dev/null || true)" != installed
check "apt installs the hotspot radio package using only the signed A-NAS repository" \
  quiet apt-get -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/a-nas.sources -o Dir::Etc::sourceparts=- \
  install -y --no-install-recommends --no-remove "a-nas-hotspot-radio=$version"
check "the hotspot radio package installs the pinned Debian dependencies" \
  upstream_pinned /src/deploy/upstream/hotspot-radio-amd64.json
check "the hotspot radio package supplies the MT7612U firmware and iw" \
  bash -c 'test -r /usr/lib/firmware/mt7662.bin && test -r /usr/lib/firmware/mt7662_rom_patch.bin && iw --version'
hotspot="$api/api/v1/network/phone-hotspot"
check "the packaged phone hotspot starts off" \
  test "$(curl -fsS -b /tmp/owner.jar "$hotspot" | jq -r .state)" = off
check "a household member cannot read the phone hotspot" \
  test "$(status_of -b /tmp/alice.jar "$hotspot")" = 403
check "the administrator can save hotspot settings for the next start" \
  jq -e '.ssid == "Guest Wi-Fi" and .passwordConfigured and .portal and (has("password") | not)' \
  <<<"$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
    -X PUT -d '{"ssid":"Guest Wi-Fi","password":"test-fixture-only","portal":true}' "$hotspot/settings")"
check "the settings survive a fresh request while the hotspot is still off" \
  jq -e '.state == "off" and .settings.ssid == "Guest Wi-Fi" and (has("connection") | not)' \
  <<<"$(curl -fsS -b /tmp/owner.jar "$hotspot")"
check "the hotspot settings file belongs to root alone" \
  test "$(stat -c '%a:%u' /var/lib/a-nas-host/phone-hotspot.json)" = 600:0
hotspot_routes=$(ip -4 route show default)
check "the administrator can request the packaged hotspot" \
  quiet curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -X PUT -d '{"enabled":true}' "$hotspot"
for _ in $(seq 1 50); do
  [[ "$(systemctl show -p ActiveState --value anas-phone-hotspot.service)" != failed ]] || break
  sleep 0.2
done
check "the packaged hotspot reports missing hardware without connection details" \
  jq -e '.state == "failed" and (.reason == "no_wired_uplink" or .reason == "no_idle_radio") and (has("connection") | not)' \
  <<<"$(curl -fsS -b /tmp/owner.jar "$hotspot")"
check "a failed hotspot start preserves the host default route" test "$(ip -4 route show default)" = "$hotspot_routes"
check "a failed hotspot start leaves no hotspot filter table" \
  bash -c '! nft list tables | grep -Fxq "table inet anas_phone_hotspot"'
check "the hotspot HTTPS proxy isolates wired routes and survives a host ruleset reload" \
  quiet env ANAS_PHONE_HOTSPOT_NETWORK_TEST=1 PYTHONDONTWRITEBYTECODE=1 unshare --net \
  python3 -m unittest discover -s /src/deploy/network
check "the administrator can stop the packaged hotspot after a failed start" \
  quiet curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -X PUT -d '{"enabled":false}' "$hotspot"
check "Docker waits for its address pool" \
  bash -c '! systemctl is-active --quiet docker.service docker.socket && ! ip link show docker0 >/dev/null 2>&1'
systemctl start docker.socket docker.service >>"$hidden" 2>&1 || true
check "Docker does not start on request before it has its address pool" \
  bash -c '! systemctl is-active --quiet docker.service docker.socket'
install -d /etc/docker
for config in '{}' '{"log-driver":"json-file"}' '{"bip":"10.96.127.1/24"}' \
  '{"default-address-pools":[{"base":"10.96.64.0/19","size":24}]}' \
  '{"bip":"10.96.127.1/24","default-address-pools":[]}' '{'; do
  printf '%s\n' "$config" >/etc/docker/daemon.json
  systemctl reset-failed docker.socket docker.service
  systemctl start docker.socket docker.service >>"$hidden" 2>&1 || true
  check "Docker refuses incomplete or malformed address-pool config: $config" \
    bash -c '! systemctl is-active --quiet docker.service docker.socket && ! ip link show docker0 >/dev/null 2>&1'
done
systemctl reset-failed docker.socket docker.service
printf '{"bip": "10.96.127.1/24", "default-address-pools": [{"base": "10.96.64.0/19", "size": 24}]}\n' >/etc/docker/daemon.json
check "Docker accepts the runbook's address pool" quiet dockerd --validate --config-file /etc/docker/daemon.json
systemctl start docker.socket docker.service >>"$hidden" 2>&1 || true
check "Docker starts with its address pool" systemctl is-active --quiet docker.service
check "Docker allocates networks from the pool alone" \
  test "$(docker info --format '{{json .DefaultAddressPools}}' 2>>"$hidden")" = '[{"Base":"10.96.64.0/19","Size":24}]'
check "Docker's bridge has the runbook's address" \
  test "$(ip -4 -o addr show dev docker0 2>>"$hidden" | awk '{print $4}')" = 10.96.127.1/24
systemctl start anas-container-agent.service >>"$hidden" 2>&1 || true
# The engine's version, as docker-ce's Debian version 5:29.9.3-1~debian.13~trixie carries it.
docker_engine=$(jq -r '.packages[] | select(.name == "docker-ce") | .version' /src/deploy/upstream/packages.json |
  sed -e 's/^[0-9]*://' -e 's/-[^-]*$//')
agent_snapshot() {
  for _ in $(seq 1 50); do
    setpriv --reuid=a-nas --regid=a-nas --init-groups curl -fsS --unix-socket /run/a-nas-container/agent.sock \
      http://agent/v1/snapshot 2>>"$hidden" | jq -e --arg version "$docker_engine" '.engine.version == $version' >/dev/null && return 0
    sleep 0.2
  done
  return 1
}
check "the container agent gives the Product Service the pinned Docker engine" agent_snapshot
# The rest of the test runs as the packages leave a machine whose
# administrator has not turned the App Center on.
systemctl stop anas-container-agent.service docker.socket docker.service >>"$hidden" 2>&1 || true
rm -f /etc/docker/daemon.json
ip link delete docker0 2>/dev/null || true
# --- LAN Web entry (ADR 0012): plain HTTP through Caddy on the LAN address.
lan=http://$ip
lasting_login() { # URL USER PASSWORD JAR -> the session JSON of a login that asks to last
  curl -fsS -c "$4" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$2\",\"password\":\"$3\",\"localConsole\":true}" "$1/api/v1/session"
}
check "Caddy serves the LAN entry" systemctl is-active --quiet caddy
check "anas-site.service replaced Caddy's own configuration" grep -Fqx '# Managed by A-NAS.' /etc/caddy/Caddyfile
check "LAN entry reaches the Product Service" test "$(curl -fsS "$lan/healthz" | jq -r .status)" = ok
desktop_script=$(curl -fsS "$lan/" | sed -n 's|.*src="\(/assets/[^"]*\.js\)".*|\1|p' | sed -n 1p)
check "the LAN entry compresses the desktop's code" \
  test "$(curl -fsS -o /dev/null -H 'Accept-Encoding: gzip' -w '%header{content-encoding}' "$lan$desktop_script")" = gzip
check "local console login lasts until sign-out" \
  test "$(lasting_login "$api" alice "$alice_password" /tmp/console.jar | jq -r .expiresAt)" = 9999-12-31T23:59:59Z
lan_session=$(lasting_login "$lan" alice "$alice_password" /tmp/lan.jar || true)
lan_expiry=$(jq -r .expiresAt <<<"$lan_session" 2>/dev/null || true)
lan_csrf=$(jq -r .csrfToken <<<"$lan_session" 2>/dev/null || true)
check "LAN login is an ordinary session even when it asks to last" \
  test -n "$lan_expiry" -a "$lan_expiry" != null -a "$lan_expiry" != 9999-12-31T23:59:59Z
printf 'lan %s\n' "$(secret)" > /tmp/lan.txt
curl -fsS -o /dev/null -b /tmp/lan.jar -H "X-CSRF-Token: $lan_csrf" \
  -F "file=@/tmp/lan.txt;filename=lan.txt" "$lan/api/v1/spaces/$alice_private/uploads" || true
check "LAN upload is owned by the member's UID" test "$(owner_uid "$data/spaces/private/alice/lan.txt" 2>/dev/null)" = "$alice_id"
# Installed apps get the session cookie too (issue #161): it works only from
# the client that signed in, and only the desktop may frame its pages.
check "a LAN session is refused from another client" test "$(status_of -b /tmp/lan.jar "$api/api/v1/session")" = 401
check "the local console session is refused through the LAN entry" test "$(status_of -b /tmp/console.jar "$lan/api/v1/session")" = 401
check "the desktop cannot be framed through the LAN entry" \
  bash -c "curl -fsS -D - -o /dev/null '$lan/' | tr -d '\r' | grep -qix 'x-frame-options: deny'"

# --- Resumable uploads (ADR 0019): tus parts land in the member's own temporary.
tus_meta() { # KEY VALUE ... -> Upload-Metadata
  local pairs=()
  while [ $# -gt 1 ]; do pairs+=("$1 $(printf '%s' "$2" | base64 -w0)"); shift 2; done
  local IFS=,
  printf '%s' "${pairs[*]}"
}
header_of() { tr -d '\r' | sed -n "s/^$1: //Ip"; }
head -c 3000000 /dev/urandom > /tmp/resumable.bin
tus_location=$(curl -fsS -D - -o /dev/null -b /tmp/lan.jar -H "X-CSRF-Token: $lan_csrf" -H 'Tus-Resumable: 1.0.0' \
  -H 'Upload-Length: 3000000' -H "Upload-Metadata: $(tus_meta filename resumable.bin spaceId "$alice_private" relativePath 续传/2026)" \
  -X POST "$lan/api/v1/uploads" | header_of Location) || tus_location=
check "LAN upload address points back at the LAN entry" grep -q "^$lan/api/v1/uploads/" <<<"$tus_location"
# shellcheck disable=SC2317,SC2329 # invoked through check
tus_part() { # OFFSET COUNT
  local receipt
  receipt=$(head -c "$(($1 + $2))" /tmp/resumable.bin | tail -c "$2" |
    curl -fsS -o /dev/null -w '%{http_code} %header{upload-offset}' -b /tmp/lan.jar -H "X-CSRF-Token: $lan_csrf" \
      -H 'Tus-Resumable: 1.0.0' -H "Upload-Offset: $1" -H 'Content-Type: application/offset+octet-stream' --data-binary @- -X PATCH "$tus_location") || return 1
  [[ $receipt == "204 $(($1 + $2))" ]]
}
check "the first upload part is acknowledged at byte 1000000" tus_part 0 1000000
resumed_dir="$data/spaces/private/alice/续传/2026"
temporary=$(find "$resumed_dir" -maxdepth 1 -name '.a-nas-upload-*' 2>/dev/null | head -n 1)
check "an unfinished upload is a hidden temporary owned by the member" \
  test -n "$temporary" -a "$(owner_uid "$temporary" 2>/dev/null)" = "$alice_id"
check "the NAS reports where the upload stopped" \
  test "$(curl -fsS -I -b /tmp/lan.jar -H 'Tus-Resumable: 1.0.0' "$tus_location" | header_of Upload-Offset)" = 1000000
check "the last upload part is acknowledged at byte 3000000" tus_part 1000000 2000000
check "the resumed upload saves the whole file" cmp -s /tmp/resumable.bin "$resumed_dir/resumable.bin"
check "the saved upload is owned by the member's UID" test "$(owner_uid "$resumed_dir/resumable.bin" 2>/dev/null)" = "$alice_id"
check "a saved upload leaves no temporary" test -z "$(find "$resumed_dir" -name '.a-nas-upload-*' 2>/dev/null)"
check "member cannot start an upload into the administrator's private space" \
  test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Tus-Resumable: 1.0.0' -H 'Upload-Length: 1' \
    -H "Upload-Metadata: $(tus_meta filename x.bin spaceId "$owner_private")" -X POST "$api/api/v1/uploads")" = 403
download_url=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
  -d "{\"entryIds\":[\"$alice_file\"]}" "$api/api/v1/transfers/downloads" | jq -r .contentUrl || true)
check "a followed download returns the uploaded bytes" cmp -s /tmp/alice.txt <(curl -fsS -b /tmp/alice.jar "$api$download_url")

# --- Logs (ADR 0020): sign-ins are recorded with how the client connected,
# and the Host Agent reads A-NAS service logs from the journal under its
# production unit.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
signed_in_from() { # VIA ADDRESS: the administrator sees alice's sign-in from there
  curl -fsS -b /tmp/owner.jar "$api/api/v1/activity?category=session&q=alice" | jq -e --arg via "$1" --arg address "$2" \
    'any(.items[]; .action == "session.signed_in" and .actor.username == "alice"
      and (.detail | fromjson | .via == $via and (.address // "") == $address))' >/dev/null
}
check "the activity log records the LAN sign-in with the client's address" signed_in_from lan "$ip"
check "the activity log records the local console sign-in" signed_in_from local-console ""
check "a member's activity holds only the member's own events" \
  test "$(curl -fsS -b /tmp/alice.jar "$api/api/v1/activity?limit=200" | jq '[.items[] | select(.actor.username == "owner" and .subject.username != "alice")] | length')" = 0
check "administrators read the Product Service's log through the Host Agent" \
  bash -c "curl -fsS -b /tmp/owner.jar '$api/api/v1/system-logs?service=api&q=A-NAS%20API%20listening' |
    jq -e '.dataSource == \"live\" and any(.items[]; .message == \"A-NAS API listening\" and .level == \"info\")' >/dev/null"
read_log_with_cursor() {
  local cursor
  cursor=$(curl -fsS -b /tmp/owner.jar "$api/api/v1/system-logs?service=api&limit=1" | jq -er '.items[0].cursor') || return 1
  # journalctl rejects --since together with --after-cursor in either direction.
  curl -fsSG -b /tmp/owner.jar "$api/api/v1/system-logs?service=api" \
    --data-urlencode "$1=$cursor" --data-urlencode "since=2020-01-01T00:00:00Z" | jq -e '.items | type == "array"' >/dev/null
}
check "system log history accepts a cursor and a time range" read_log_with_cursor before
check "live system logs accept a cursor and a time range" read_log_with_cursor after
check "systemd's own lines about a unit are included" \
  bash -c "curl -fsS -b /tmp/owner.jar '$api/api/v1/system-logs?service=host-agent&q=Started' | jq -e '.items | length > 0' >/dev/null"
check "members cannot read system logs" test "$(status_of -b /tmp/alice.jar "$api/api/v1/system-logs")" = 403
check "a unit outside the allowlist is refused" test "$(status_of -b /tmp/owner.jar "$api/api/v1/system-logs?service=ssh")" = 400

# --- Settings → 终端: off until the device's operator turns it on, then a
# shell that the File Broker starts as the administrator inside the Host
# Agent's sandbox, reached through the LAN entry.
cat > /tmp/terminal-session.py <<'PY'
# URL JAR INPUT: types INPUT into a terminal session, prints what the shell
# wrote without escape sequences, then "close CODE REASON". A minimal RFC 6455
# client: Debian's Python has none in its standard library.
import base64, os, re, socket, struct, sys, urllib.parse
url, jar, typed = sys.argv[1], sys.argv[2], sys.argv[3]
target = urllib.parse.urlsplit(url)
cookies = []
for line in open(jar):
    line = line.removeprefix("#HttpOnly_")
    fields = line.rstrip("\n").split("\t")
    if not line.startswith("#") and len(fields) == 7:
        cookies.append(f"{fields[5]}={fields[6]}")
conn = socket.create_connection((target.hostname, target.port or 80), timeout=30)
conn.sendall((f"GET {target.path} HTTP/1.1\r\nHost: {target.netloc}\r\nOrigin: http://{target.netloc}\r\n"
              "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
              f"Sec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n"
              f"Cookie: {'; '.join(cookies)}\r\n\r\n").encode())
reader = conn.makefile("rb")
status = reader.readline().decode().strip()
if " 101 " not in f"{status} ":
    sys.exit(f"handshake refused: {status}")
while reader.readline() not in (b"\r\n", b""):
    pass
def send(opcode, payload):
    mask = os.urandom(4)
    size = len(payload)
    length = bytes([0x80 | size]) if size < 126 else bytes([0x80 | 126]) + struct.pack(">H", size)
    conn.sendall(bytes([0x80 | opcode]) + length + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
send(1, b'{"type":"resize","cols":120,"rows":30}')
send(2, typed.encode())
output = bytearray()
while len(head := reader.read(2)) == 2:
    opcode, size = head[0] & 0x0F, head[1] & 0x7F
    if size == 126:
        size = struct.unpack(">H", reader.read(2))[0]
    elif size == 127:
        size = struct.unpack(">Q", reader.read(8))[0]
    payload = reader.read(size)
    if opcode in (0, 2):
        output += payload
    elif opcode == 9:
        send(10, payload)
    elif opcode == 8:
        code = struct.unpack(">H", payload[:2])[0] if len(payload) >= 2 else 1005
        # Bash marks each command it runs with bracketed-paste switches.
        text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07", "", output.decode(errors="replace"))
        sys.stdout.write(text.replace("\r", ""))
        print(f"\nclose {code} {payload[2:].decode()}")
        sys.exit(0)
sys.exit("connection ended without a close frame")
PY
# terminal URL JAR INPUT
terminal() { timeout 60 python3 /tmp/terminal-session.py "$1/api/v1/terminal/session" "$2" "$3"; }
# terminal_refused URL JAR: the server answers the session's WebSocket handshake with 403;
# a client that crashes or cannot connect is not a refusal (#423).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
terminal_refused() {
  local out
  if out=$(terminal "$1" "$2" 'exit 0' 2>&1); then
    printf '%s\n(a session opened)\n' "$out" >>"$hidden"
    return 1
  fi
  printf '%s\n' "$out" >>"$hidden"
  [[ $out == *'handshake refused: HTTP/1.1 403'* ]]
}
check "the terminal is off on a new device" \
  test "$(curl -fsS -b /tmp/owner.jar "$api/api/v1/terminal" | jq -r .enabled)" = false
check "a disabled terminal refuses sessions" terminal_refused "$api" /tmp/owner.jar
# The runbook step that turns it on.
printf 'ANAS_TERMINAL=enabled\n' >> /etc/a-nas/site.conf
check "a-nas-site applies site.conf" site_apply terminal-on
check "sharing recovers after the Product Service restarts" shares_ready
check "sharing can create, save and revoke after the Product Service restarts" \
  sharing_smoke after-api-restart
check "the operator turns the terminal on" \
  test "$(curl -fsS -b /tmp/owner.jar "$api/api/v1/terminal" | jq -r .enabled)" = true
check "members cannot use the terminal" test "$(status_of -b /tmp/alice.jar "$api/api/v1/terminal")" = 403
curl -fsS -o /dev/null -c /tmp/owner-lan.jar -H 'Content-Type: application/json' \
  -d "{\"username\":\"owner\",\"password\":\"$owner_password\"}" "$lan/api/v1/session" || true
shell_output=$(terminal "$lan" /tmp/owner-lan.jar $'echo "uid:$(id -u)"\necho "cwd:$PWD"\nls '"$data"$'/spaces/private/alice >/dev/null 2>&1; echo "other:$?"\nexit 7\n' || true)
check "a LAN shell runs as the administrator's own UID" grep -qx "uid:$owner_id" <<<"$shell_output"
check "the shell starts in the administrator's private space" grep -qx "cwd:$data/spaces/private/owner" <<<"$shell_output"
check "the shell cannot list a member's private space" grep -qx 'other:[1-9][0-9]*' <<<"$shell_output"
check "the shell's exit code reaches the browser" grep -qx 'close 1000 exit 7' <<<"$shell_output"
check "the local console reaches the terminal too" \
  grep -qx 'close 1000 exit 0' <<<"$(terminal "$api" /tmp/owner.jar $'exit 0\n' || true)"
check "a member's session gets no shell" terminal_refused "$lan" /tmp/lan.jar
# The shell runs in a scope of its own, so what it logs is not the Host
# Agent's, even under its name (issue #166).
forged_at=$(journal_mark)
scope_output=$(terminal "$lan" /tmp/owner-lan.jar $'echo "cgroup:$(cat /proc/self/cgroup)"\nlogger -t anas-host-agent "forged by a terminal"\nunshare --user true 2>/dev/null; echo "unshare:$?"\nexit 0\n' || true)
check "the shell runs in a scope of its own" grep -Eqx 'cgroup:0::/(.*/)?anas-terminal-owner-[0-9]+\.scope' <<<"$scope_output"
check "the shell cannot create namespaces" grep -qx 'unshare:[1-9][0-9]*' <<<"$scope_output"
check "what a shell logs reaches the journal" journal_wait 4 "$forged_at" 'forged by a terminal' -t anas-host-agent
check "but not as the Host Agent's" journal_lacks anas-host-agent "$forged_at" 'forged by a terminal'
check "nor in the Host Agent's log in Settings" \
  test "$(curl -fsS -b /tmp/owner.jar "$api/api/v1/system-logs?service=host-agent&q=forged" | jq '.items | length')" = 0

# --- VideoCut (ADR 0038): its own identity and store, and off until
# ANAS_VIDEOCUT_ENABLED turns it on: then the Product Service forwards
# /api/v1/videocut and the VideoCut service confirms the session itself.
check "VideoCut store belongs to the VideoCut service alone" \
  test "$(stat -c '%a %U' "$data/videocut")" = "700 a-nas-videocut"
check "Product Service account cannot list the VideoCut store" denied a-nas ls "$data/videocut"
check "the VideoCut socket is the service's, for the Product Service's group" \
  test "$(stat -c '%a %U:%G' /run/a-nas-videocut/videocut.sock):$(stat -c '%a %G' /run/a-nas-videocut)" = "660 a-nas-videocut:a-nas-videocut:750 a-nas-videocut"
check "VideoCut is not served while its switch is off" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/videocut"):$(status_of -b /tmp/alice.jar "$api/api/v1/videocut/projects")" = 404:404
printf 'Environment=ANAS_VIDEOCUT_ENABLED=1\n' >> /etc/systemd/system/anas-api.service.d/system-test.conf
systemctl daemon-reload
systemctl restart anas-api
wait_for_api "$api" 50 "after enabling VideoCut"
check "with its switch on the desktop is told VideoCut is there" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/videocut")" = 204
check "a member reads her VideoCut notices through the VideoCut service" \
  test "$(curl -fsS -b /tmp/alice.jar "$api/api/v1/videocut/notices" | jq -c .)" = '{"items":[]}'
check "without a session VideoCut answers 401" test "$(status_of "$api/api/v1/videocut/notices")" = 401
# Venus's projects (#771): a member's list ends with the sample every member has.
check "Venus lists a member's projects, the sample last" \
  test "$(curl -s -b /tmp/alice.jar "$api/api/v1/videocut/projects" | jq -r '.items[-1].id')" = sample
cat > /usr/local/lib/anas-videocut-probe.py <<'PY'
import socket, sys
leaks = []
for family, kind in ((socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM), (socket.AF_NETLINK, socket.SOCK_DGRAM)):
    try:
        socket.socket(family, kind).close()
        leaks.append(f"opened a {family.name} socket")
    except OSError:
        pass
print("; ".join(leaks) or "contained")
sys.exit(1 if leaks else 0)
PY
sed -e 's|^ExecStart=.*|ExecStart=/usr/bin/python3 /usr/local/lib/anas-videocut-probe.py|' \
  -e 's|^Type=.*|Type=oneshot|' -e '/^Restart/d' -e '/^RuntimeDirectory/d' \
  /usr/lib/systemd/system/anas-videocut.service > /etc/systemd/system/anas-videocut-probe.service
systemctl daemon-reload
check "the probe opens network sockets outside the VideoCut service's sandbox" finds /usr/local/lib/anas-videocut-probe.py 'opened a AF_INET socket'
check "the VideoCut service's sandbox opens no network socket" systemctl start anas-videocut-probe.service
rm /etc/systemd/system/anas-videocut-probe.service
systemctl daemon-reload

# --- Shared workspace (ADR 0040): its own identity and store, off the
# network. The Product Service forwards /api/v1/workspace with the session
# and /api/v1/workspace/mcp with a member's agent token; the workspace service
# confirms either with the Host Agent itself.
check "workspace store belongs to the workspace service alone" \
  test "$(stat -c '%a %U' "$data/workspace")" = "700 a-nas-workspace"
check "Product Service account cannot list the workspace store" denied a-nas ls "$data/workspace"
check "the workspace socket is the service's, for the Product Service's group" \
  test "$(stat -c '%a %U:%G' /run/a-nas-workspace/workspace.sock):$(stat -c '%a %G' /run/a-nas-workspace)" = "660 a-nas-workspace:a-nas-workspace:750 a-nas-workspace"
check "its session lookup, which also resolves agent tokens, is for the workspace account's group" \
  test "$(stat -c '%a %U:%G' /run/a-nas-workspace-sessions)" = "750 root:a-nas-workspace"
check "the photo service cannot ask it about agent tokens" \
  denied a-nas-photos python3 -c "$unix_connect" /run/a-nas-workspace-sessions/workspace.sock
check "without a session the workspace answers 401" test "$(status_of "$api/api/v1/workspace/pages")" = 401
check "the administrator may use the workspace" \
  test "$(curl -fsS -b /tmp/owner.jar "$api/api/v1/workspace" | jq -r .admin)" = true
check "a member the administrator has not added is not shown it" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/workspace"):$(status_of -b /tmp/alice.jar "$api/api/v1/workspace/pages")" = 404:403
printf '<!doctype html>\n<html><head><title>System test PRD</title></head>\n<body><button>Order</button></body></html>\n' >/tmp/prd.html
workspace_page=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: text/html' \
  --data-binary @/tmp/prd.html "$api/api/v1/workspace/pages?name=prd.html" | jq -r .id || true)
check "the administrator uploads a page" test -n "$workspace_page" -a "$workspace_page" != null
check "the page is served in a sandbox of its own with no network" bash -c "curl -fsS -D - -o /dev/null -b /tmp/owner.jar \
  '$api/api/v1/workspace/pages/$workspace_page/versions/1/view' | grep -qi '^content-security-policy: sandbox allow-scripts; default-src .none.'"
curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d '{"name":"system test","kind":"claude-code"}' "$api/api/v1/session/agent-tokens" | jq -r .token >/tmp/workspace-token || true
check "the administrator connects an agent" grep -Eqx 'anas_ws_[0-9a-f]{64}' /tmp/workspace-token
# mcp BODY [CURL OPTION...]: a JSON-RPC request to the MCP endpoint as a
# member's agent sends it, with the token in /tmp/workspace-token.
mcp() {
  curl -sS -H "Authorization: Bearer $(cat /tmp/workspace-token)" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: 2025-06-18' "${@:2}" -d "$1" "$api/api/v1/workspace/mcp"
}
# workspace_tool NAME ARGUMENTS: the text of the tool's answer.
workspace_tool() {
  mcp "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" |
    jq -er '.result | select(.isError != true) | .content[0].text'
}
check "the agent lists the pages through the Product Service" grep -q 'System test PRD' <(workspace_tool workspace_list_pages '{}' || true)
workspace_tool workspace_edit_page "{\"page\":\"$workspace_page\",\"base_version\":1,\"note\":\"把按钮改成 Buy\",\"edits\":[{\"old_text\":\"<button>Order</button>\",\"new_text\":\"<button>Buy</button>\"}]}" >/dev/null || true
check "the agent's edit is a new version, saved by the administrator through it" \
  test "$(curl -fsS -b /tmp/owner.jar "$api/api/v1/workspace/pages/$workspace_page" | jq -r '.latest | "\(.version) \(.via.kind) \(.note)"')" = "2 claude-code 把按钮改成 Buy"
check "the new version holds the change" \
  grep -q '<button>Buy</button>' <(curl -fsS -b /tmp/owner.jar "$api/api/v1/workspace/pages/$workspace_page/versions/2/file" || true)
check "without a token the MCP endpoint answers 401 and asks for a Bearer token" \
  bash -c "curl -sS -D - -o /dev/null -H 'Content-Type: application/json' -d '{}' '$api/api/v1/workspace/mcp' | grep -qi '^www-authenticate: Bearer'"
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
mcp_status() { mcp '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' -o /dev/null -w '%{http_code}' "$@"; }
check "the MCP endpoint answers the agent" test "$(mcp_status)" = 200
check "a browser cannot use the MCP endpoint, even with a token" test "$(mcp_status -H "Origin: $api")" = 403
check "a session cookie does not open the MCP endpoint" test "$(status_of -b /tmp/owner.jar -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$api/api/v1/workspace/mcp")" = 401
check "an agent token does not open the desktop's routes" \
  test "$(status_of -H "Authorization: Bearer $(cat /tmp/workspace-token)" "$api/api/v1/workspace/pages")" = 401
sed -e 's|^ExecStart=.*|ExecStart=/usr/bin/python3 /usr/local/lib/anas-videocut-probe.py|' \
  -e 's|^Type=.*|Type=oneshot|' -e '/^Restart/d' -e '/^RuntimeDirectory/d' \
  /usr/lib/systemd/system/anas-workspace.service > /etc/systemd/system/anas-workspace-probe.service
systemctl daemon-reload
check "the workspace service's sandbox opens no network socket" systemctl start anas-workspace-probe.service
rm /etc/systemd/system/anas-workspace-probe.service
systemctl daemon-reload
