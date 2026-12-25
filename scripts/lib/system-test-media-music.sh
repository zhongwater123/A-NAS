# shellcheck shell=bash
# Inputs from scripts/system-test.sh and the preceding scenarios.
: "${api?}" "${data?}" "${shared?}" "${clip?}"
: "${owner_csrf?}" "${owner_private?}" "${alice_csrf?}" "${alice_private?}" "${alice_library?}"

# --- Media center (ADR 0017): files are read as the user through the File
# Broker; FFmpeg runs in a per-connection worker without network, data volume
# or Product Service state.
check "the package turns the FFmpeg worker socket on" test -L /usr/lib/systemd/system/sockets.target.wants/anas-ffmpeg.socket
check "the Product and Photo Services reach the FFmpeg worker socket" \
  test "$(stat -c '%a %U %G' /run/a-nas-ffmpeg/ffmpeg.sock)" = "660 root a-nas-photos"
# Photo Service also uses the same descriptor-only worker socket.
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=160x120:rate=12:duration=1 -c:v libx264 /tmp/photo.mov
live_photo=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -F file=@/tmp/photo.png -F motion=@/tmp/photo.mov "$api/api/v1/photos/libraries/$alice_library/live-photos" | jq -r '.id' || true)
check "photo service imports both Live Photo originals through the isolated worker" test -n "$live_photo"
check "photo service streams browser-compatible motion" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/photos/assets/$live_photo/motion/play")" = 200
check "administrator cannot read private motion without a viewing grant" \
  test "$(status_of -b /tmp/owner.jar "$api/api/v1/photos/assets/$live_photo/motion")" = 404
movies_dir=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d '{"parentId":"","name":"Movies"}' "$api/api/v1/spaces/$shared/directories" | jq -r .id || true)
ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=640x360:rate=25:duration=6 -f lavfi -i sine=duration=6 \
  -c:v libx264 -pix_fmt yuv420p -c:a ac3 /tmp/heat.mkv
check "the isolated FFmpeg worker takes frames and assembles a faststart film" python3 - <<'PY'
import json
import shutil
import socket
import struct
import subprocess
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory


def read_exact(stream, size):
    data = stream.read(size)
    assert len(data) == size, (len(data), size)
    return data


def message(stream):
    size, = struct.unpack("!I", read_exact(stream, 4))
    return read_exact(stream, size)


def request(op, paths, **params):
    body = json.dumps(dict(op=op, ack=True, **params)).encode()
    packet = struct.pack("!I", len(body)) + body
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(60)
        conn.connect("/run/a-nas-ffmpeg/ffmpeg.sock")
        with ExitStack() as files:
            fds = [files.enter_context(path.open("rb")).fileno() for path in paths]
            sent = conn.sendmsg([packet], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack(f"{len(fds)}i", *fds))])
        conn.sendall(packet[sent:])
        with conn.makefile("rb") as stream:
            ack = json.loads(message(stream))
            assert ack.get("accepted"), ack
            response = json.loads(message(stream))
            assert response.get("ok"), response
            if op != "frames":
                return read_exact(stream, response["size"])
            for _ in params["times"]:
                assert message(stream).startswith(b"\xff\xd8")
            assert message(stream) == b""
            trailer = json.loads(message(stream))
            assert trailer.get("ok") and len(trailer["blur"]) == len(params["times"]), trailer


with TemporaryDirectory() as temporary:
    work = Path(temporary)
    source, segment, film = (work / name for name in ("source.mkv", "segment.ts", "film.mp4"))
    shutil.copyfile("/tmp/heat.mkv", source)
    source.chmod(0o600)
    request("frames", [source], times=[0.5, 1.5], format="jpeg", width=256, quality=3, blur=True)
    segment.write_bytes(request("segment", [source], start=0.5, frames=30, offset=0))
    segment.chmod(0o600)
    data = request("assemble", [segment, source], frames=30, created="2026-08-04T10:30:00Z")
    assert 0 < data.index(b"moov") < data.index(b"mdat")
    film.write_bytes(data)
    probe = subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames",
        "-of", "csv=p=0", str(film),
    ])
    assert probe.strip() == b"30", probe
