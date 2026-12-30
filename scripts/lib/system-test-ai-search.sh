# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${hidden?}" "${installed_at?}" "${unix_connect?}" "${owner_csrf?}"
: "${ai?}" "${detector_model?}" "${face_model?}" "${animal_model?}" "${ocr_model?}"

# --- Local AI is built in (ADR 0016): started on demand, without network or
# data volume.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
semantic_search() { curl -fsS -b /tmp/alice.jar --get --data-urlencode "q=$1" "$api/api/v1/photos/search" | jq -e '.semantic == true' >/dev/null; }
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
dynamic_identity() { # UNIT: runs under a UID systemd allocates for it, not root
  local uid
  uid=$(awk '/^Uid:/ {print $2}' "/proc/$(systemctl show -p MainPID --value "$1")/status")
  ((uid >= 61184 && uid <= 65519))
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
worker_memory_beside_photos() { # where internal/photoservice/gate.go workerCgroup reads it
  local photos root worker held
  photos=$(systemctl show -p ControlGroup --value anas-photos.service)
  root=${photos%/system.slice/*} # this container's systemd root under the host's
  worker=$(systemctl show -p ControlGroup --value anas-ai.service)
  # cgroup files report a size of 0, so read the value.
  held=$(cat "/sys/fs/cgroup$root/anas.slice/anas-ai.slice/anas-ai.service/memory.current" 2>/dev/null)
  [[ "$worker" == "$root/anas.slice/anas-ai.slice/anas-ai.service" && "$held" =~ ^[1-9][0-9]*$ ]] ||
    { echo "the Worker is in '$worker' holding '$held', the photo service in '$photos'" >&2; return 1; }
}
check "the package turns the AI socket on" test -L /usr/lib/systemd/system/sockets.target.wants/anas-ai.socket
check "only the photo service reaches the AI socket" \
  test "$(stat -c '%a %U %G' /run/a-nas-ai/ai.sock)" = "660 root a-nas-photos"
check "the package links the models and runtime of its content packages" \
  test "$(readlink /usr/lib/a-nas/ai/model.litertlm)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/model.json")/$(jq -r .file "$ai/model.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/detector.onnx)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/detector.json")/$(jq -r .file "$ai/detector.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/face-detector.onnx)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/face-detector.json")/$(jq -r .file "$ai/face-detector.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/face-embedder.onnx)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/face-embedder.json")/$(jq -r .file "$ai/face-embedder.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/animal-embedder.onnx)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/animal-embedder.json")/$(jq -r .file "$ai/animal-embedder.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/ocr-model.gguf)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/ocr-model.json")/$(model_link_file "$ai/ocr-model.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/ocr-mmproj.gguf)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/ocr-mmproj.json")/$(jq -r .file "$ai/ocr-mmproj.json")" \
  -a "$(readlink /usr/lib/a-nas/ai/aesthetic-scorer.bundle)" = "/opt/a-nas/models/$(jq -r .sha256 "$ai/aesthetic-scorer.json")" \
  -a ! -e /usr/lib/a-nas/ai/aesthetic-scorer.bundle \
  -a "$(readlink /usr/lib/a-nas/ai/runtime)" = "/opt/a-nas/ai-runtimes/$(ai_runtime_id /src)"
# The OCR model comes in parts (scripts/split-model.sh), each from its own
# content package, beside the first one the link names.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
model_parts_installed() {
  local directory part
  directory=/opt/a-nas/models/$(jq -r .sha256 "$1")
  while read -r part; do
    [[ -f "$directory/$part" ]] || { echo "no $directory/$part" >>"$hidden"; return 1; }
  done < <(jq -r '(.parts // [])[].file' "$1")
}
check "the OCR model's parts are all beside its first" model_parts_installed "$ai/ocr-model.json"
llama_sha=$(jq -r .sha256 /src/deploy/llama/llama.json)
check "the package links llama.cpp, only the members its manifest names" \
  test "$(readlink /usr/lib/a-nas/ai/llama)" = "/opt/a-nas/llama/$llama_sha" \
  -a -x "/opt/a-nas/llama/$llama_sha/llama-server" -a ! -e "/opt/a-nas/llama/$llama_sha/llama-cli" \
  -a "$(stat -c '%U %a' "/opt/a-nas/llama/$llama_sha")" = "root 755"
ai_cores=$(($(nproc) > 2 ? $(nproc) - 2 : 1))
check "the Worker may use every core but two" \
  test "$(systemctl show -p CPUQuotaPerSecUSec --value anas-ai.service)" = "${ai_cores}s"
memory_kib=$(awk '$1 == "MemTotal:" { print $2 }' /proc/meminfo)
check "the Worker's memory is capped only at all but 2.5 GiB, against a runaway" \
  test "$(systemctl show -p MemoryHigh --value anas-ai.service):$(systemctl show -p MemoryMax --value anas-ai.service)" = \
  "infinity:$(((memory_kib > 3670016 ? memory_kib - 2621440 : 1048576) * 1024))"
check "the Worker's models are never swapped out, and it is the first to end when memory runs out" \
  test "$(systemctl show -p MemorySwapMax --value anas-ai.service):$(systemctl show -p OOMScoreAdjust --value anas-ai.service)" = 0:500
check "the Worker runs in its own slice, apart from the device's other work" \
  test "$(systemctl show -p Slice --value anas-ai.service)" = anas-ai.slice
check "background work gives way to the device's other work where weights compare" \
  test "$(systemctl show -p CPUWeight --value anas.slice):$(systemctl show -p Slice --value anas-ai.slice)" = 10:anas.slice
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
ai_work_yields() { # the photo service logged, as it starts, how AI work yields; otherwise prints what it logged of AI work
  journal_has anas-photos.service "$installed_at" "AI work yields to the pressure of" && return
  echo "  what anas-photos logged of AI work:"
  journalctl -u anas-photos.service -o cat --no-pager | grep -F 'AI work' | tail -n 10 | sed 's/^/  | /'
  return 1
}
check "AI work yields to the pressure of the device's other work, not its own" ai_work_yields
check "search starts the Worker through its socket" semantic_search 猫
check "the Worker runs under its own dynamic identity" dynamic_identity anas-ai.service
check "the Worker's memory is where the photo service's gate reads it" worker_memory_beside_photos
check "the Worker records what it holds once started, for its models' memory" \
  journal_has anas-ai.service "$installed_at" "started with"
if [[ "${ANAS_SYSTEM_TEST_AI:-}" == real ]]; then
  check "the Worker serves the real model in its sandbox" \
    journal_has anas-ai.service "$installed_at" "serving $(jq -r .name "$ai/model.json")@$(jq -r .sha256 "$ai/model.json" | cut -c1-12)"
fi
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
organised() { # the member's photo has its vector, its detection and its face scan
  local status
  for _ in $(seq 1 180); do
    status=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/photos/ai" || true)
    jq -e --arg model "$detector_model" --arg faces "$face_model" --arg animals "$animal_model" \
      '.pending == 0 and .ready >= 1 and (.objectModel // "" | startswith($model)) and (.faceModel // "" | startswith($faces))
        and (.animalModel // "" | startswith($animals))' <<<"$status" >/dev/null && return
    sleep 1
  done
  echo "$status"
  return 1
}
check "the Worker organises the photo with its vector, detector, face and animal models in its sandbox" organised
echo "INFO the Worker's memory peak: $(systemctl show -p MemoryPeak --value anas-ai.service) bytes"
# read-text.py SOCKET IMAGE MODEL [WORD]: the Worker names its text reader,
# releases its other background models and reads IMAGE with the model named
# MODEL..., finding WORD in it.
cat > /usr/local/lib/read-text.py <<'PY'
import array, json, socket, struct, sys

def call(request, image=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(600)
        conn.connect(sys.argv[1])
        body = json.dumps(request).encode()
        fds = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [image.fileno()]))] if image else []
        assert conn.sendmsg([struct.pack('>I', len(body))], fds) == 4
        conn.sendall(body)
        with conn.makefile('rb') as reply:
            size = struct.unpack('>I', reply.read(4))[0]
            return json.loads(reply.read(size))

info = call({'op': 'info'})
assert info['ok'] and info['ocrModel'].startswith(sys.argv[3]), info
# Reading is a phase of its own: the other background models go first.
assert call({'op': 'release', 'what': 'detector'})['ok']
with open(sys.argv[2], 'rb') as image:
    answer = call({'op': 'read_text', 'kind': 'text'}, image)
print(json.dumps(answer, ensure_ascii=False)[:400])
reading = answer['reading']
assert answer['ok'] and answer['model'] == info['ocrModel'] and reading['finish'] == 'stop' and reading['logprobs'], answer
assert len(sys.argv) < 5 or sys.argv[4] in reading['text'], reading['text']
PY
if [[ "${ANAS_SYSTEM_TEST_AI:-}" == real ]]; then
  ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=white:s=640x200 -frames:v 1 \
    -vf "drawtext=text='A-NAS 2026':fontsize=72:fontcolor=black:x=40:y=60" /tmp/text.png
  check "llama-server reads the text in a photo in the Worker's sandbox" \
    python3 /usr/local/lib/read-text.py /run/a-nas-ai/ai.sock /tmp/text.png "$ocr_model" 2026
  echo "INFO the Worker's memory peak after reading: $(systemctl show -p MemoryPeak --value anas-ai.service) bytes"
else
  check "the Worker reads the text in a photo" python3 /usr/local/lib/read-text.py /run/a-nas-ai/ai.sock /tmp/photo.png "$ocr_model"
fi
# A probe in the Worker's own unit, in place of the Worker.
cat > /usr/local/lib/anas-ai-probe.py <<'PY'
import os, socket, sys
leaks = []
for family, kind in ((socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM), (socket.AF_NETLINK, socket.SOCK_DGRAM)):
    try:
        socket.socket(family, kind).close()
        leaks.append(f"opened a {family.name} socket")
    except OSError:
        pass
try:
    os.listdir("/srv/a-nas/data")
    leaks.append("listed the data volume")
except OSError:
    pass
print("; ".join(leaks) or "contained")
sys.exit(1 if leaks else 0)
PY
sed -e 's|^ExecStart=.*|ExecStart=/usr/lib/a-nas/ai/runtime/bin/python /usr/local/lib/anas-ai-probe.py|' \
  -e 's|^Type=.*|Type=oneshot|' -e '/^Requires=/d' -e '/^After=/d' \
  /usr/lib/systemd/system/anas-ai.service > /etc/systemd/system/anas-ai-probe.service
systemctl daemon-reload
check "the probe finds the network and data volume outside the sandbox" \
  finds /usr/local/lib/anas-ai-probe.py 'opened a AF_INET socket' 'listed the data volume'
check "the Worker's sandbox opens no network socket and cannot read the data volume" \
  systemctl start anas-ai-probe.service
journalctl -u anas-ai-probe.service -o cat --no-pager | grep -E 'contained|opened|listed' | tail -n 1 || true
# The text reader's llama-server, in the Worker's unit, finds the libraries
# it links; reading with the real model (ANAS_SYSTEM_TEST_AI=real) also loads
# its CPU backend.
sed -e 's|^ExecStart=.*|ExecStart=/usr/lib/a-nas/ai/llama/llama-server --version|' \
  -e 's|^Type=.*|Type=oneshot|' -e '/^Requires=/d' -e '/^After=/d' \
  /usr/lib/systemd/system/anas-ai.service > /etc/systemd/system/anas-ai-llama-probe.service
systemctl daemon-reload
check "llama-server runs in the Worker's sandbox" systemctl start anas-ai-llama-probe.service
journalctl -u anas-ai-llama-probe.service -o cat --no-pager | grep -E '^version|error' | tail -n 1 || true
# dpkg keeps every file's checksum: a content file that changed shows, and its
# package installed again restores it.
detector_file=$(readlink /usr/lib/a-nas/ai/detector.onnx)
detector_package=$(dpkg-query --search "$detector_file" | cut -d: -f1)
printf x >> "$detector_file"
check "dpkg finds a model file that changed" bash -c "dpkg --verify '$detector_package' | grep -Fq '$detector_file'"
apt-get install -y --reinstall "$detector_package" >/tmp/detector-again.log 2>&1 || true
check "installing its package again restores it" test -z "$(dpkg --verify "$detector_package" 2>&1)"

# --- The vector index (ADR 0028): one Qdrant instance per owning service,
# reached only through its owner's socket, started on demand in a network
# namespace of its own and stopped when idle.
vectors_state=/var/lib/private/a-nas-vectors/a-nas-photos
qdrant_sha=$(jq -r .sha256 /src/deploy/qdrant/qdrant.json)
# grpc-answers.py SOCKET: an HTTP/2 server answers the client preface through it.
cat > /usr/local/lib/grpc-answers.py <<'PY'
import socket, sys
s = socket.socket(socket.AF_UNIX)
s.settimeout(60)
s.connect(sys.argv[1])
s.sendall(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" + bytes([0, 0, 0, 4, 0, 0, 0, 0, 0]))
frame = b""
while len(frame) < 9:
    chunk = s.recv(9 - len(frame))
    if not chunk:
        sys.exit(1)
    frame += chunk
sys.exit(0 if frame[3] == 4 else 1)
PY
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
unit_stops() { # UNIT: becomes inactive within 90 seconds, the owner's idle timeout included
  for _ in $(seq 1 180); do
    systemctl is-active --quiet "$1" || return 0
    sleep 0.5
  done
  return 1
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
same_network_namespace() {
  local index proxy
  index=$(systemctl show -p MainPID --value anas-vectors@a-nas-photos.service)
  proxy=$(systemctl show -p MainPID --value anas-vectors-proxy@a-nas-photos.service)
  [[ "$index" != 0 && "$proxy" != 0 && "$(readlink "/proc/$index/ns/net")" == "$(readlink "/proc/$proxy/ns/net")" &&
    "$(readlink "/proc/$index/ns/net")" != "$(readlink /proc/1/ns/net)" ]]
}
check "the installer enables the photo service's vector index socket" \
  systemctl is-enabled --quiet anas-vectors-proxy@a-nas-photos.socket
check "the photo service builds its vector index from the Catalog" \
  journal_shows anas-photos.service "$installed_at" "photo vector index created"
check "and brings the organised photo into it" \
  journal_shows anas-photos.service "$installed_at" "photo vector index synced"
journalctl -u anas-photos.service --after-cursor "$installed_at" -o cat --no-pager | grep -F 'vector index' | tail -n 3 || true
# A restart clears what the service remembers of earlier searches: the last
# check, which spaces checks ten minutes apart, and which reasons to read the
# Catalog it has already logged.
searched_at=$(journal_mark)
systemctl restart anas-photos
check "the photo service starts again" journal_shows anas-photos.service "$searched_at" "photo service ready"
check "a search reads the vector index" semantic_search 猫
check "and is checked against the Catalog in the background" \
  journal_shows anas-photos.service "$searched_at" "photo vector index check"
check "which agrees with the Catalog" \
  journal_has anas-photos.service "$searched_at" '"overlap10":1,"overlap100":1,"overlap500":1'
check "without falling back to the Catalog's vectors" \
  journal_lacks anas-photos.service "$searched_at" "photo search reads the Catalog's vectors"
check "only the photo service reaches its vector index" \
  test "$(stat -c '%a %U %G' /run/a-nas-vectors/a-nas-photos.sock)" = "600 a-nas-photos a-nas-photos"
check "the Product Service account cannot connect to the photo vector index" \
  denied a-nas python3 -c "$unix_connect" /run/a-nas-vectors/a-nas-photos.sock
check "the package links the Qdrant of its content package" \
  test "$(readlink /usr/lib/a-nas/vectors/qdrant)" = "/opt/a-nas/qdrant/$qdrant_sha/qdrant"
check "all vector index instances share one memory limit" \
  test "$(systemctl show -p MemoryMax --value anas-vectors.slice)" = 1610612736
check "connecting starts the vector index and reaches its gRPC server" \
  as a-nas-photos python3 /usr/local/lib/grpc-answers.py /run/a-nas-vectors/a-nas-photos.sock
# hold SOCKET SECONDS: keeps a connection open while the test looks at the
# running instance.
hold() { python3 -c 'import socket, sys, time; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); time.sleep(float(sys.argv[2]))' "$1" "$2"; }
# index_rest PATH [CURL OPTION...]: a REST answer of the photo vector index,
# from inside its network namespace.
index_rest() {
  nsenter -t "$(systemctl show -p MainPID --value anas-vectors@a-nas-photos.service)" -n curl -fsS "http://127.0.0.1:6333$1" "${@:2}"
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
index_holds_photos() { # the photo service's collection holds at least one point
  local name
  name=$(index_rest /collections | jq -r '.result.collections[].name | select(startswith("images_v1_"))')
  [[ -n "$name" ]] && (($(index_rest "/collections/$name" | jq -r '.result.points_count') >= 1))
}
systemctl start anas-vectors-proxy@a-nas-shares.socket
hold /run/a-nas-vectors/a-nas-photos.sock 8 &
holder=$!
hold /run/a-nas-vectors/a-nas-shares.sock 8 &
other_holder=$!
sleep 3
check "the vector index runs under a dynamic identity of its own" \
  test "$(systemctl show -p User --value anas-vectors@a-nas-photos.service)" = a-nas-vec-a-nas-photos
check "the vector index's dynamic identity is not root" dynamic_identity anas-vectors@a-nas-photos.service
check "another owner's instance runs under another identity" \
  test "$(awk '/^Uid:/ {print $2}' "/proc/$(systemctl show -p MainPID --value anas-vectors@a-nas-photos.service)/status")" != \
  "$(awk '/^Uid:/ {print $2}' "/proc/$(systemctl show -p MainPID --value anas-vectors@a-nas-shares.service)/status")"
check "another owner's socket is its own" test "$(stat -c '%a %U' /run/a-nas-vectors/a-nas-shares.sock)" = "600 a-nas-shares"
check "the photo service cannot connect to another owner's vector index" \
  denied a-nas-photos python3 -c "$unix_connect" /run/a-nas-vectors/a-nas-shares.sock
check "the proxy shares the vector index's own network namespace" same_network_namespace
check "the vector index's namespace has only its loopback" \
  test "$(nsenter -t "$(systemctl show -p MainPID --value anas-vectors@a-nas-photos.service)" -n ip -o link | awk -F': ' '{print $2}')" = lo
check "the photo service's collection holds the organised photo" index_holds_photos
check "the vector index keeps its storage in its own state directory" test -d "$vectors_state/storage"
check "the vector index runs in its slice under background work's" \
  test "$(systemctl show -p Slice --value anas-vectors@a-nas-photos.service):$(systemctl show -p Slice --value anas-vectors.slice)" = anas-vectors.slice:anas.slice
check "the vector index may keep many files open" \
  test "$(systemctl show -p LimitNOFILE --value anas-vectors@a-nas-photos.service)" = 65536
echo "INFO the vector index's memory: $(systemctl show -p MemoryCurrent --value anas-vectors@a-nas-photos.service) bytes"
wait "$holder" "$other_holder"
systemctl stop anas-vectors-proxy@a-nas-shares.socket anas-vectors-proxy@a-nas-shares.service anas-vectors@a-nas-shares.service
check "the vector index stops once its proxy has been idle" unit_stops anas-vectors@a-nas-photos.service
echo "INFO the vector index's memory peak: $(systemctl show -p MemoryPeak --value anas-vectors@a-nas-photos.service) bytes"
# mark NAME: a file in the index's storage, as its dynamic user would leave it.
mark() {
  touch "$vectors_state/storage/$1"
  chown --reference="$vectors_state" "$vectors_state/storage/$1"
}
mark kept-by-the-same-release
check "the same Qdrant release starts" \
  as a-nas-photos python3 /usr/local/lib/grpc-answers.py /run/a-nas-vectors/a-nas-photos.sock
check "and keeps its index" test -e "$vectors_state/storage/kept-by-the-same-release"
check "the vector index stops again once idle" unit_stops anas-vectors@a-nas-photos.service
printf '1.19.9\n' > "$vectors_state/qdrant-version"
chown --reference="$vectors_state" "$vectors_state/qdrant-version"
mark written-by-another-minor-release
check "a vector index another minor release wrote starts" \
  as a-nas-photos python3 /usr/local/lib/grpc-answers.py /run/a-nas-vectors/a-nas-photos.sock
check "and starts empty" test ! -e "$vectors_state/storage/written-by-another-minor-release"
# A collection whose stored configuration is damaged makes Qdrant panic while
# loading: the instance cannot start until its storage is emptied.
hold /run/a-nas-vectors/a-nas-photos.sock 4 &
holder=$!
sleep 2
index_rest /collections/damaged -X PUT -H 'Content-Type: application/json' -d '{"vectors":{"size":4,"distance":"Dot"}}' >/dev/null
wait "$holder"
check "the vector index stops before the damage" unit_stops anas-vectors@a-nas-photos.service
printf 'damaged\n' > "$vectors_state/storage/collections/damaged/config.json"
damaged_at=$(journal_mark)
# The connection waits in the socket's queue and starts the instance again
# each time a start fails, a few seconds after Qdrant panics (wait-ready.sh);
# the third start empties the storage and answers it.
check "a damaged vector index answers once it has started empty" \
  as a-nas-photos python3 /usr/local/lib/grpc-answers.py /run/a-nas-vectors/a-nas-photos.sock
failed_starts=$(journalctl -u anas-vectors@a-nas-photos.service --after-cursor "$damaged_at" -o cat --no-pager |
  grep -c 'Failed with result' || true)
echo "INFO starts that failed on the damaged index: $failed_starts"
check "after two failed starts in a row" test "$failed_starts" -eq 2 -a ! -e "$vectors_state/storage/collections/damaged"
check "failed starts leave the vector index socket listening" systemctl is-active --quiet anas-vectors-proxy@a-nas-photos.socket
# A new Qdrant runs as root until systemd has switched it to the instance's
# user, and the readiness script may not signal it until then: it is starting,
# not gone (docs/investigations/2026-12-06-vector-readiness-takes-a-starting-qdrant-for-exited.md).
# ExecStart=+ keeps the main process root throughout; it opens the gRPC port a
# second after it starts.
cat > /usr/local/lib/anas-vectors-late.py <<'PY'
import socket, time
time.sleep(1)
server = socket.create_server(("127.0.0.1", 6334))
while True:
    server.accept()[0].close()
PY
sed -e 's|^ExecStart=.*|ExecStart=+/usr/bin/python3 /usr/local/lib/anas-vectors-late.py|' -e '/^StopWhenUnneeded=/d' \
  "/usr/lib/systemd/system/anas-vectors@.service" > "/etc/systemd/system/anas-vectors-late@.service"
systemctl daemon-reload
check "the readiness check waits for a vector index it may not signal yet" systemctl start anas-vectors-late@probe.service
systemctl stop anas-vectors-late@probe.service
# A probe in the vector index's own unit, in place of Qdrant.
cat > /usr/local/lib/anas-vectors-probe.py <<'PY'
import os, socket, sys
leaks = []
with open("/proc/net/dev") as devices:
    interfaces = {line.split(":")[0].strip() for line in devices.readlines()[2:]}
if interfaces != {"lo"}:
    leaks.append(f"sees interfaces {sorted(interfaces)}")
try:
    socket.create_connection(("1.1.1.1", 53), timeout=3).close()
    leaks.append("reached the network")
except OSError:
    pass
try:
    socket.socket(socket.AF_NETLINK, socket.SOCK_DGRAM).close()
    leaks.append("opened a netlink socket")
except OSError:
    pass
for path in ("/srv/a-nas/data", "/var/lib/a-nas"):
    try:
        os.listdir(path)
        leaks.append(f"listed {path}")
    except OSError:
        pass
print("; ".join(leaks) or "contained")
sys.exit(1 if leaks else 0)
PY
sed -e 's|^ExecStart=.*|ExecStart=/usr/bin/python3 /usr/local/lib/anas-vectors-probe.py|' \
  -e 's|^Type=.*|Type=oneshot|' -e '/^ExecStartPre=/d' -e '/^ExecStartPost=/d' -e '/^StopWhenUnneeded=/d' \
  "/usr/lib/systemd/system/anas-vectors@.service" > "/etc/systemd/system/anas-vectors-probe@.service"
systemctl daemon-reload
check "the vector index probe finds the network and data volume outside the sandbox" \
  finds /usr/local/lib/anas-vectors-probe.py 'sees interfaces' 'listed /srv/a-nas/data'
check "the vector index's sandbox has only loopback and cannot read the data volume or product state" \
  systemctl start anas-vectors-probe@a-nas-photos.service
journalctl -u anas-vectors-probe@a-nas-photos.service -o cat --no-pager | grep -E 'contained|sees|reached|opened|listed' | tail -n 1 || true

# --- Web search (ADR 0030): SearXNG under its own account, reached only by the
# Product Service through its socket, and able to reach public addresses only.
search_socket=/run/a-nas-search/search.sock
# The Product Service holds a-nas-search through its unit's SupplementaryGroups,
# not as a login group of a-nas.
as_product() { setpriv --reuid=a-nas --regid=a-nas --groups=a-nas-photos,a-nas-shares,a-nas-family,a-nas-videocut,a-nas-workspace,a-nas-search "$@"; }
check "web search runs under its own account" \
  test "$(systemctl is-active anas-search):$(systemctl show -p User --value anas-search)" = active:a-nas-search
check "web search's runtime is the one the release pins" \
  test "$(readlink /usr/lib/a-nas/search/runtime)" = "/opt/a-nas/search-runtimes/$(search_runtime_id /src)"
check "web search's socket is only its group's" \
  test "$(stat -c '%a %U %G' /run/a-nas-search):$(stat -c '%a %U %G' "$search_socket")" = \
  "750 a-nas-search a-nas-search:660 a-nas-search a-nas-search"
check "the Product Service's groups reach web search" \
  quiet as_product curl -fsS --unix-socket "$search_socket" http://localhost/healthz
check "a member does not reach web search" \
  denied alice python3 -c "$unix_connect" "$search_socket"
# search_denied PATH: PATH exists here, and web search's account is refused it inside web
# search's own mount namespace. One path per check: ls of several fails when any one does.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
search_denied() {
  local pid out
  pid=$(systemctl show -p MainPID --value anas-search)
  if [[ ! -e $1 || ! $pid =~ ^[1-9][0-9]*$ ]]; then
    echo "no $1, or web search is not running (MainPID $pid)" >>"$hidden"
    return 1
  fi
  if out=$(LC_ALL=C nsenter -t "$pid" -m setpriv --reuid=a-nas-search --regid=a-nas-search --init-groups ls "$1" 2>&1); then
    printf '%s\n(listed as a-nas-search)\n' "$out" >>"$hidden"
    return 1
  fi
  printf '%s\n' "$out" >>"$hidden"
  [[ $out == *'Permission denied'* ]]
}
check "web search reads no data volume" search_denied /srv/a-nas/data
check "web search reads no Host Agent record" search_denied /var/lib/a-nas-host
# systemd 257 loses a running unit's IP counts at every daemon-reload, which
# the installs above ran, so the checks that read them restart web search.
restart_web_search() {
  systemctl restart anas-search
  for _ in $(seq 1 60); do
    as_product curl -fsS --unix-socket "$search_socket" http://localhost/healthz >/dev/null 2>&1 && return
    sleep 0.5
  done
}
if [[ "${ANAS_SYSTEM_TEST_SEARCH:-}" == real ]]; then
  # SearXNG itself in its unit's sandbox: the release's engines and plugins
  # loaded behind the WSGI entry, no IP traffic while it idles, and no error
  # logged while it answered. Every engine is loaded but those that need an
  # API key, Tor or a service of one's own, including those SearXNG ships
  # inactive.
  restart_web_search
  # shellcheck disable=SC2317,SC2329 # invoked through check
  searxng_config() {
    as_product curl -fsS --unix-socket "$search_socket" http://localhost/config |
      jq -e '[.engines[].name] as $names | ($names | length) > 300
        and ([("baidu", "bing", "startpage", "mojeek", "piped.music", "z-library")] - $names) == []
        and ([("youtube_api", "braveapi", "ahmia", "elasticsearch")] - $names | length) == 4
        and ([.plugins[].name] | index("tracker_url_remover") == null)' >/dev/null
  }
  check "SearXNG answers in its sandbox with the release's engines and plugins" searxng_config
  # Radio Browser looks its servers up in DNS as SearXNG starts; after that
  # nothing goes out until someone searches.
  sleep 15
  started=$(systemctl show -p IPEgressPackets --value anas-search)
  sleep 15
  check "SearXNG sends nothing while nobody searches" \
    test "$(systemctl show -p IPEgressPackets --value anas-search)" = "$started"
  check "SearXNG logs no error for the Product Service's requests" \
    test "$(journalctl -u anas-search -b -o cat --no-pager | grep -c 'ERROR' || true)" = 0
fi
if [[ "${ANAS_SYSTEM_TEST_SEARCH:-}" != real ]]; then
  # search_probe HOST PORT: what the stand-in, in web search's sandbox, got
  # when it connected there; direct_probe the same from outside any sandbox.
  # systemd drops the filtered packets, so a denied address times out.
  cat > /tmp/connect-probe.py <<'PY'
import errno, socket, sys
try:
    socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=2).close()
    print("connected")
except TimeoutError:
    print("timeout")
except OSError as error:
    print("denied" if error.errno == errno.EPERM else errno.errorcode.get(error.errno or 0, "error"))
PY
  search_probe() {
    as_product curl -fsS --unix-socket "$search_socket" "http://localhost/probe?host=$1&port=$2" | jq -r .result
  }
  direct_probe() { python3 /tmp/connect-probe.py "$1" "$2"; }
  # An address of each range the service must not reach, on this machine,
  # with something listening there, so that only the filter keeps it out.
  # 93.184.216.34 stands for a public address, which the filter lets through.
  for address in 10.99.0.1 172.16.99.1 192.168.99.1 100.64.99.1 169.254.99.1 192.168.77.53 93.184.216.34; do
    ip address add "$address/32" dev lo
  done
  ip -6 address add fd00::99/128 dev lo
  python3 -c '
import socket, threading
def serve(family, address):
    listener = socket.socket(family, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if family == socket.AF_INET6:
        listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    listener.bind((address, 7777))
    listener.listen()
    while True:
        listener.accept()[0].close()
threading.Thread(target=serve, args=(socket.AF_INET6, "::"), daemon=True).start()
serve(socket.AF_INET, "0.0.0.0")' &
  search_listener=$!
  container_address=$(hostname -I | cut -d ' ' -f 1)
  # shellcheck disable=SC2317,SC2329 # invoked through check
  kept_out() { # HOST PORT: reachable directly, not from web search's sandbox
    [[ "$(direct_probe "$1" "$2")" == connected ]] && [[ "$(search_probe "$1" "$2")" =~ ^(timeout|denied)$ ]]
  }
  for target in 127.0.0.1:8080 "[::1]:7777" "$container_address:7777" 10.99.0.1:7777 172.16.99.1:7777 \
    192.168.99.1:7777 100.64.99.1:7777 169.254.99.1:7777 "[fd00::99]:7777"; do
    host=${target%:*}
    host=${host//[\[\]]/}
    check "web search cannot reach $target" kept_out "$host" "${target##*:}"
  done
  restart_web_search
  check "web search may reach a public address" test "$(search_probe 93.184.216.34 7777)" = connected
  # The count the real mode expects to stay at zero sees that connection.
  check "web search's IP traffic is counted" test "$(systemctl show -p IPEgressPackets --value anas-search)" -gt 0
  dns_server=$(awk '$1 == "nameserver" { print $2; exit }' /etc/resolv.conf)
  # shellcheck disable=SC2317,SC2329 # invoked through check
  dns_allowed() { systemctl show -p IPAddressAllow --value anas-search | grep -Fqw "$1"; }
  check "web search may reach this machine's DNS server $dns_server" dns_allowed "$dns_server"
  # dhcpcd rewrites /etc/resolv.conf when the lease changes.
  check "web search cannot reach 192.168.77.53 before it is a DNS server" kept_out 192.168.77.53 7777
  cp /etc/resolv.conf /tmp/resolv.conf.before-search
  printf 'nameserver 192.168.77.53\n' >> /etc/resolv.conf
  for _ in $(seq 1 20); do
    systemctl show -p IPAddressAllow --value anas-search | grep -Fq 192.168.77.53 && break
    sleep 0.5
  done
  check "web search follows a new DNS server" test "$(search_probe 192.168.77.53 7777)" = connected
  cat /tmp/resolv.conf.before-search > /etc/resolv.conf
  kill "$search_listener"
  for address in 10.99.0.1 172.16.99.1 192.168.99.1 100.64.99.1 169.254.99.1 192.168.77.53 93.184.216.34; do
    ip address del "$address/32" dev lo
  done
  ip -6 address del fd00::99/128 dev lo
  # The running Product Service, with its own groups and SearXNG's secret.
  # shellcheck disable=SC2317,SC2329 # invoked through check
  product_search() {
    curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
      -d '{"q":"system test","category":"web"}' "$api/api/v1/web-search/query" |
      jq -se '[.[].results[].title] == ["System test: system test"]
        and [.[].unresponsive[]] == ["百度"] and .[-1].pending == 0' >/dev/null
  }
  check "a search reaches the stand-in through the Product Service" product_search
fi
# The administrator's switch: the Host Agent writes its file and stops the
# service, and the unit's condition keeps it stopped across restarts and
# reinstalls (checked again after the upgrade below).
# shellcheck disable=SC2317,SC2329 # invoked through check
web_search_switch() {
  curl -fsS -o /dev/null -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
    -X PUT -d "{\"enabled\":$1,\"torrents\":false}" "$api/api/v1/web-search"
}
check "an administrator turns web search off" web_search_switch false
# The Host Agent does not wait for the stop; SearXNG takes a moment.
for _ in $(seq 1 40); do [[ "$(systemctl is-active anas-search || true)" == inactive ]] && break; sleep 0.5; done
check "turning it off stops the service and leaves the Host Agent's file" \
  test "$(systemctl is-active anas-search || true)" = inactive -a -f /var/lib/a-nas-host/web-search-disabled
systemctl restart anas-search
check "web search stays stopped while turned off" test "$(systemctl is-active anas-search || true)" = inactive
check "an administrator turns web search on" web_search_switch true
for _ in $(seq 1 40); do systemctl is-active --quiet anas-search && break; sleep 0.5; done
check "turning it on starts the service" systemctl is-active --quiet anas-search
# Web search that cannot start fails no upgrade: here its DNS helper fails,
# and the product's own services run.
install -d /etc/systemd/system/anas-search-dns.service.d
printf '[Service]\nExecStart=\nExecStart=/bin/false\n' > /etc/systemd/system/anas-search-dns.service.d/system-test-broken.conf
check "an upgrade finishes when web search cannot start" reinstall search-broken
for unit in anas-host-agent anas-photos anas-api anas-shares; do
  check "the product's services run after that upgrade: $unit" systemctl is-active --quiet "$unit"
done
rm /etc/systemd/system/anas-search-dns.service.d/system-test-broken.conf
systemctl daemon-reload
# Started over and over while broken, it has hit systemd's start limit.
systemctl reset-failed anas-search-dns.service anas-search-dns.path
systemctl restart anas-search-dns.path
systemctl start anas-search-dns.service
systemctl restart anas-search.service
