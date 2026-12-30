#!/usr/bin/env bash
# System test of the multi-user permission model. It installs the release's
# Debian packages with apt from a signed repository (ADR 0034) into a
# disposable Debian 13 container where systemd is PID 1, then checks every
# entry point that touches the data volume: Web files (File Broker workers), SMB, the photo API, the FFmpeg
# worker shared by the media center and music, the administrator terminal,
# the LAN Web entry that Caddy serves on port 80, the internet entry's
# HTTPS site, and the App Center's Docker and container agent. Unlike tests that start the daemons by hand, it runs them under
# the production sandboxes, so it catches a unit that takes the Host Agent's
# CAP_SETUID (issue #38).
#
# The repository holds three releases: the one under test, the "previous" one
# (the same programs at a lower version, without the Docker policy dependency,
# as before that policy existed) and a "next" one whose Product
# Service has one more database step (internal/accounts/rollbacktest.go). The
# test installs the previous release, upgrades to this one, and at the end
# upgrades to the next, rolls back to this one and to the previous, and
# upgrades again, as the runbooks' apt commands do. On success it writes
# build/.system-tested, which names the packages make release may publish.
#
# Usage: make packages && scripts/build-system-test-image.sh &&
#        scripts/system-test.sh [IMAGE]
# Needs Docker, Go, and flock. Prints PASS/FAIL lines and exits non-zero on any
# failure.
#
# The AI assistant (ai/assistant-spike/system-test.sh) runs on the content
# packages' stand-in Hermes; ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME naming the runtime.tar.gz
# ai/assistant/runtime.json pins adds its policy check and a real assistant against a scripted model.
#
# The content packages (scripts/build-content-packages.sh) are stand-ins:
# local AI runs on stand-in models and runtime with the Worker's fake
# providers, and web search on a stand-in for SearXNG
# (scripts/system-test-search.py). With ANAS_SYSTEM_TEST_CONTENT naming a
# release content store (D:\A-NAS-releases\content, laid out as
# scripts/build-content-packages.sh describes), it installs the real models
# and runtimes instead; SearXNG then starts without reaching any engine.
# Qdrant and the text reader's llama-server are always the real ones that
# scripts/fetch-qdrant.sh and scripts/fetch-llama.sh fetch, and so are Docker
# and Caddy, which the repository carries as A-NAS's does
# (scripts/fetch-upstream-packages.sh, ADR 0015).
set -euo pipefail