PY
curl -fsS -o /dev/null -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -F "parentId=$movies_dir" \
  -F "file=@/tmp/heat.mkv;filename=Heat (1995).mkv" "$api/api/v1/spaces/$shared/uploads" || true
# Ordinary file previews use the same sandbox without creating a media library.
video_file=$(curl -fsS -b /tmp/owner.jar "$api/api/v1/spaces/$shared/entries?parentId=$movies_dir" | jq -r '.items[0].id')
check "file management renders a video thumbnail" test "$(status_of -b /tmp/alice.jar "$api/api/v1/files/$video_file/preview?size=thumbnail")" = 200
# The preview must survive a Product Service restart even when decoding is
# unavailable. This also exercises the production state-directory permissions.
curl -fsS -b /tmp/alice.jar -D /tmp/video-preview.headers "$api/api/v1/files/$video_file/preview?size=thumbnail" -o /tmp/video-preview.jpg
preview_etag=$(sed -n 's/^[Ee][Tt][Aa][Gg]: //p' /tmp/video-preview.headers | tr -d '\r')
check "file previews return an ETag" test -n "$preview_etag"
check "file preview cache is private to Product Service" test "$(stat -c '%a %U' /var/lib/a-nas/file-previews)" = "700 a-nas"
systemctl stop anas-ffmpeg.socket
systemctl restart anas-api
for _ in $(seq 1 100); do curl -fsS "$api/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
check "video preview survives restart without the decoder" \
  curl -fsS -b /tmp/alice.jar "$api/api/v1/files/$video_file/preview?size=thumbnail" -o /tmp/video-preview-restarted.jpg
check "persisted video preview is unchanged" cmp /tmp/video-preview.jpg /tmp/video-preview-restarted.jpg
check "unchanged video preview revalidates with 304" \
  test "$(status_of -b /tmp/alice.jar -H "If-None-Match: $preview_etag" "$api/api/v1/files/$video_file/preview?size=thumbnail")" = 304
systemctl start anas-ffmpeg.socket
ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=orange:s=640x480 -frames:v 1 /tmp/preview.png
heif-enc -o /tmp/preview.heic /tmp/preview.png >/tmp/heif-encode.log 2>&1
heif_file=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -F 'parentId=' \
  -F 'file=@/tmp/preview.heic;filename=preview.HEIC' "$api/api/v1/spaces/$shared/uploads" | jq -r .id)
for preview_size in thumbnail preview; do
  check "file management renders HEIC $preview_size under DynamicUser" \
    curl -fsS -b /tmp/alice.jar "$api/api/v1/files/$heif_file/preview?size=$preview_size" -o /tmp/heif-preview.png
  check "the HEIC $preview_size is a PNG" test "$(od -An -tx1 -N8 /tmp/heif-preview.png | tr -d ' \n')" = 89504e470d0a1a0a
done
curl -fsS -b /tmp/alice.jar "$api/api/v1/files/$heif_file/content" -o /tmp/heif-original.heic
check "HEIC download remains the original" cmp /tmp/preview.heic /tmp/heif-original.heic
check "Product Service cannot open the HEIC source itself" denied a-nas cat "$data/spaces/shared/preview.HEIC"

# The services take turns from shared slots before they connect (issue #168):
# with every slot held elsewhere, a preview waits for one instead of failing.
check "the FFmpeg worker's slots are open to its callers only" \
  test "$(stat -c '%a %U %G' /run/a-nas-ffmpeg/slots):$(find /run/a-nas-ffmpeg/slots -type f -perm 0440 | wc -l)" = "750 root a-nas-photos:8"
# Each account with the groups its unit gives it.
for account in a-nas:a-nas-photos,a-nas-shares a-nas-photos:a-nas-photos a-nas-shares:a-nas-photos; do
  check "${account%%:*} can take a FFmpeg worker slot" \
    setpriv --reuid="${account%%:*}" --regid="${account%%:*}" --groups="${account#*:}" flock -n /run/a-nas-ffmpeg/slots/7 true
