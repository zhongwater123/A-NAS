# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${data?}" "${writable_at?}" "${alice_csrf?}" "${owner_csrf?}"

# --- Photos: the photo service's own identity, the member's own library.
python3 - /tmp/photo.png <<'PY'
import struct, sys, zlib
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
rows = b"".join(b"\x00" + b"".join(bytes((x * 8, y * 8, 128)) for x in range(32)) for y in range(32))
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 2, 0, 0, 0))
png += chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
open(sys.argv[1], "wb").write(png)
PY
check "photo service becomes ready on its own" journal_wait 30 "$writable_at" 'photo service ready' -u anas-photos
library_of() { curl -fsS -b "$1" "$api/api/v1/photos/libraries" | jq -r --arg user "$2" '[.items[] | select(.kind == "private" and .ownerUserId == $user)][0].id'; }
alice_user=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/session" | jq -r .user.id || true)
alice_library=$(library_of /tmp/alice.jar "$alice_user" || true)
check "member uploads a photo" test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -F file=@/tmp/photo.png "$api/api/v1/photos/libraries/$alice_library/uploads")" = 201
check "administrator does not see the member's photo library" \
  test "$(library_of /tmp/owner.jar "$alice_user")" = null
check "photo store belongs to the photo service alone" \
  test "$(stat -c '%a %U' "$data/photos")" = "700 a-nas-photos"
check "Product Service account cannot list the photo store" denied a-nas ls "$data/photos"

# --- The montage center's project grants (ADR 0038): a socket systemd holds
# for the montage account alone, and the photo service checks the peer's UID.
cat > /usr/local/lib/photo-grants.py <<'PY'
import json, socket, struct, sys
conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
conn.connect("/run/a-nas-photos-grants/grants.sock")
body = json.dumps({"op": "list"}).encode()
conn.sendall(struct.pack(">I", len(body)) + body)
header = conn.recv(4)
if len(header) < 4:
    sys.exit("closed without an answer")
length = struct.unpack(">I", header)[0]
answer = b""
while len(answer) < length:
    chunk = conn.recv(length - len(answer))
    if not chunk:
        sys.exit("closed before the whole answer")
    answer += chunk
reply = json.loads(answer)
print(reply)
sys.exit(0 if reply.get("ok") else 1)
PY
check "the grant socket is the montage account's alone" \
  test "$(stat -c '%a %U' /run/a-nas-photos-grants/grants.sock):$(stat -c '%a %U' /run/a-nas-photos-grants)" = "600 a-nas-montage:755 root"
check "the photo service answers the montage account on it" \
  setpriv --reuid=a-nas-montage --regid=a-nas-montage --clear-groups python3 /usr/local/lib/photo-grants.py
check "the Product Service account cannot connect to it" denied a-nas python3 /usr/local/lib/photo-grants.py
check "the montage account cannot list the photo store" denied a-nas-montage ls "$data/photos"

# --- The compute worker is socket-activated with the production sandbox.
# The small test runtime has only system Python, so its fixture answers a
# fixed quality request and reports whether it can see the data volume or
# create an IP socket. Real-content runs exercise the production entrypoint.
# For the montage center's planning (ai/assistant-spike/system-test.sh) it
# also writes the two steps' briefs, as plan_brief does, with the data and
# schema of the eighth version's requests cut down to what the scripted VNAS
# reads, and turns the second step's answer back; any other request is
# refused, as the real Worker refuses what it cannot do.
if [[ "${ANAS_SYSTEM_TEST_AI:-}" != real ]]; then
  install -d /run/systemd/system/anas-montage-compute.service.d
  cat > /run/systemd/system/anas-montage-compute.service.d/system-test.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/bin/python3 /usr/local/lib/montage-compute-fixture.py
EOF
  cat > /usr/local/lib/montage-compute-fixture.py <<'PY'
import glob
import json
import os
import socket
from anas_ai import protocol

# The templates the montage center fills, as installed: a recut's (#596) carries a change.
INSTALLED = {os.path.basename(p)[:-3] for p in glob.glob("/usr/lib/a-nas/assistant/montage-prompts/plan-v*.md")}


def template(request):
    want = "plan-v3" if request.get("change") else "plan-v2"
    return want if want in INSTALLED else ""


def with_body(request, fds):
    """The request with the fields of its "body" array, a sealed file of JSON (internal/montagecompute)."""
    fields = {}
    for spec, fd in zip(request.get("arrays", []), fds):
        if spec.get("name") == "body":
            fields = json.loads(os.pread(fd, os.fstat(fd).st_size, 0) or b"{}")
        os.close(fd)
    return {**fields, **request}