if [[ "${1:-}" != --inside ]]; then
  image=${1:-anas-systemd:trixie}
  repo=$(cd "$(dirname "$0")/.." && pwd)
  # The image and the assistant runtime must match this checkout, or the test
  # would run in an environment nobody built for it (scripts/check-system-test-env.sh).
  bash "$repo/scripts/check-system-test-env.sh" --image "$image" || exit 2
  shopt -s nullglob
  # The photo scoring module is not in the packages; its own script installs it (ADR 0037).
  [[ -x "$repo/build/anas-scoring" ]] || { echo "missing build/anas-scoring: run make build-binaries" >&2; exit 2; }
  # The temporary repository and the package receipt belong to one run.
  # Keep this lock file: unlinking it could let two callers lock different inodes.
  command -v flock >/dev/null || { echo "flock is needed to serialize system tests in this checkout" >&2; exit 2; }
  exec {system_test_lock}>>"$repo/build/.system-test.lock"
  flock -n "$system_test_lock" || { echo "cannot lock the checkout: another system test may already be running" >&2; exit 2; }
  real=()
  if [[ -n "${ANAS_SYSTEM_TEST_CONTENT:-}" ]]; then
    content=build/content-packages
    built=$(bash "$repo/scripts/build-content-packages.sh" "$repo/$content" "$ANAS_SYSTEM_TEST_CONTENT")
    real=(-e ANAS_SYSTEM_TEST_AI=real -e ANAS_SYSTEM_TEST_SEARCH=real)
  else
    content=build/stand-in-content
    built=$(bash "$repo/scripts/build-content-packages.sh" --stand-in "$repo/$content" "$repo/build")
  fi
  # The repository, signed with a key made for this run; GnuPG and aptly
  # run in the same image (scripts/apt-repository.sh).
  export IMAGE=$image
  work=$repo/build/system-test
  rm -rf -- "$work"
  mkdir -p "$work"
  trap 'rm -rf -- "$work"' EXIT
  # Use the builder's directory lock only to take a private copy and later
  # compare it. A rebuild could otherwise swap A for B during publication
  # and put A back before we check the receipt.
  mkdir "$work/packages"
  exec 9<"$repo/build/packages"
  flock -s 9
  cp --reflink=auto -- "$repo"/build/packages/*.deb "$work/packages/"
  exec 9<&-
  products=("$work"/packages/a-nas_*.deb)
  ((${#products[@]} == 1)) || { echo "build/packages needs exactly one a-nas package: run make packages" >&2; exit 2; }
  package_hashes() (
    cd "$1" || return
    local packages=(*.deb)
    ((${#packages[@]} > 0)) || return 1
    sha256sum -- "${packages[@]}"
  )
  package_hashes "$work/packages" >"$work/packages.before"
  version=$(dpkg-deb --field "${products[0]}" Version)
  bash "$repo/scripts/apt-repository.sh" key "$work/gnupg" >/dev/null
  # Exercise internal model packaging outside the signed repository.
  scorer=$(bash "$repo/scripts/build-content-packages.sh" --stand-in --aesthetic-scorer-only "$work/scorer" "$repo/build")
  dpkg-deb -x "$work/scorer/${scorer}_1_all.deb" "$work/scorer/files"
  scorer_sha=$(jq -er .sha256 "$repo/deploy/models/qwen35-4b-aesthetic-scorer.json")
  scorer_dir=$work/scorer/files/opt/a-nas/models/$scorer_sha
  [[ -s "$scorer_dir/model/head.pt" && -s "$scorer_dir/licenses/Qwen3.5-4B-LICENSE.txt" ]]
  bash "$repo/scripts/build-packages.sh" "$work/previous" "$version~previous" "$repo/build" >/dev/null
  # The old package boundary predates a-nas-docker-policy. A previous package
  # made entirely by today's builder would otherwise mask its removal on a
  # historical rollback. Keep the same programs for the database tests, but
  # give the previous host package that older dependency contract.
  legacy_host=$work/legacy-host
  dpkg-deb --raw-extract "$work/previous/a-nas-host_${version}~previous_all.deb" "$legacy_host"
  sed -i -E 's/, a-nas-docker-policy \(>= [^)]*\)//' "$legacy_host/DEBIAN/control"
  dpkg-deb --root-owner-group -Zxz --build "$legacy_host" "$work/previous/a-nas-host_${version}~previous_all.deb" >/dev/null
  # The previous release also came before VideoCut (ADR 0038): its
  # product package has no anas-videocut unit, so installing this release is
  # the first with it, and rolling back takes the unit away as a real older
  # release does. Its programs are this tree's, which need the VideoCut
  # account, so the account stays.
  legacy_product=$work/legacy-product
  previous_product=("$work"/previous/a-nas_*.deb)
  dpkg-deb --raw-extract "${previous_product[0]}" "$legacy_product"
  # This target predates the hotspot and has no matching radio package.
  sed -i '/^Suggests: a-nas-hotspot-radio/d' "$legacy_product/DEBIAN/control"
  rm "$legacy_product/usr/lib/systemd/system/anas-phone-hotspot.service" "$legacy_product/usr/lib/a-nas/phone-hotspot"
  # Nor has it the photo service's grant socket for VideoCut, the
  # VideoCut's socket for planning, or its planner.
  rm "$legacy_product/usr/lib/systemd/system/anas-videocut.service" \
    "$legacy_product/usr/lib/systemd/system/anas-videocut-planner.service" \
    "$legacy_product/usr/lib/systemd/system/multi-user.target.wants/anas-videocut-planner.service" \
    "$legacy_product/usr/lib/systemd/system/anas-videocut-assistant.socket" \
    "$legacy_product/usr/lib/systemd/system/sockets.target.wants/anas-videocut-assistant.socket" \
    "$legacy_product/usr/lib/systemd/system/multi-user.target.wants/anas-videocut.service" \
    "$legacy_product/usr/lib/systemd/system/anas-photos-grants.socket" \
    "$legacy_product/usr/lib/systemd/system/sockets.target.wants/anas-photos-grants.socket" \
    "$legacy_product/usr/lib/systemd/system/anas-videocut-compute.socket" \
    "$legacy_product/usr/lib/systemd/system/sockets.target.wants/anas-videocut-compute.socket" \
    "$legacy_product/usr/lib/systemd/system/anas-videocut-compute.service"
  sed -i -e '/systemctl stop anas-videocut-assistant\.socket/d' -e '/stop_writers anas-videocut-assistant\.socket/d' -e 's/ anas-videocut-assistant\.socket//g' \
    -e 's/ anas-videocut-planner\.service//g' -e '/anas-videocut-claim/d' -e '/^# VNAS runs while the administrator/,/^fi$/d' \
    -e 's/anas-videocut\.service//g' -e "s/ 'anas-videocut videocut\/videocut\.db videocut'//" -e 's/ a-nas-videocut:31005//' \
    -e 's/ anas-photos-grants\.socket//g' -e 's/ anas-videocut-compute\.\(socket\|service\)//g' \
    "$legacy_product"/DEBIAN/{preinst,postinst,prerm} "$legacy_product/usr/sbin/a-nas-check"
  sed -i -e '/^Sockets=anas-photos-grants\.socket$/d' -e 's/ anas-photos-grants\.socket//g' \
    "$legacy_product/usr/lib/systemd/system/anas-photos.service"
  # Its planning instance binds no planning round's job and token, nor makes the directory for them.
  sed -i '/anas-videocut-planner\/%i/d' "$legacy_product/usr/lib/systemd/system/anas-assistant-plan@.service"
  ! grep -rqE 'anas-videocut|anas-photos-grants' "$legacy_product/DEBIAN" "$legacy_product/usr/sbin/a-nas-check" \
    "$legacy_product/usr/lib/systemd/system" ||
    { echo "the previous release still names the VideoCut service or its grant socket" >&2; exit 2; }
  # Nor the shared workspace (ADR 0040). Its account stays for the same reason
  # as the VideoCut account's.
  rm "$legacy_product/usr/lib/systemd/system/anas-workspace.service" \
    "$legacy_product/usr/lib/systemd/system/multi-user.target.wants/anas-workspace.service"
  sed -i -e 's/ *anas-workspace\.service//g' -e "s/ 'anas-workspace workspace\/workspace\.db workspace'//" \
    -e 's/ a-nas-workspace:31004//' -e 's/ workspace\/workspace\.db//' \
    "$legacy_product"/DEBIAN/{preinst,postinst,prerm} "$legacy_product/usr/sbin/a-nas-check"
  ! grep -rqE 'anas-workspace|workspace\.db' "$legacy_product/DEBIAN" "$legacy_product/usr/sbin/a-nas-check" \
    "$legacy_product/usr/lib/systemd/system" ||
    { echo "the previous release still names the workspace service" >&2; exit 2; }
  dpkg-deb --root-owner-group -Zxz --build "$legacy_product" "${previous_product[0]}" >/dev/null
  install -d "$work/next-programs"
  cp "$repo/build/anas-host-agent" "$repo/build/anas-container-agent" "$work/next-programs/"
  (cd "$repo" && go build -tags rollbacktest -trimpath -ldflags "-X main.version=$version+next" \
    -o "$work/next-programs/anas-api" ./cmd/anas-api)
  bash "$repo/scripts/build-packages.sh" "$work/next" "$version+next" "$work/next-programs" >/dev/null
  # a-nas-host depends on the keyring at least at its own version.
  for release in "$version" "$version+next"; do
    bash "$repo/scripts/apt-repository.sh" keyring "$work/keyring" "$release" "$work/gnupg" >/dev/null
  done
  # Every package built in this run says how much it unpacks. A content package
  # the directory had already may be older than the field, so of those only the
  # ones build-content-packages.sh named as built are checked.
  content_debs=()
  for name in $built; do content_debs+=("$repo/$content/$name"_1_*.deb); done
  for deb in "$work"/packages/*.deb "$work"/next/*.deb "$work"/keyring/*.deb "$work"/scorer/*.deb \
    "${content_debs[@]}"; do
    size=$(dpkg-deb -f "$deb" Installed-Size)
    [[ "$size" =~ ^[1-9][0-9]*$ ]] || { echo "${deb##*/} has no usable Installed-Size" >&2; exit 2; }
  done
  upstream=$(bash "$repo/scripts/fetch-upstream-packages.sh")
  mapfile -t upstream <<<"$upstream"
  radio=$(bash "$repo/scripts/fetch-upstream-packages.sh" "$repo/build/upstream" "$repo/deploy/upstream/hotspot-radio-amd64.json")
  mapfile -t radio <<<"$radio"
  bash "$repo/scripts/apt-repository.sh" publish "$work/repository" dev "$work/gnupg" \
    "$work"/previous/a-nas{,-host}_*.deb "$work"/packages/a-nas{,-host,-docker-policy,-hotspot-radio}_*.deb \
    "$work"/next/a-nas{,-host,-docker-policy,-hotspot-radio}_*.deb \
    "$repo/$content"/*.deb "$work"/keyring/*.deb "${upstream[@]}" "${radio[@]}" >/dev/null
  assistant=()
  if [[ -n "${ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME:-}" ]]; then
    [[ -f "$ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME" ]] || { echo "ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME must name runtime.tar.gz" >&2; exit 2; }
    assistant=(-v "$ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME:/assistant-runtime.tar.gz:ro")
  fi
  name="anas-system-test-$$"
  docker run -d --name "$name" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /run/lock -v "$repo:/src:ro" -e ANAS_SYSTEM_TEST_REPOSITORY=/src/build/system-test/repository \
    -e "ANAS_SYSTEM_TEST_VERSION=$version" "${real[@]}" "${assistant[@]}" "$image" >/dev/null
  trap 'docker rm -f "$name" >/dev/null 2>&1; rm -rf -- "$work"' EXIT
  for _ in $(seq 1 60); do
    state=$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)
    [[ "$state" == running || "$state" == degraded ]] && break
    sleep 1
  done
  status=0
  rm -f "$repo/build/.system-tested"
  docker exec "$name" bash /src/scripts/system-test.sh --inside || status=$?
  if ((status == 0)); then
    exec 9<"$repo/build/packages"
    flock -s 9
    if package_hashes "$repo/build/packages" >"$work/packages.after" && cmp -s "$work/packages.before" "$work/packages.after"; then
      mv -fT -- "$work/packages.before" "$repo/build/.system-tested" || status=$?
    else
      echo "build/packages changed or could not be verified during the system test; rerun make system-test" >&2
      status=1
    fi
    exec 9<&-
  fi
  # The container goes with this script, so the logs a failed run gathered
  # come out first; CI uploads them (#318).
  if ((status != 0)); then
    rm -rf "$repo/build/system-test-logs"
    docker cp "$name:/var/tmp/system-test-logs" "$repo/build/system-test-logs" >/dev/null 2>&1 &&
      echo "the failed run's journal and logs are in build/system-test-logs" >&2
  fi
  exit "$status"
fi

if [[ $EUID -ne 0 || "$(cat /proc/1/comm)" != systemd || ! -f /.dockerenv ]]; then
  echo "run through scripts/system-test.sh, inside its disposable systemd container" >&2
  exit 2
fi

# Register before initialization so setup and first-install failures leave logs too.
failures=0
# A failed run's container is removed with it, so this prints what systemd
# reported and keeps the whole journal, the unit list and the installers' and
# services' logs for the outer script to copy out. They go to /var/tmp:
# /tmp is a tmpfs here, which docker cp does not see.
diagnose() {
  local status=$? logs=/var/tmp/system-test-logs
  ((status != 0 || failures != 0)) || return 0
  echo "=== the run failed: exit status $status, $failures failed checks"
  systemctl --failed --no-pager || true
  journalctl -b --no-pager -p warning -n 60 || true
  mkdir -p "$logs"
  journalctl -b --no-pager >"$logs/journal.txt" 2>&1 || true
  systemctl list-units --all --no-pager >"$logs/units.txt" 2>&1 || true
  cp /tmp/*.log "$logs/" 2>/dev/null || true
}
trap diagnose EXIT

# A Debian host's mounts are shared, so mounting or unmounting the data volume
# reaches the services' private mount namespaces; the container starts with
# private mounts, which would hide that.
mount --make-rshared /

# The release under test, the one before it and the next one, in the signed
# repository the outer script made, with the content packages, real or
# stand-ins.
# shellcheck source=lib/content.sh
. /src/scripts/lib/content.sh
repository=$ANAS_SYSTEM_TEST_REPOSITORY
version=$ANAS_SYSTEM_TEST_VERSION
previous=$version~previous
next=$version+next
# Each model role's manifest, as $ai/ROLE.json, for the checks below.
ai=/tmp/ai-manifests
install -d "$ai"
for role in "${ai_roles[@]}" "${aesthetic_role[@]}"; do
  cp "/src/deploy/models/${role##*:}.json" "$ai/${role%%:*}.json"
done
models_kept=$(for role in "${ai_roles[@]}"; do jq -r .sha256 "/src/deploy/models/${role##*:}.json"; done | sort -u | wc -l)
if [[ "${ANAS_SYSTEM_TEST_AI:-}" == real ]]; then
  detector_model="$(jq -r .name "$ai/detector.json")@$(jq -r .sha256 "$ai/detector.json" | cut -c1-12)+"
  face_model="$(jq -r .name "$ai/face-detector.json")@$(jq -r .sha256 "$ai/face-detector.json" | cut -c1-12)+"
  animal_model="$(jq -r .name "$ai/animal-embedder.json")@$(jq -r .sha256 "$ai/animal-embedder.json" | cut -c1-12)+"
  ocr_model="$(jq -r .name "$ai/ocr-model.json")@$(jq -r .sha256 "$ai/ocr-model.json" | cut -c1-12)+"
else
  # The stand-in models are random bytes: the Worker runs its fake providers.
  detector_model=fake-detector
  face_model=fake-faces
  animal_model=fake-animals
  ocr_model=fake-reader
  install -d /etc/systemd/system/anas-ai.service.d
  printf '[Service]\nExecStart=\nExecStart=/usr/lib/a-nas/ai/runtime/bin/python -m anas_ai.worker --fake --fake-detector --fake-faces --fake-animals --fake-reader\n' \
    > /etc/systemd/system/anas-ai.service.d/system-test.conf
fi
# AI starts once the photo library has gone unused for this long, so that the
# test sees a photo organised in the Worker's sandbox; and the photo service
# lets its vector index connection go after 5 idle seconds instead of a
# minute, so that the test sees the instance stop without waiting it out.
install -d /etc/systemd/system/anas-photos.service.d
printf '[Service]\nEnvironment=ANAS_PHOTOS_AI_QUIET_PERIOD=2s ANAS_PHOTOS_VECTOR_IDLE_TIMEOUT=5s\n' \
  > /etc/systemd/system/anas-photos.service.d/system-test.conf
# A deleted account is removed after 10 seconds instead of 30 days, so that
# the test sees it go (docs/specs/account-enable-and-delete.md).
install -d /etc/systemd/system/anas-api.service.d
printf '[Service]\nEnvironment=ANAS_ACCOUNT_DELETION_DELAY=10s\n' > /etc/systemd/system/anas-api.service.d/system-test.conf

# Web search (ADR 0030) runs a stand-in for SearXNG under the real unit and its
# sandbox (scripts/system-test-search.py), which the stand-in runtime holds.
# With the real runtime, SearXNG starts without reaching any engine.
if [[ "${ANAS_SYSTEM_TEST_SEARCH:-}" != real ]]; then
  install -d /etc/systemd/system/anas-search.service.d
  printf '[Service]\nExecStart=\nExecStart=/usr/lib/a-nas/search/runtime/bin/python /usr/lib/a-nas/search/runtime/stand-in.py /run/a-nas-search/search.sock\n' \
    > /etc/systemd/system/anas-search.service.d/system-test.conf
fi

# A data volume as storage initialization leaves it, mounted before the
# packages install, as on the Experimental NAS. Larger than the 10 GiB
# reserve; sparse, so it costs little disk.
truncate --size=64G /var/tmp/data.img
mkfs.btrfs --quiet /var/tmp/data.img
install -d /srv/a-nas/data
mount -o loop /var/tmp/data.img /srv/a-nas/data
btrfs subvolume create /srv/a-nas/data/spaces >/dev/null
volume_uuid=11111111-2222-4333-8444-555555555555
printf '{"filesystemUuid":"%s","formatVersion":1}\n' "$volume_uuid" > /srv/a-nas/data/.a-nas-volume.json

# The container has no disks of its own. Present a system disk and the
# loop-backed data volume as SATA disks at the lsblk boundary, the way the
# Experimental NAS shows them; everything above lsblk runs unchanged.
cat > /usr/local/sbin/lsblk <<'SHIM'
#!/bin/sh
cat <<'JSON'
{"blockdevices":[
  {"name":"sda","type":"disk","size":256060514304,"model":"System Test SSD","tran":"sata","rota":false,"rm":false,
   "fstype":null,"mountpoints":[null],"wwn":"0x5000000000000001","serial":"SYSTEM0001","children":[
    {"name":"sda1","type":"part","size":256059465728,"model":null,"tran":null,"rota":false,"rm":false,
     "fstype":"ext4","mountpoints":["/"],"wwn":"0x5000000000000001","serial":null}]},
  {"name":"sdb","type":"disk","size":68719476736,"model":"System Test HDD","tran":"sata","rota":true,"rm":false,
   "fstype":null,"mountpoints":[null],"wwn":"0x5000000000000002","serial":"DATA0001","children":[
    {"name":"sdb1","type":"part","size":68718428160,"model":null,"tran":null,"rota":true,"rm":false,
     "fstype":"btrfs","mountpoints":["/srv/a-nas/data"],"wwn":"0x5000000000000002","serial":null}]}
]}
JSON
SHIM
chmod 0755 /usr/local/sbin/lsblk
# The Host Agent derives disk IDs from the WWN (internal/hoststate/linux).
data_disk="disk:$(printf 'a-nas:disk:v1\0wwn:0x5000000000000002' | sha256sum | cut -c1-32)"

# A record of the Host Agent's as a release before issue #176 left it, in the
# Product Service's StateDirectory; the Host Agent moves it to its own.
install -d -m 0700 /var/lib/a-nas
printf '{\n  "legacy-app": 30000\n}\n' > /var/lib/a-nas/app-identities.json
chmod 0600 /var/lib/a-nas/app-identities.json
cp -p /var/lib/a-nas/app-identities.json /tmp/legacy-app-identities.json

iface=$(ip -o -4 route show to default | awk '{print $5; exit}')
ip=$(ip -o -4 addr show dev "$iface" | awk '{split($4, a, "/"); print a[1]; exit}')
# An installation from before the packages, as the Experimental NAS has it
# (scripts/install-v1.0.1-system-services.sh, removed): a release that
# /opt/a-nas/current names, units and links in /etc, and the environment files
# that hold this machine's settings, here the SMB interface. The first install
# takes over from it (deploy/debian/a-nas/DEBIAN/postinst) and writes
# site.conf from those files; its checks follow the definitions below.
install -d /opt/a-nas/releases/system-test-installer /etc/systemd/system/multi-user.target.wants \
  /etc/systemd/system/sockets.target.wants /etc/systemd/system/smbd.service.d
ln -s /opt/a-nas/releases/system-test-installer /opt/a-nas/current
install -d -m 0750 /etc/a-nas
printf '%s\n' 'ANAS_STATE_DIR=/var/lib/a-nas' "ANAS_SMB_INTERFACE=$iface" > /etc/a-nas/host-agent.env
printf '%s\n' 'ANAS_HTTP_ADDR=127.0.0.1:8080' 'ANAS_HOSTSTATE_MODE=agent' > /etc/a-nas/anas-api.env
for unit in anas-host-agent.service anas-api.service anas-search-dns.path anas-vectors-proxy@.socket; do
  sed 's|/usr/lib/a-nas|/opt/a-nas/current|g' "/src/deploy/systemd/system/$unit" > "/etc/systemd/system/$unit"
done
printf '[Service]\nRestart=on-failure\n' > /etc/systemd/system/smbd.service.d/a-nas-lan-address.conf
ln -s /etc/systemd/system/anas-host-agent.service /etc/systemd/system/multi-user.target.wants/
ln -s /etc/systemd/system/anas-api.service /etc/systemd/system/multi-user.target.wants/
ln -s /etc/systemd/system/anas-vectors-proxy@.socket /etc/systemd/system/sockets.target.wants/anas-vectors-proxy@a-nas-photos.socket
# The installer enabled the internet entry's tunnel when it turned the entry on.
ln -s /usr/lib/systemd/system/wg-quick@.service /etc/systemd/system/multi-user.target.wants/wg-quick@wg-anas.service
systemctl daemon-reload

# apt reads the A-NAS repository alone, as the deploy runbook adds it: the
# image's Debian sources would need the network, and every Debian package
# A-NAS depends on is installed already. Docker and Caddy come from the
# repository.
install -d /etc/apt/sources.list.d/disabled
mv /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/disabled/ 2>/dev/null || true
# The package starts the system update timer, whose runs would use apt
# beside the test's own; the test drives the update service through the
# Product Service instead (below), so the timer's first run comes after it.
install -d /etc/systemd/system/anas-update.timer.d
printf '[Timer]\nOnActiveSec=\nOnActiveSec=12h\nOnUnitInactiveSec=\nOnUnitInactiveSec=12h\n' \
  >/etc/systemd/system/anas-update.timer.d/system-test.conf
dpkg -i "$repository/pool/main/a/a-nas-archive-keyring/a-nas-archive-keyring_${version}_all.deb" >/tmp/keyring.log
sed -e "s|^URIs: .*|URIs: file:$repository|" -e 's|^Suites: .*|Suites: dev|' \
  /usr/share/doc/a-nas-archive-keyring/a-nas.sources >/etc/apt/sources.list.d/a-nas.sources
# apt_install VERSION NAME: the runbook's command for the product's packages
# at VERSION, which may be older; apt's output goes to /tmp/NAME.log.
apt_install() {
  apt-get update -qq >"/tmp/$2.log" 2>&1 &&
    apt-get install -y --no-install-recommends --allow-downgrades -o Dpkg::Options::=--force-confold \
      "a-nas=$1" "a-nas-host=$1" a-nas-docker-policy >>"/tmp/$2.log" 2>&1
}
# journal_mark: the cursor of the journal's last entry. What is read after it came
# later; a time to the second (--since) also takes what came earlier in the
# same second. export prints __CURSOR whatever --output-fields asks for. With
# no cursor it fails: every read after an empty mark would fail, and a check
# that a line is absent would pass without looking.
journal_mark() {
  local cursor
  cursor=$(journalctl -n 1 -o export --output-fields=__CURSOR --no-pager | sed -n 's/^__CURSOR=//p')
  [[ -n "$cursor" ]] || { echo "no journal cursor to mark" >&2; return 1; }
  printf '%s\n' "$cursor"
}
installed_at=$(journal_mark)
for release in "$previous" "$version"; do
  if ! apt_install "$release" "install-$release" || ! a-nas-check >"/tmp/check-$release.log" 2>&1; then
    tail -n 40 "/tmp/install-$release.log" "/tmp/check-$release.log"
    echo "FAIL apt installs A-NAS $release from the signed repository"
    exit 1
  fi
  echo "PASS apt installs A-NAS $release from the signed repository"
done

# Record the volume as storage initialization would have, so the Product
# Service's volume guard accepts it, then restart it to load the record. It
# creates its databases before it answers, so wait for that first. The share
# service restarts after it, as the package orders them: a restarted Product
# Service gives the share bridge a new generation, and until the share
# service's next check notices, every new share fails as withdrawn.
# shellcheck source=lib/system-test-health.sh
. /src/scripts/lib/system-test-health.sh
api=http://127.0.0.1:8080
wait_for_api "$api" 100 "before recording the data volume"
systemctl stop anas-shares anas-api
setpriv --reuid=a-nas --regid=a-nas --init-groups python3 - "$data_disk" "$volume_uuid" <<'PY'
import json, sqlite3, sys
disk, uuid = sys.argv[1], sys.argv[2]
now = "2026-10-08T00:00:00Z"
plan = {"id": "plan:system-test", "diskId": disk, "diskModel": "System Test HDD", "capacityBytes": 68719476736,
        "fingerprint": "", "signatures": [], "confirmationPhrase": "", "actions": [], "state": "succeeded",
        "createdAt": now, "expiresAt": now,
        "volume": {"id": "volume:data", "diskId": disk, "filesystemUuid": uuid, "state": "available"}}
db = sqlite3.connect("/var/lib/a-nas/storage.db")
db.execute("INSERT INTO storage_plans(id, document_json, updated_at) VALUES(?, ?, ?)", (plan["id"], json.dumps(plan), now))
db.commit()
PY
systemctl start anas-api anas-shares

# What quiet, fails and denied keep out of the output, shown when their check
# fails.
hidden=/tmp/system-test-hidden.log
# check NAME COMMAND...: runs the command and records the outcome. A failure
# also prints the command as it ran, which shows the values a test compared,
# and the end of what quiet or denied hid (#318).
check() {
  local name=$1 ran
  shift
  : >"$hidden"
  if "$@"; then
    echo "PASS $name"
  else
    echo "FAIL $name"
    failures=$((failures + 1))
    ran=$(printf ' %q' "$@")
    echo "  ran:${ran:0:600}"
    if [[ -s "$hidden" ]]; then tail -n 20 "$hidden" | sed 's/^/  | /'; fi
  fi
}
# fails COMMAND...: the command fails, for any reason. A check that an account
# is refused access uses denied or cannot_create instead (#423).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
fails() { ! "$@" >>"$hidden" 2>&1; }
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
quiet() { "$@" >>"$hidden" 2>&1; }
# refused USER COMMAND...: USER's COMMAND fails for want of permission
# (EACCES), not for another reason such as a missing account or a crash.
# shellcheck disable=SC2317,SC2329 # invoked through denied (SC2317 in older shellcheck)
refused() {
  local user=$1 out
  shift
  if out=$(LC_ALL=C as "$user" "$@" 2>&1); then
    printf '%s\n(succeeded as %s)\n' "$out" "$user" >>"$hidden"
    return 1
  fi
  printf '%s\n' "$out" >>"$hidden"
  [[ $out == *'Permission denied'* ]]
}
# denied USER COMMAND... PATH: PATH exists, as root sees it, and USER is
# refused COMMAND on it for want of permission. A path that is not there
# fails the check rather than passing as refused (#423).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
denied() {
  if [[ ! -e ${!#} ]]; then
    echo "nothing at ${!#} to refuse" >>"$hidden"
    return 1
  fi
  refused "$@"
}
# cannot_create USER PATH: PATH's directory exists and PATH does not, and USER
# is refused creating PATH for want of permission.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
cannot_create() {
  if [[ ! -d ${2%/*} || -e $2 ]]; then
    echo "no directory ${2%/*}, or $2 is already there" >>"$hidden"
    return 1
  fi
  refused "$1" touch "$2" && [[ ! -e $2 ]]
}
# finds PROBE FINDING...: the sandbox probe PROBE, run here outside its
# sandbox, reports every FINDING. A probe that fails for another reason, such
# as an exception, does not pass (#423).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
finds() {
  local out finding
  out=$(python3 "$1" 2>&1) || true
  printf '%s\n' "$out" >>"$hidden"
  for finding in "${@:2}"; do
    [[ $out == *"$finding"* ]] || return 1
  done
}
# The Python that connects to the Unix socket named by its first argument.
unix_connect='import socket, sys; socket.socket(socket.AF_UNIX).connect(sys.argv[1])'
# running UNIT: the unit has a main process; otherwise prints its status.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
running() {
  local pid
  if pid=$(systemctl show -p MainPID --value "$1") && [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then
    return 0
  fi
  systemctl status --no-pager --lines=10 "$1"
  return 1
}
# journal_wait SECONDS MARK TEXT MATCH...: within SECONDS (0: one look), an
# entry after MARK that MATCH selects (-u UNIT or -t IDENTIFIER) says TEXT.
# Returns 1 when none does and 2 when the journal cannot be read. The log is
# read whole before grep looks: piped into grep -q, journalctl dies of SIGPIPE
# once grep stops at an early match, and pipefail reports the line missing.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
journal_wait() {
  local seconds=$1 mark=$2 text=$3 try log
  shift 3
  for ((try = 0; ; try++)); do
    log=$(journalctl "$@" --after-cursor "$mark" -o cat --no-pager) || return 2
    grep -qF -- "$text" <<<"$log" && return 0
    ((try < seconds * 2)) || return 1
    sleep 0.5
  done
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
journal_has() { journal_wait 0 "$2" "$3" -u "$1"; } # UNIT MARK TEXT: the unit logged TEXT after MARK
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
journal_shows() { journal_wait 180 "$2" "$3" -u "$1"; } # UNIT MARK TEXT: within three minutes; the vector sync waits, as AI work does, while the device's other work is under pressure
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
journal_lacks() { # UNIT MARK TEXT: the unit has not logged TEXT, and its journal could be read
  local status=0
  journal_has "$@" || status=$?
  ((status == 1))
}
# smbd_listens_only_on_its_interfaces: within 30 s, smbd listens on the SMB
# interface's address and on no wildcard address; otherwise prints where it
# listens. smbd tells systemd it is ready before it opens its listening
# sockets (source3/smbd/server.c: daemon_ready, then open_sockets_smbd).
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
smbd_listens_only_on_its_interfaces() {
  local listeners
  for _ in $(seq 1 30); do
    listeners=" $(ss -ltnH 'sport = :445' | awk '{print $4}' | paste -sd ' ') "
    if [[ $listeners == *" $ip:445 "* && $listeners != *" 0.0.0.0:445 "* && $listeners != *" [::]:445 "* && $listeners != *" *:445 "* ]]; then
      return 0
    fi
    sleep 1
  done
  echo "smbd listens on:$listeners" >>"$hidden"
  return 1
}
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
has_capabilities() {
  local pid cap_eff
  pid=$(systemctl show -p MainPID --value "$1")
  cap_eff=$(awk '/^CapEff:/ {print $2}' "/proc/$pid/status")
  (((16#$cap_eff >> 6 & 3) == 3))
}
# shellcheck disable=SC2317,SC2329 # invoked through refused (SC2317 in older shellcheck)
as() { local user=$1; shift; setpriv --reuid="$user" --regid="$user" --init-groups "$@"; }
owner_uid() { stat -c '%u' "$1"; }
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
in_trash() { # USER SPACE_DIR FILE: FILE's bytes are in USER's recycle bin
  find "$2/.a-nas-trash/$1" -type f -exec cmp -s "$3" {} \; -print | grep -q .
}
status_of() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
secret() { head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20; }
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
verified() { # UNIT_FILE...: systemd-analyze verify reports nothing, not even a warning
  local report
  report=$(systemd-analyze verify --man=no "$@" 2>&1) && [[ -z "$report" ]] && return
  printf '%s\n' "$report" >&2
  return 1
}
data=/srv/a-nas/data

# --- The first install took over from the installation before the packages.
check "the takeover wrote site.conf from the installer's environment files" \
  test "$(grep -cx "ANAS_SMB_INTERFACE=$iface" /etc/a-nas/site.conf):$(grep -c '^ANAS_HTTP_ADDR=' /etc/a-nas/site.conf)" = 1:0
check "the takeover moved the installer's units, drop-ins and environment files aside" \
  test ! -e /etc/systemd/system/anas-host-agent.service -a ! -e /etc/systemd/system/anas-vectors-proxy@.socket \
  -a ! -e /etc/systemd/system/smbd.service.d/a-nas-lan-address.conf -a ! -e /etc/a-nas/host-agent.env \
  -a ! -e /opt/a-nas/current -a -f /var/backups/a-nas/installer-layout/etc/systemd/system/anas-host-agent.service \
  -a -f /var/backups/a-nas/installer-layout/etc/a-nas/anas-api.env
check "no link the installer made is left in /etc" \
  test -z "$(find /etc/systemd/system -type l \( -name 'anas-*' -o -name 'wg-quick@wg-anas.service' \) -print)"
check "the vector index's socket is on after the takeover" \
  test "$(systemctl is-active anas-vectors-proxy@a-nas-photos.socket)" = active

# install_release NAME VERSION [APT_OPTION...]: installs the product's packages
# at VERSION with apt, as the runbook does; the content packages stay as they
# are. Then waits until the restarted Product Service answers and the photo
# service is ready again. apt's output goes to /tmp/NAME.log.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
install_release() {
  local since
  since=$(journal_mark) || return 1
  if ! apt-get install -y --no-install-recommends --allow-downgrades "${@:3}" \
    "a-nas=$2" "a-nas-host=$2" >"/tmp/$1.log" 2>&1; then
    echo "  apt failed; the end of /tmp/$1.log:"
    tail -n 30 "/tmp/$1.log" | sed 's/^/  | /'
    return 1
  fi
  for _ in $(seq 1 150); do
    curl -fsS "$api/healthz" >/dev/null 2>&1 && journal_has anas-photos "$since" 'photo service ready' && return
    sleep 0.2
  done
  echo "  apt finished, but the services were not ready within 30 seconds:"
  curl -sS -o /dev/null -w '  healthz answered %{http_code}\n' "$api/healthz" || true
  systemctl status --no-pager --lines=10 anas-api anas-photos | sed 's/^/  | /'
  return 1
}
# reinstall NAME [VERSION]: the same at this release's version unless given,
# and runs the packages' scripts as an upgrade does even over that version.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
reinstall() { install_release "$1" "${2:-$version}" --reinstall; }
# site_apply NAME: a-nas-site applies site.conf and internet.env, as the
# runbooks run it; its output goes to /tmp/NAME.log.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
site_apply() {
  if ! a-nas-site >"/tmp/$1.log" 2>&1; then
    echo "  a-nas-site failed; the end of /tmp/$1.log:"
    tail -n 30 "/tmp/$1.log" | sed 's/^/  | /'
    return 1
  fi
  for _ in $(seq 1 150); do curl -fsS "$api/healthz" >/dev/null 2>&1 && return; sleep 0.2; done
  return 1
}
# product_environment: the Product Service's environment as systemd gives it.
product_environment() { systemctl show -p Environment --value anas-api | tr ' ' '\n'; }

# --- The release as packaged (ADR 0034): every file as dpkg installed it, and
# the product's own health check.
# shellcheck disable=SC2046 # one word per package
check "dpkg finds every file of the release's packages as packaged" \
  test -z "$(dpkg --verify a-nas a-nas-host $(content_packages /src) 2>&1)"
check "a-nas-check finds the installed product working" quiet a-nas-check

# apt takes only what the signed index lists: a package changed on the way and
# an index changed after signing are refused (#171).
tampered=/var/tmp/tampered-repository
this_deb=$(cd "$repository" && find pool -name "a-nas_${version}_amd64.deb")
install -d "$tampered/$(dirname "$this_deb")"
cp -r "$repository/dists" "$tampered/"
cp "$repository/$this_deb" "$tampered/$this_deb"
printf x >>"$tampered/$this_deb"
sed -i "s|^URIs: .*|URIs: file:$tampered|" /etc/apt/sources.list.d/a-nas.sources
apt-get update -qq >/tmp/tampered.log 2>&1 || true
check "apt refuses a package that differs from the signed index" \
  fails apt-get install -y --reinstall --no-install-recommends "a-nas=$version"
sed -i 's/^\(SHA256:\)$/\1\n 0000000000000000000000000000000000000000000000000000000000000000 1 main\/binary-amd64\/Packages/' \
  "$tampered/dists/dev/InRelease"
# apt update keeps the index it had and exits 0, so the refusal shows only in
# its output.
# shellcheck disable=SC2317,SC2329 # invoked through check
index_refused() { apt-get update 2>&1 | tee -a "$hidden" | grep -Fq 'OpenPGP signature verification failed'; }
check "apt refuses an index changed after signing" index_refused
sed -i "s|^URIs: .*|URIs: file:$repository|" /etc/apt/sources.list.d/a-nas.sources
apt-get update -qq >/tmp/apt-update.log 2>&1
rm -rf "$tampered"

# --- The units as installed, with every drop-in, read by Debian 13's systemd
# as on the NAS (#278): each directive and value, and that each command exists.
# The image has no Wayland compositor: Cage, which the local console's unit
# starts, is a stand-in that only has to exist.
[[ -x /usr/bin/cage ]] || install -m 0755 /dev/null /usr/bin/cage
# The container agent's unit is left out: it needs Docker, which its runbook
# installs.
# shellcheck disable=SC2046 # unit files have no spaces
check "systemd accepts every installed A-NAS unit" \
  verified $(find /usr/lib/systemd/system -maxdepth 1 -name '*anas*' ! -name anas-container-agent.service -type f)

# --- smbd opens its listening sockets only when it starts, and a reload keeps
# them: under Debian's configuration, before the Host Agent writes A-NAS's, it
# listens on every address. The Host Agent's first Samba configuration
# restarts it, so that it listens only on the loopback and the SMB interface
# (docs/investigations/2026-11-04-smbd-starts-before-dhcp-address.md). Waiting
# for that restart also keeps it from landing on the checks below.
check "the Host Agent writes its Samba configuration once it serves" \
  journal_wait 60 "$installed_at" 'data volume reconciled' -u anas-host-agent
check "smbd then listens only on the loopback and SMB interface's addresses" smbd_listens_only_on_its_interfaces
check "Samba disables SMB3 directory leases for changes made through Web files (#9)" \
  test "$(testparm -s --parameter-name='smb3 directory leases' /etc/samba/smb.conf 2>/dev/null)" = No

# --- Every service runs under its production unit (issue #38).
# One unit per check: systemctl is-active A B succeeds when any of them is (#423).
for unit in anas-host-agent anas-photos anas-api anas-shares anas-family anas-videocut anas-workspace smbd; do
  check "services are active: $unit" systemctl is-active --quiet "$unit"
done
check "Host Agent keeps CAP_SETUID and CAP_SETGID" has_capabilities anas-host-agent
check "Host Agent proved it can start workers as users" \
  journal_has anas-host-agent "$installed_at" 'file broker identity switch verified'
# Hardening that everything below runs under (issue #166).
check "Host Agent holds only the capabilities its unit names" \
  test "$(awk '/^CapBnd:/ {print $2}' "/proc/$(systemctl show -p MainPID --value anas-host-agent)/status")" = 00000000012a00ff
check "Host Agent's memory and tasks are limited" \
  test "$(systemctl show -p MemoryMax --value anas-host-agent):$(systemctl show -p TasksMax --value anas-host-agent)" = 1073741824:512
# Its records live where only root can open them (issue #176).
check "Host Agent's state directory is root's alone" test "$(stat -c '%U:%G %a' /var/lib/a-nas-host)" = 'root:root 700'
check "Host Agent moved an older release's record into it" \
  cmp -s /tmp/legacy-app-identities.json /var/lib/a-nas-host/app-identities.json
check "the moved record is root's alone" \
  test "$(stat -c '%U:%G %a' /var/lib/a-nas-host/app-identities.json)" = 'root:root 600'
check "the record left the Product Service's directory" test ! -e /var/lib/a-nas/app-identities.json
check "Product Service cannot list the Host Agent's records" denied a-nas ls /var/lib/a-nas-host

# --- The local console (issue #174): an account of its own that cannot log
# in, starting the launcher the a-nas package installs. The container has no
# display, so the unit is installed but neither enabled nor started.
check "the local console runs as its own account" \
  test "$(systemctl show -p User --value anas-kiosk@tty1.service)" = a-nas-kiosk
check "the local console's account has no home and no login shell" \
  test "$(getent passwd a-nas-kiosk | cut -d: -f6-7)" = /nonexistent:/usr/sbin/nologin
check "the local console's account has no password" test "$(passwd -S a-nas-kiosk | cut -d ' ' -f 2)" = L
check "the local console's launcher is the package's" \
  cmp -s /usr/lib/a-nas/kiosk-launcher /src/scripts/run-kiosk.sh
check "the local console's launcher is root's" test "$(stat -c '%U %a' /usr/lib/a-nas/kiosk-launcher)" = 'root 755'
check "the local console cannot write the product's files" cannot_create a-nas-kiosk /usr/lib/a-nas/written-by-kiosk
# The account that copies the release's repository to the NAS, as anas-dev.
id anas-dev >/dev/null 2>&1 || useradd --create-home --shell /bin/bash anas-dev
# lacks_group ACCOUNT GROUP: ACCOUNT's groups can be read, and GROUP is not among them.
# shellcheck disable=SC2317,SC2329 # invoked through check (SC2317 in older shellcheck)
lacks_group() {
  local groups
  groups=$(id -nG "$1") || return 1
  [[ " $groups " != *" $2 "* ]]
}
check "the local console is not in the staging account's group" lacks_group a-nas-kiosk anas-dev
check "the package leaves the local console disabled" \
  test "$(systemctl is-enabled anas-kiosk@tty1.service 2>/dev/null)" = disabled
wait_for_api "$api" 50 "before creating the test accounts"

# --- Accounts: an administrator and a member, each with one Linux identity.
owner_password=$(secret)
alice_password=$(secret)
login() { # USER PASSWORD JAR -> CSRF token
  curl -fsS -c "$3" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$1\",\"password\":\"$2\"}" "$api/api/v1/session" | jq -r .csrfToken
}
owner_csrf=$(curl -fsS -c /tmp/owner.jar -H 'Content-Type: application/json' \
  -d "{\"username\":\"owner\",\"password\":\"$owner_password\"}" "$api/api/v1/setup/admin" | jq -r .csrfToken)
curl -fsS -o /dev/null -b /tmp/owner.jar -H "X-CSRF-Token: $owner_csrf" -H 'Content-Type: application/json' \
  -d "{\"username\":\"alice\",\"password\":\"$alice_password\"}" "$api/api/v1/users"
alice_csrf=$(login alice "$alice_password" /tmp/alice.jar)
owner_id=$(id -u owner)
alice_id=$(id -u alice)
check "accounts have A-NAS UIDs" test "$owner_id" -ge 20100 -a "$alice_id" -ge 20100 -a "$owner_id" -ne "$alice_id"

# --- smbd listens only on the addresses present when it starts, so it waits
# for the SMB interface's IPv4 address and tries again until it is there
# (docs/investigations/2026-11-04-smbd-starts-before-dhcp-address.md).
check "systemd accepts smbd with a-nas-generator's drop-in" verified /usr/lib/systemd/system/smbd.service
check "smbd waits for the SMB interface's address" \
  grep -Fq "show dev $iface scope global" <<<"$(systemctl show -p ExecStartPre --value smbd)"
check "smbd starts again after a failed start" test "$(systemctl show -p Restart --value smbd)" = on-failure
# The same wait on an interface whose address comes late, as from DHCP at boot.
late_dropin=/etc/systemd/system/smbd.service.d/zz-system-test-late-address.conf
ip link add anas-late0 type veth peer name anas-late1
install -d /etc/systemd/system/smbd.service.d
ip link set anas-late0 up
# The product waits 20 s for the address and tries again 5 s later; the
# test's copy waits 5 s and tries again after 1 s.
{
  sed -e "s/\b$iface\b/anas-late0/g" -e 's/timeout 20 sh/timeout 5 sh/' /run/systemd/generator/smbd.service.d/a-nas-lan-address.conf
  echo 'RestartSec=1s'
} >"$late_dropin"
check "the test's copy of smbd's address wait is shorter" grep -Fq 'timeout 5 sh' "$late_dropin"
systemctl daemon-reload
# As at a boot without the network cable: /run starts empty, systemd-tmpfiles
# creates what the packages declare, and smbd, which creates /run/samba only
# once it runs, cannot start. The Host Agent, ordered after smbd, starts when
# smbd's first try fails, and must start even so
# (docs/investigations/2026-11-30-host-agent-needs-run-samba-before-smbd.md).
systemctl stop anas-host-agent smbd
rm -rf /run/samba
systemd-tmpfiles --create --prefix=/run/samba
cold_start_at=$(journal_mark)
systemctl start --no-block anas-host-agent
sleep 3
check "smbd does not start before the interface has an address" test "$(systemctl is-active smbd)" = activating
for _ in $(seq 1 30); do (($(systemctl show -p NRestarts --value smbd) > 0)) && break; sleep 1; done
check "smbd tries again while the address is missing" test "$(systemctl show -p NRestarts --value smbd)" -gt 0
check "the Host Agent starts and reconciles while smbd cannot start" \
  journal_wait 30 "$cold_start_at" 'data volume reconciled' -u anas-host-agent
ip address add 192.0.2.10/24 dev anas-late0
for _ in $(seq 1 10); do systemctl is-active --quiet smbd && break; sleep 1; done
check "smbd starts once the interface has an address" systemctl is-active --quiet smbd
# The Host Agent's sandbox sees the directory smbd now uses, writable: a
# read-only one fails every Samba command with "Unable to initialize
# messaging context".
check "the Host Agent's Samba commands reach smbd that started after it" \
  quiet nsenter --target "$(systemctl show -p MainPID --value anas-host-agent)" --mount smbcontrol smbd ping
rm -f "$late_dropin"
ip link delete anas-late0
systemctl daemon-reload
systemctl restart smbd
check "smbd listens on the SMB interface's address" smbd_listens_only_on_its_interfaces

space_of() { curl -fsS -b "$1" "$api/api/v1/spaces" | jq -r --arg kind "$2" '[.items[] | select(.kind == $kind)][0].id'; }
upload() { # JAR CSRF SPACE FILE NAME -> file ID
  curl -fsS -b "$1" -H "X-CSRF-Token: $2" -F "file=@$4;filename=$5" "$api/api/v1/spaces/$3/uploads" | jq -r .id
}
entries() { curl -fsS -b "$1" "$api/api/v1/spaces/$2/entries" | jq -r '.items[].name'; }
owner_private=$(space_of /tmp/owner.jar private)
alice_private=$(space_of /tmp/alice.jar private)
shared=$(space_of /tmp/alice.jar shared)

# Run in order in this shell. Later scenarios use earlier fixtures, and
# check accumulates failures here. Keep each source outside conditionals
# so an unexpected command failure still aborts the run.
# shellcheck source=lib/system-test-web.sh
. /src/scripts/lib/system-test-web.sh
# shellcheck source=lib/system-test-storage.sh
. /src/scripts/lib/system-test-storage.sh
# shellcheck source=lib/system-test-photos-compute.sh
. /src/scripts/lib/system-test-photos-compute.sh
# shellcheck source=lib/system-test-ai-search.sh
. /src/scripts/lib/system-test-ai-search.sh
# shellcheck source=lib/system-test-media-music.sh
. /src/scripts/lib/system-test-media-music.sh
# shellcheck source=lib/system-test-accounts.sh
. /src/scripts/lib/system-test-accounts.sh
# shellcheck source=lib/system-test-content.sh
. /src/scripts/lib/system-test-content.sh
# shellcheck source=lib/system-test-internet.sh
. /src/scripts/lib/system-test-internet.sh

# --- The AI assistant's sandbox on the package's accounts, spaces and ACLs (#115).
# shellcheck disable=SC1091 # sourced from the mounted checkout
. /src/ai/assistant-spike/system-test.sh
# shellcheck disable=SC1091 # sourced from the mounted checkout
. /src/ai/assistant-spike/disable-system-test.sh
# The assistant's tests bound the Host Agent's change socket over the sandboxes' empty mount
# point on the host itself, to call it as alice; on a device only each sandbox binds it. The
# package's tmpfiles.d, which every install below applies, wants the empty file there.
umount /run/anas-change-agent/agent.sock 2>/dev/null || true

# shellcheck source=lib/system-test-upgrade.sh
. /src/scripts/lib/system-test-upgrade.sh

# --- Last, because other services keep the detached volume busy: the
# unmount reaches the photo service's private mount namespace, and it stops
# serving from the lost store instead of following the path.
lost_at=$(journal_mark)
umount --lazy "$data"
check "photo service notices the data volume is gone" journal_wait 15 "$lost_at" 'photo store lost' -u anas-photos
check "photos answer unavailable while the volume is gone" \
  test "$(status_of -b /tmp/alice.jar "$api/api/v1/photos/libraries")" = 503

echo "failures=$failures"
[[ $failures -eq 0 ]]