done
check "all FFmpeg workers share one memory limit" test \
  "$(systemctl show -p Slice --value anas-ffmpeg@slot-check.service):$(systemctl show -p MemoryMax --value system-anasffmpeg.slice)" = "system-anasffmpeg.slice:3221225472"
ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=teal:s=320x240 -frames:v 1 /tmp/slots.png
heif-enc -o /tmp/slots.heic /tmp/slots.png >/tmp/heif-encode.log 2>&1
slots_file=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -F 'parentId=' \
  -F 'file=@/tmp/slots.heic;filename=slots.HEIC' "$api/api/v1/spaces/$shared/uploads" | jq -r .id)
slot_holders=()
for slot in 0 1 2 3 4 5 6 7; do
  flock -n -o "/run/a-nas-ffmpeg/slots/$slot" sleep 60 &
  slot_holders+=("$!")
done
sleep 0.5
# Only someone waiting can take the top slot: neither streams nor background
# work reach it.
(sleep 2; kill "${slot_holders[7]}") &
slot_releaser=$!
waited_from=$(date +%s%N)
slot_status=$(status_of -b /tmp/alice.jar "$api/api/v1/files/$slots_file/preview?size=thumbnail")
waited_ms=$(( ($(date +%s%N) - waited_from) / 1000000 ))
kill "${slot_holders[@]:0:7}" 2>/dev/null || true
wait "${slot_holders[@]}" "$slot_releaser" 2>/dev/null || true
check "a preview waits for a slot other processes hold, then renders" test "$slot_status:$((waited_ms >= 1500))" = "200:1"

media_library=$(curl -fsS -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d "{\"name\":\"Movies\",\"kind\":\"movies\",\"spaceId\":\"$shared\",\"folderIds\":[\"$movies_dir\"]}" \
  "$api/api/v1/media/libraries" | jq -r .id || true)
check "the administrator creates a shared media library" test -n "$media_library" -a "$media_library" != null
check "a member cannot create a shared media library" test "$(status_of -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" \
  -H 'Content-Type: application/json' -d "{\"name\":\"Mine\",\"kind\":\"movies\",\"spaceId\":\"$shared\",\"folderIds\":[\"$movies_dir\"]}" \
  "$api/api/v1/media/libraries")" = 403
film_duration=0
for _ in $(seq 1 60); do
  film_duration=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/media/titles?category=movie" | jq -r '.items[0].duration // 0' || echo 0)
  [[ "$film_duration" != 0 ]] && break
  sleep 1
done
film=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/media/titles?category=movie" | jq -r '.items[0].id' || true)
check "the member sees the scanned film" test "$(curl -fsS -b /tmp/alice.jar "$api/api/v1/media/videos/$film" | jq -r .title)" = Heat
check "the FFmpeg worker reads the film's duration in its sandbox" test "${film_duration%.*}" -ge 5
check "the member plays the original with range requests" \
  test "$(status_of -b /tmp/alice.jar -H 'Range: bytes=0-99' "$api/api/v1/media/videos/$film/file")" = 206
check "the FFmpeg worker converts the film to fragmented MP4" bash -c \
  "curl -s --max-time 60 -b /tmp/alice.jar '$api/api/v1/media/videos/$film/stream?mode=transcode&start=1&audio=0&quality=original' | head -c 64 | grep -aq ftyp"
check "the FFmpeg worker takes a frame of the film" bash -c \
  "for _ in \$(seq 1 30); do [[ \$(curl -s -o /dev/null -w '%{http_code}' -b /tmp/alice.jar '$api/api/v1/media/artwork/$film/thumb') == 200 ]] && exit 0; sleep 1; done; exit 1"
check "Product Service account cannot read the film itself" denied a-nas cat "$data/spaces/shared/Movies/Heat (1995).mkv"

# --- Music (ADR 0018) indexes the same files in place and has the shared
# FFmpeg worker probe and decode the formats browsers cannot play.
ffmpeg -hide_banner -loglevel error -f lavfi -i sine=frequency=440:duration=5 -c:a wavpack \
  -metadata title=Aria -metadata artist=Quartet /tmp/aria.wv
curl -fsS -o /dev/null -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -F "parentId=" \
  -F "file=@/tmp/aria.wv;filename=aria.wv" "$api/api/v1/spaces/$shared/uploads" || true
curl -fsS -o /dev/null -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -X POST "$api/api/v1/music/library/scan" || true
for _ in $(seq 1 60); do
  [[ "$(curl -fsS -b /tmp/alice.jar "$api/api/v1/music/library" | jq -r .scan.state || true)" == idle ]] && break
  sleep 1