def pick_brief(request):
    ids = [card["id"] for card in request["cards"]]
    parts = request["music"]["parts"]

    def part(slots):
        scene = {"type": "object", "required": ["query", "cards"], "properties": {
            "query": {"type": "string"},
            "cards": {"type": "array", "minItems": 1, "maxItems": 3, "items": {"type": "string", "enum": ids}}}}
        return {"type": "object", "required": ["name", "summary", "link", "scenes"], "properties": {
            "name": {"type": "string"}, "summary": {"type": "string"}, "link": {"type": "string"},
            "scenes": {"type": "array", "minItems": 1, "maxItems": slots, "items": scene}}}

    schema = {"type": "object", "required": ["design", "opening", "ending", "unmet", "parts"], "properties": {
        "design": {"type": "string"}, "opening": {"type": "string"}, "ending": {"type": "string"},
        "unmet": {"type": "array", "items": {"type": "string"}},
        "parts": {"type": "array", "minItems": len(parts), "maxItems": len(parts),
                  "prefixItems": [part(len(p["slots"])) for p in parts], "items": False}}}
    data = {"catalog": [f"{card['id']} | {card['answer']['summary']}" for card in request["cards"]],
            "partCount": len(parts), "targetSeconds": round(request["music"]["seconds"])}
    return {"data": data, "schema": schema, "template": template(request)}


def shots_brief(request):
    cards = {card["id"]: card for card in request["cards"]}
    parts, slots, pictures = {}, [], []
    for n, part in enumerate(request["picked"]["parts"], 1):
        items = {}
        for k, scene in enumerate(part["scenes"], 1):
            beats = [f"{c}/{j}" for c in dict.fromkeys(scene["cards"]) if c in cards
                     for j in range(1, len(cards[c]["answer"]["beats"]) + 1)]
            items[f"画面{k}"] = {"type": "object", "required": ["beats", "shows", "link"], "properties": {
                "beats": {"type": "array", "minItems": 1, "maxItems": len(beats), "items": {"type": "string", "enum": beats}},
                "shows": {"type": "string"}, "link": {"type": "string"}}}
        parts[f"段落{n}"] = {"type": "object", "required": list(items), "properties": items}
        slots.append([[[2.0 * k, 2.0 * k + 2.0]] for k in range(len(items))])
        pictures.append(len(items))
    schema = {"type": "object", "required": ["parts", "unmet"], "properties": {
        "unmet": {"type": "array", "items": {"type": "string"}},
        "parts": {"type": "object", "required": list(parts), "properties": parts}}}
    return {"data": {"design": request["picked"]["design"], "parts": list(parts)}, "schema": schema, "template": template(request),
            "slots": slots, "pictures": pictures}


assert os.environ["LISTEN_PID"] == str(os.getpid())
assert os.environ["LISTEN_FDS"] == "1"
listener = socket.socket(fileno=3)
while True:
    conn, _ = listener.accept()
    with conn:
        # The photo library's analysis sends several arrays; their requests are refused below.
        request, fds = protocol.read_request(conn, 16)
        request = with_body(request, fds)
        if request["op"] == "probe":
            try:
                with socket.socket(socket.AF_INET):
                    network = True
            except OSError:
                network = False
            reply = protocol.ok(data=os.path.isdir("/srv/a-nas/data/photos"), network=network)
        elif request["op"] == "quality":
            reply = protocol.ok(blur=2.0, shake=0.0, blocked=0.0, points=[None], reasons=[])
        elif request["op"] == "plan_brief":
            reply = protocol.ok(**(pick_brief(request) if request["step"] == "pick" else shots_brief(request)))
        elif request["op"] == "shots_answer":
            reply = protocol.ok(answer=request["answer"])
        else:
            reply = protocol.failure(protocol.CODE_INVALID_INPUT, f"the fixture does not {request['op']}")
        protocol.write_response(conn, reply)
PY
  systemctl daemon-reload
fi
cat > /usr/local/lib/montage-compute-client.py <<'PY'
import json
import socket
import struct
import sys

probe = len(sys.argv) > 1 and sys.argv[1] == "probe"
request = {"op": "probe"} if probe else {
    "op": "quality", "blurs": [2.0], "blocked": [0.0], "points": [None], "moves": []
}
body = json.dumps(request).encode()
with socket.socket(socket.AF_UNIX) as conn:
    conn.settimeout(15)
    conn.connect("/run/a-nas-montage-compute/compute.sock")
    conn.sendall(struct.pack(">I", len(body)) + body)
    with conn.makefile("rb") as stream:
        size, = struct.unpack(">I", stream.read(4))
        answer = json.loads(stream.read(size))