done
song=$(curl -fsS -b /tmp/alice.jar "$api/api/v1/music/tracks" | jq -c '.items[] | select(.title == "Aria")' || true)
check "the member's music library holds the WavPack song with its tags" \
  test "$(jq -r '.artist + " " + (.transcode | tostring)' <<<"${song:-null}" 2>/dev/null)" = "Quartet true"
check "the FFmpeg worker reads the song's duration in its sandbox" test "$(jq -r '.durationMs // 0' <<<"${song:-null}" 2>/dev/null)" -ge 4900
check "the FFmpeg worker decodes the song to FLAC from a start position" bash -c \
  "curl -s --max-time 60 -b /tmp/alice.jar '$api/api/v1/music/tracks/$(jq -r .id <<<"${song:-null}" 2>/dev/null)/stream?start=1' | head -c 4 | grep -aq fLaC"
# --- Montage songs (#559): a member chooses a song for a project from her
# music library; the Product Service opens it through the File Broker as her
# and the montage service keeps a copy of its own. allin1 is not installed
# here, so the analysis waits for it.
for who in alice owner; do
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=330:duration=40 -c:a libmp3lame \
    -metadata title="Song of $who" "/tmp/$who-song.mp3"
done
curl -fsS -o /dev/null -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -F "file=@/tmp/alice-song.mp3;filename=song.mp3" \
  "$api/api/v1/spaces/$alice_private/uploads" || true
curl -fsS -o /dev/null -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -F "file=@/tmp/owner-song.mp3;filename=song.mp3" \
  "$api/api/v1/spaces/$owner_private/uploads" || true
track_of() { # JAR CSRF TITLE -> the track's ID once the library is scanned
  curl -fsS -o /dev/null -b "$1" -H "X-CSRF-Token: $2" -X POST "$api/api/v1/music/library/scan" || true
  for _ in $(seq 1 60); do
    [[ "$(curl -fsS -b "$1" "$api/api/v1/music/library" | jq -r .scan.state || true)" == idle ]] && break
    sleep 1
  done
  curl -fsS -b "$1" "$api/api/v1/music/tracks" | jq -r --arg title "$3" '[.items[] | select(.title == $title)][0].id'
}
alice_track=$(track_of /tmp/alice.jar "$alice_csrf" "Song of alice" || true)
owner_track=$(track_of /tmp/owner.jar "$owner_csrf" "Song of owner" || true)
song_project=$(curl -fsS -b /tmp/alice.jar -H "X-CSRF-Token: $alice_csrf" -H 'Content-Type: application/json' \
  -d "{\"requestKey\":\"system-test-song\",\"assetIds\":[\"$clip\"]}" "$api/api/v1/montage/projects" | jq -r .id || true)
put_song() { # JAR CSRF TRACK -> status
  status_of -X PUT -b "$1" -H "X-CSRF-Token: $2" -H 'Content-Type: application/json' -d "{\"trackId\":\"$3\"}" \
    "$api/api/v1/montage/projects/$song_project/song"
}
# A track that is not there answers 404 to anyone, so the refusal below says
# something only once the owner has played this track by its ID himself.
check "the owner plays his own song by its track ID" \
  test "$(status_of --max-time 60 -b /tmp/owner.jar "$api/api/v1/music/tracks/$owner_track/stream")" = 200
check "another member's song cannot be copied into her project" test "$(put_song /tmp/alice.jar "$alice_csrf" "$owner_track")" = 404
check "a member copies her own song into the montage center" test "$(put_song /tmp/alice.jar "$alice_csrf" "$alice_track")" = 200
check "the copy is the montage service's alone, named by its content" \
  bash -c "test \"\$(stat -c '%a %U' $data/montage/songs/*/audio)\" = '600 a-nas-montage' && cmp -s /tmp/alice-song.mp3 $data/montage/songs/*/audio"
check "the song waits for allin1, which is not installed" \
  test "$(curl -fsS -b /tmp/alice.jar "$api/api/v1/montage/projects/$song_project/song" | jq -r .state)" = analyzing
check "she listens to the copy with Range" \
  test "$(status_of -b /tmp/alice.jar -H 'Range: bytes=0-2' "$api/api/v1/montage/projects/$song_project/song/audio")" = 206
check "the montage account cannot read her space" denied a-nas-montage ls "$data/spaces/private/alice"
check "deleting the project removes the copy no project uses" \
  bash -c "[[ \$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -b /tmp/alice.jar -H 'X-CSRF-Token: $alice_csrf' '$api/api/v1/montage/projects/$song_project') == 204 ]] && ! compgen -G '$data/montage/songs/*/audio' >/dev/null"

# A probe in the FFmpeg worker's own unit, in place of the worker.
cat > /usr/local/lib/anas-ffmpeg-probe.py <<'PY'
import os, socket, sys
leaks = []
for family, kind in ((socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM), (socket.AF_NETLINK, socket.SOCK_DGRAM)):
    try:
        socket.socket(family, kind).close()
        leaks.append(f"opened a {family.name} socket")
    except OSError:
        pass
for path in ("/srv/a-nas/data", "/var/lib/a-nas", "/run/a-nas"):
    try:
        os.listdir(path)
        leaks.append(f"listed {path}")
    except OSError:
        pass
if not 61184 <= os.getuid() <= 65519:
    leaks.append(f"ran as UID {os.getuid()}")
print("; ".join(leaks) or "contained")
sys.exit(1 if leaks else 0)
PY
sed -e 's|^ExecStart=.*|ExecStart=/usr/bin/python3 /usr/local/lib/anas-ffmpeg-probe.py|' -e 's|^Type=.*|Type=oneshot|' \
  -e '/^StandardInput=/d' /usr/lib/systemd/system/anas-ffmpeg@.service > /etc/systemd/system/anas-ffmpeg-probe.service
systemctl daemon-reload
check "the media probe finds the network and data volume outside the sandbox" \
  finds /usr/local/lib/anas-ffmpeg-probe.py 'opened a AF_INET socket' 'listed /srv/a-nas/data'
check "the FFmpeg worker's sandbox has no network, data volume or Product Service state" \
  systemctl start anas-ffmpeg-probe.service
journalctl -u anas-ffmpeg-probe.service -o cat --no-pager | grep -E 'contained|opened|listed|ran as' | tail -n 1 || true

# Web search turned off before an upgrade stays off after it.
touch /var/lib/a-nas-host/web-search-disabled
systemctl stop anas-search
check "the release's packages install again over themselves" reinstall again
check "web search turned off stays off across an upgrade" test "$(systemctl is-active anas-search || true)" = inactive
rm -f /var/lib/a-nas-host/web-search-disabled
systemctl start anas-search
check "the upgrade copied the databases first" \
  test -n "$(find /var/backups/a-nas -path '*/system-disk/control.db')" -a -n "$(find "$data/.a-nas-backups" -path '*/photos/catalog.db')" \
  -a -n "$(find "$data/.a-nas-backups" -path '*/shares/catalog.db')" -a -n "$(find "$data/.a-nas-backups" -path '*/family/family.db')"
check "the databases' copies are root's alone" \
  test "$(stat -c '%U %a' /var/backups/a-nas):$(stat -c '%U %a' "$data/.a-nas-backups")" = 'root 700:root 700'
# The data volume's copies share the catalog's blocks: reflinked, not
# written again (btrfs).
check "the photo catalog's copy stays on the data volume" \
  test -z "$(find /var/backups/a-nas -name catalog.db)" -a "$(stat -f -c %T "$data/.a-nas-backups")" = btrfs
# A copy holds no -shm: SQLite rebuilds it from the log, and a stale one must
# never be restored.
check "the databases' copies leave out the log's index" \
  test -z "$(find /var/backups/a-nas "$data/.a-nas-backups" -name '*-shm')"
check "an upgrade keeps eight FFmpeg admission slots" test "$(find /run/a-nas-ffmpeg/slots -type f | wc -l)" = 8
check "music decodes through the worker after an upgrade" bash -c \
  "curl -s --max-time 60 -b /tmp/alice.jar '$api/api/v1/music/tracks/$(jq -r .id <<<"${song:-null}" 2>/dev/null)/stream?start=1' | head -c 4 | grep -aq fLaC"