assert answer["ok"], answer
if probe:
    assert answer["data"] is False and answer["network"] is False, answer
else:
    assert answer["blur"] == 2.0 and answer["shake"] == 0.0 and answer["reasons"] == [], answer
PY
check "the compute socket is available to the photo service" \
  test "$(stat -c '%a %G' /run/a-nas-montage-compute/compute.sock)" = "660 a-nas-photos"
check "the photo service can activate the compute worker" \
  runuser -u a-nas-photos -- python3 /usr/local/lib/montage-compute-client.py
if [[ "${ANAS_SYSTEM_TEST_AI:-}" != real ]]; then
  check "the compute worker cannot see the data volume or create an IP socket" \
    python3 /usr/local/lib/montage-compute-client.py probe
fi
compute_pid=$(systemctl show -p MainPID --value anas-montage-compute.service)
check "kill the running compute worker" systemctl kill --kill-whom=main --signal=SIGKILL anas-montage-compute.service
check "the compute worker answers the next connection after it is killed" \
  python3 /usr/local/lib/montage-compute-client.py
check "systemd replaced the compute worker" \
  test "$(systemctl show -p MainPID --value anas-montage-compute.service)" != "$compute_pid"

# --- Montage projects (ADR 0038): a project holds the videos its member
# handed over, through a grant; another member cannot see it, and deleting
# it leaves the videos in the photo library.
ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc2=size=320x240:rate=25:duration=2 -c:v libx264 -pix_fmt yuv420p /tmp/clip.mp4
clip=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -F file=@/tmp/clip.mp4 \
  "$api/api/v1/photos/libraries/$alice_library/uploads" | jq -r .id || true)
project=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
  -d "{\"requestKey\":\"system-test\",\"assetIds\":[\"$clip\"]}" "$api/api/v1/montage/projects" | jq -r .id || true)
check "a member makes a montage project of her video" test -n "$clip" -a -n "$project" -a "$project" != null
# The grant socket lists the grants not revoked; a revoked one is gone.
project_grant_listed() {
  local grants
  grants=$(setpriv --reuid=a-nas-montage --regid=a-nas-montage --clear-groups python3 /usr/local/lib/photo-grants.py) || return 2
  grep -qF "'projectId': '$project'" <<<"$grants"
}
check "the photo library holds the project's grant" project_grant_listed
check "another member's project is not found" \
  test "$(status_of -b /tmp/owner.jar "$api/api/v1/montage/projects/$project")" = 404
check "deleting the project answers 204" \
  test "$(status_of -X DELETE -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" "$api/api/v1/montage/projects/$project")" = 204
check "the video stays in the photo library" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/photos/assets/$clip")" = 200
# The montage service revokes it right after answering the deletion.
project_grant_revoked() {
  local _ listed
  for _ in $(seq 1 50); do
    listed=0
    project_grant_listed || listed=$?
    [[ $listed == 1 ]] && return 0
    sleep 0.2
  done
  return 1
}
check "and the project's grant is revoked" project_grant_revoked

# --- Family center (ADR 0029): its own identity and store; it asks the photo
# service about a channel's photos with the reader's session.
check "family store belongs to the family service alone" \
  test "$(stat -c '%a %U' "$data/family")" = "700 a-nas-family"
check "Product Service account cannot list the family store" denied a-nas ls "$data/family"
check "member founds the family through the family service" \
  test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
    -d '{"role":"妈妈"}' "$api/api/v1/family/join")" = 200

# --- Photo scoring, a removable module (ADR 0037): its own scripts install
# and remove it; it reads only the Shared folder 照片打分, and only read-only,
# and the Product Service forwards its API with the session token alone.
install -d /var/tmp/scoring-module
install -m 0755 /src/build/anas-scoring /src/scripts/modules/scoring/install.sh /src/scripts/modules/scoring/remove.sh /var/tmp/scoring-module/
install -m 0644 /src/deploy/modules/scoring/anas-module-scoring.service /src/deploy/modules/scoring/anas-module-scoring.socket \
  /src/deploy/modules/scoring/scoring.json /var/tmp/scoring-module/
check "photo scoring is not installed before its script runs" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/modules/scoring/me")" = 404
check "photo scoring's install script installs it" quiet bash /var/tmp/scoring-module/install.sh /var/tmp/scoring-module
check "photo scoring's installed units pass systemd-analyze verify" \
  verified /etc/systemd/system/anas-module-scoring.service /etc/systemd/system/anas-module-scoring.socket
check "the module store belongs to the module alone" \
  test "$(stat -c '%a %U' "$data/module-scoring")" = "700 a-nas-scoring"
check "Product Service account cannot list the module store" denied a-nas ls "$data/module-scoring"
check "the module's socket is the Product Service's alone" \
  test "$(stat -c '%a %U %G' /run/a-nas-modules/scoring.sock)" = "660 a-nas-scoring a-nas-modules"
check "the desktop lists photo scoring as installed" \
  bash -c "curl -fsS -b /tmp/alice.jar '$api/api/v1/modules' | jq -e '.items == [{\"id\":\"scoring\"}]' >/dev/null"
check "a member nobody chose gets no batches" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/modules/scoring/batches")" = 403
check "a member cannot reach the module's administration" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/modules/scoring/admin/batches")" = 403
install -d "$data/spaces/shared/照片打分/第一批"
# Photos of any size are scored, a small one too.
python3 - "$data/spaces/shared/照片打分/第一批/a.png" <<'PY'
import struct, sys, zlib
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
width, height = 64, 48
row = bytes(value for x in range(width) for value in (x % 256, (x * 3) % 256, 96))
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
png += chunk(b"IDAT", zlib.compress(b"".join(b"\x00" + row for _ in range(height)))) + chunk(b"IEND", b"")
open(sys.argv[1], "wb").write(png)
PY
cp /tmp/photo.png "$data/spaces/shared/照片打分/第一批/small.png"
scoring_batch=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d '{"name":"第一批","source":"第一批","required":1,"rubric":"","dimensions":["overall","sharpness"]}' \
  "$api/api/v1/modules/scoring/admin/batches" | jq -r .id || true)
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
scoring_open() {
  for _ in $(seq 1 30); do
    curl -fsS -b /tmp/owner.jar "$api/api/v1/modules/scoring/admin/batches" |
      jq -e '.items[0].state == "open" and .items[0].photos == 2 and .items[0].import.skippedBy == []' >/dev/null && return 0
    sleep 1
  done
  return 1
}
check "the module imports a folder of 照片打分 as a batch, small photos too" scoring_open
check "an administrator chooses a member as rater" \
  test "$(status_of -X PUT -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" "$api/api/v1/modules/scoring/admin/raters/$alice_user")" = 204
scoring_claim=$(curl -fsS -b /tmp/alice.jar -X POST -H "X-CSRF-Token: $alice_csrf" \
  "$api/api/v1/modules/scoring/batches/$scoring_batch/claims" | jq -r '.items[0].token' || true)
check "the rater sees the photo handed to her" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/modules/scoring/claims/$scoring_claim/image")" = 200
check "the rater sees it at full size, read again from the original" \
  test "$(curl -fsS -o /dev/null -w '%{http_code} %{content_type}' -b /tmp/alice.jar "$api/api/v1/modules/scoring/claims/$scoring_claim/full")" = "200 image/jpeg"
check "the rater scores it on every 打分项" test "$(status_of -X PUT -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -H 'Content-Type: application/json' -d '{"submission":"system-test-0001","kind":"score","score":3.47,"scores":{"sharpness":2.5},"viewMs":1200}' \
  "$api/api/v1/modules/scoring/claims/$scoring_claim/rating")" = 200
scoring_pid=$(systemctl show -p MainPID --value anas-module-scoring)
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
module_sees() { nsenter -t "$scoring_pid" -m ls -A "$1" | tr '\n' ' '; }
check "the module sees nothing of the data volume but its store and 照片打分" \
  test "$(module_sees "$data")/$(module_sees "$data/spaces/shared")" = "module-scoring spaces /照片打分 "
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
module_writes() {
  nsenter -t "$scoring_pid" -m setpriv --reuid=a-nas-scoring --regid=a-nas-scoring \
  --groups="$(getent group a-nas-users | cut -d: -f3)" touch "$data/spaces/shared/照片打分/written-by-the-module"
}
check "the module cannot write in 照片打分" fails module_writes
check "photo scoring's remove script removes it" quiet bash /var/tmp/scoring-module/remove.sh
check "removed: units, program and account are gone" \
  bash -c '! systemctl cat anas-module-scoring.service >/dev/null 2>&1 && [[ ! -e /opt/a-nas/modules/scoring && ! -e /etc/a-nas/modules/scoring.json ]] && ! getent passwd a-nas-scoring >/dev/null'
check "removed: the API says photo scoring is not installed" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/modules/scoring/me")" = 404
check "removed: the store stays until the runbook deletes it" test -d "$data/module-scoring"
check "removed: the photos stay in the Shared space" test -f "$data/spaces/shared/照片打分/第一批/a.png"
check "the runbook's deletion of the store succeeds" quiet btrfs subvolume delete "$data/module-scoring"
