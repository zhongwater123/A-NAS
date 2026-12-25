"""Copies colleagues' photos off the experimental NAS for the team-library round.

Colleagues upload to their own private photo library (or private space) and reply
which of the two they agree to have copied this round. Those replies go into a
participants file, one record per person:

    {"round": "2026-12", "participants": [
      {"person": "P1", "account": "<username>", "consent": "agreed", "sources": ["library"]},
      {"person": "P2", "account": "<username>", "consent": "agreed", "sources": ["library", "space"]},
      {"person": "P3", "account": "<username>", "consent": "declined", "sources": []}]}

fetch-all copies only the agreed records and only the sources each one names; the
reason shown in the audit log and to the colleague names the round and that source.
An administrator runs it with their own account: for each source it opens
Administrative Viewing Mode on that member (read-only, 24 hours, audited, the owner
notified), walks every directory, saves each original unchanged under
teamlib/P<n>/ and writes manifest.csv with its SHA-256, size, capture time and GPS,
then ends the viewing. Nobody's password but the administrator's is needed, and that
one is asked for at the prompt, never taken from the command line or stored.

    python -m eval.memories_teamlib_fetch members --url http://<nas> --admin <name>
    python -m eval.memories_teamlib_fetch fetch-all --url http://<nas> --admin <name> --participants round.json
    python -m eval.memories_teamlib_fetch fetch --url http://<nas> --admin <name> --member <username> --person P1
    python -m eval.memories_teamlib_fetch check

A rerun keeps what is already saved with the size the NAS reports and, for a
Live Photo, both its still and its MOV (a MOV paired later is fetched), so an
interrupted copy resumes. The username behind each P<n> is kept only in
teamlib/people.json, never in the manifest, code or reports. The manifest is still
personal data: relpath and original_name keep the folder and file names the member
gave, and GPS has six decimals. Where the copy lives, who sees it and when it is
deleted is in docs/decisions/2026-12-22-team-photo-library-data-handling.md.

The product serves its LAN over HTTP (ADR 0012), so the administrator's password
crosses the network in the clear: run this on the NAS's own trusted network only,
and use https:// where the NAS has it.
"""

import argparse
import collections
import contextlib
import csv
import datetime
import getpass
import hashlib
import http.cookiejar
import json
import math
import os
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from PIL import Image

from eval import datasets

DEFAULT_OUT = os.path.join(datasets.ROOT, "teamlib")
SOURCES = {"library": "相册", "space": "私人空间里的照片和视频"}
MEDIA = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".mp4", ".mov", ".3gp", ".webm", ".mkv", ".avi", ".mts", ".m2ts"}
VIDEO = {".mp4", ".mov", ".3gp", ".webm", ".mkv", ".avi", ".mts", ".m2ts"}
FIELDS = ["relpath", "original_name", "source", "source_id", "media_type", "kind", "heic", "pair", "size",
          "sha256", "api_taken_at", "exif_taken_at", "offset", "camera", "lat", "lon", "gps_from", "fetched_at"]
CHUNK = 1 << 20


class NasError(RuntimeError):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}: {body[:300]}")
        self.status = status


class Client:
    """A signed-in session against the product API: a cookie plus the CSRF token.

    Written by hand because the repository generates Go and TypeScript clients from
    api/openapi.yaml and no Python one, and this one-off tool reads eleven routes.
    A test checks every route it calls against that contract."""

    def __init__(self, base, timeout=120):
        self.base = base.rstrip("/")
        self.timeout = timeout
        self.csrf = None
        self.user = None
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(self, method, path, body=None, params=None):
        url = self.base + path + ("?" + urllib.parse.urlencode(params) if params else "")
        data = None if body is None else json.dumps(body).encode()
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if method != "GET" and self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        request = urllib.request.Request(url, data=data, method=method, headers=headers)  # noqa: S310  the NAS the user names
        try:
            return self.opener.open(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            raise NasError(error.code, error.read().decode("utf-8", "replace")) from None

    def json(self, method, path, body=None, params=None):
        with self.request(method, path, body, params) as response:
            raw = response.read()
        return json.loads(raw) if raw else None

    def login(self, username, password):
        session = self.json("POST", "/api/v1/session", {"username": username, "password": password})
        self.csrf = session["csrfToken"]
        self.user = session["user"]
        return self.user

    def save(self, path, dest, listed=None):
        """Streams one download to dest (via a temporary name); returns (sha256, size, content type).
        A download cut short (reading in chunks raises nothing), or not of the size the NAS listed,
        is removed and raises ConnectionError. A Live Photo's ZIP is larger than the listed still."""
        digest, size = hashlib.sha256(), 0
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        part = dest + ".part"
        with self.request("GET", path) as response, open(part, "wb") as file:
            kind = response.headers.get("Content-Type", "").split(";")[0].strip()
            expected = {int(response.headers["Content-Length"])} if response.headers["Content-Length"] else set()
            if listed is not None and kind != "application/zip":
                expected.add(int(listed))
            while chunk := response.read(CHUNK):
                digest.update(chunk)
                size += len(chunk)
                file.write(chunk)
        if expected - {size}:
            os.remove(part)
            raise ConnectionError(f"{path}: {size} bytes arrived, {sorted(expected)} expected; run it again")
        os.replace(part, dest)
        return digest.hexdigest(), size, kind


def signed_in(user):
    role = user.get("role", "?")
    note = "" if role == "admin" else "（不是管理员：列账号、开查看模式都会被拒，请换管理员账号）"
    return f"已登录：{user.get('username')}，角色 {role}{note}"


def find_member(client, username):
    users = client.json("GET", "/api/v1/users")["items"]
    match = [u for u in users if u["username"] == username]
    if not match:
        raise SystemExit(f"no account named {username!r}; `members` lists them")
    return match[0]


def reason_for(scope, round_name=""):
    """The audit reason for one viewing: the round, if any, and the one source the member agreed to."""
    return f"回忆评测{f'（{round_name}）' if round_name else ''}：本人已同意导出其{SOURCES[scope]}做本地评估"


def load_participants(path):
    """(round, [record]) from a participants file, checked: each record names a P<n>, an account, its
    consent this round and the sources it covers; P<n> and accounts once each; an agreed record names at
    least one source. Records not agreed are kept (and skipped by fetch-all), so the file is the whole round."""
    with open(path, encoding="utf-8") as file:
        data = json.load(file)
    round_name = data.get("round") if isinstance(data, dict) else None
    records = data.get("participants") if isinstance(data, dict) else None
    if not isinstance(round_name, str) or not round_name.strip() or not isinstance(records, list):
        raise SystemExit(f"{path}: write {{\"round\": ..., \"participants\": [...]}}")
    seen_people, seen_accounts = set(), set()
    for n, record in enumerate(records, 1):
        where = f"{path}: participant {n}"
        person, account = record.get("person"), record.get("account")
        if not (isinstance(person, str) and person.startswith("P") and person[1:].isdigit()):
            raise SystemExit(f"{where}: person is P1, P2, ...")
        if not isinstance(account, str) or not account:
            raise SystemExit(f"{where}: account is the member's username")
        if record.get("consent") not in ("agreed", "declined", "pending"):
            raise SystemExit(f"{where}: consent is agreed, declined or pending")
        sources = record.get("sources")
        if not isinstance(sources, list) or not set(sources) <= set(SOURCES) or len(set(sources)) != len(sources):
            raise SystemExit(f"{where}: sources is a list of {', '.join(SOURCES)}")
        if record["consent"] == "agreed" and not sources:
            raise SystemExit(f"{where}: agreed to nothing; name the sources, or write declined")
        if person in seen_people or account in seen_accounts:
            raise SystemExit(f"{where}: each P<n> and each account once")
        seen_people.add(person)
        seen_accounts.add(account)
    return round_name.strip(), records


def start_viewing(client, user_id, password, scope, reason):
    """Opens Administrative Viewing Mode; None when one is already open (409)."""
    try:
        return client.json("POST", f"/api/v1/users/{user_id}/viewing",
                           {"password": password, "reason": reason, "scope": scope})
    except NasError as error:
        if error.status == 409:
            return None
        raise


def end_viewing(client, grant_id):
    try:
        client.json("DELETE", f"/api/v1/viewing/{grant_id}")
    except NasError as error:
        if error.status != 404:
            raise


def library_items(client, user_id):
    """(relative path, item) for every asset of the member's private library, through every directory and page."""
    libraries = client.json("GET", "/api/v1/photos/libraries")["items"]
    found = [lib for lib in libraries if lib["kind"] == "private" and lib.get("ownerUserId") == user_id]
    if not found:
        raise SystemExit("the member's private library is not visible: is the viewing open, with scope library?")
    library = found[0]

    def walk(directory_id, prefix):
        cursor = None
        while True:
            params = {"limit": 500, **({"directoryId": directory_id} if directory_id else {}),
                      **({"cursor": cursor} if cursor else {})}
            page = client.json("GET", f"/api/v1/photos/libraries/{library['id']}/entries", params=params)
            for directory in page.get("directories", []):
                yield from walk(directory["id"], [*prefix, directory["name"]])
            for asset in page.get("assets", []):
                if not asset.get("trash"):
                    yield "/".join([*prefix, asset["name"]]), asset
            cursor = page.get("next")
            if not cursor:
                return

    return library, walk(None, [])


def space_items(client, user_id):
    """(relative path, entry) for every photo or video file in the member's private space."""
    spaces = client.json("GET", "/api/v1/spaces")["items"]
    found = [s for s in spaces if s["kind"] == "private" and s.get("ownerUserId") == user_id]
    if not found:
        raise SystemExit("the member's private space is not visible: is the viewing open, with scope space?")
    space = found[0]

    def walk(parent_id, prefix):
        params = {"parentId": parent_id} if parent_id else None
        for entry in client.json("GET", f"/api/v1/spaces/{space['id']}/entries", params=params)["items"]:
            if entry["kind"] == "directory":
                yield from walk(entry["id"], [*prefix, entry["name"]])
            elif os.path.splitext(entry["name"])[1].lower() in MEDIA:
                yield "/".join([*prefix, entry["name"]]), entry

    return space, walk(None, [])


def _ratio(value):
    """A rational as a float; None for 0/0 (some phones write the GPS tags without a fix), inf or junk."""
    try:
        number = float(value)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    return number if math.isfinite(number) else None


def _degrees(dms, ref):
    parts = [_ratio(v) for v in (dms or ())]
    if len(parts) != 3 or None in parts:
        return None
    value = parts[0] + parts[1] / 60 + parts[2] / 3600
    return -value if ref in ("S", "W") else value


def _exif_time(value):
    """'YYYY:MM:DD HH:MM:SS' (EXIF) or an ISO string -> 'YYYY-MM-DD HH:MM:SS'; None for anything that is
    not a real time: a camera's blank '    :  :     :  :  ', out-of-range fields, 0000 or Go's zero time 0001."""
    if not isinstance(value, str):
        return None
    text = value.strip().strip("\x00").strip()[:19]
    for layout in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            when = datetime.datetime.strptime(text, layout)
        except ValueError:
            continue
        return None if when.year <= 1 else when.strftime("%Y-%m-%d %H:%M:%S")
    return None


def _text(value):
    return value.strip().strip("\x00").strip() if isinstance(value, str) else ""


def file_exif(path):
    """What the saved file's EXIF says: taken (local 'YYYY-MM-DD HH:MM:SS'), offset ('+08:00'),
    lat, lon and camera ('Make Model'); None or '' where it says nothing. HEIC needs pillow-heif;
    without it a HEIC reads as empty and the NAS metadata stands in."""
    empty = {"taken": None, "offset": "", "lat": None, "lon": None, "camera": ""}
    try:
        if os.path.splitext(path)[1].lower() in (".heic", ".heif"):
            import pillow_heif
            pillow_heif.register_heif_opener()
        with Image.open(path) as image:
            exif = image.getexif()
    except Exception:  # noqa: BLE001  any unreadable file just has no EXIF here
        return empty
    sub = exif.get_ifd(0x8769)
    gps = exif.get_ifd(0x8825)
    lat, lon = _degrees(gps.get(2), gps.get(1)), _degrees(gps.get(4), gps.get(3))
    if lat is None or lon is None or (lat == 0 and lon == 0):
        lat = lon = None
    make, model = _text(exif.get(0x010F)), _text(exif.get(0x0110))
    return {"taken": _exif_time(sub.get(0x9003) or exif.get(0x0132)), "offset": _text(sub.get(0x9011)),
            "lat": lat, "lon": lon, "camera": model if make and model.startswith(make) else f"{make} {model}".strip()}


def nas_exif(metadata):
    """The same fields from the NAS's /metadata (it reads HEIC too): {location, exif: {ifd0, exif, gps}}.
    Tag names are matched case-insensitively and only plain string values are taken."""
    tags = {}
    for part in ("ifd0", "exif"):
        block = ((metadata or {}).get("exif") or {}).get(part)
        if isinstance(block, dict):
            tags.update({k.lower(): v for k, v in block.items()})
    make, model = _text(tags.get("make")), _text(tags.get("model"))
    location = (metadata or {}).get("location") or {}
    return {"taken": _exif_time(tags.get("datetimeoriginal")), "offset": _text(tags.get("offsettimeoriginal")),
            "lat": location.get("latitude"), "lon": location.get("longitude"),
            "camera": model if make and model.startswith(make) else f"{make} {model}".strip()}


def local_path(person_dir, relpath):
    """Where a file the NAS lists is saved. The names come from the NAS, so one that would
    leave person_dir (.., an absolute path, a drive) or that Windows reads as a path (a
    backslash) is refused with a ValueError."""
    parts = relpath.split("/")
    if any(part in ("", ".", "..") or "\\" in part or "\0" in part or os.path.splitdrive(part)[0] for part in parts):
        raise ValueError(f"unsafe name from the NAS: {relpath!r}")
    root = os.path.abspath(person_dir)
    path = os.path.abspath(os.path.join(root, *parts))
    if os.path.commonpath([root, path]) != root:
        raise ValueError(f"unsafe name from the NAS: {relpath!r}")
    return path


def same_file(relpath):
    """What two names of one file have in common: macOS and Windows keep A.jpg and a.jpg in one
    file, and macOS also é.jpg written with one character and with two."""
    return unicodedata.normalize("NFC", relpath).casefold()


def unique(relpath, taken):
    """relpath, numbered when taken (names as same_file gives them) already has it: the second
    file would overwrite the first."""
    if same_file(relpath) not in taken:
        return relpath
    stem, ext = os.path.splitext(relpath)
    n = 2
    while same_file(f"{stem} ({n}){ext}") in taken:
        n += 1
    return f"{stem} ({n}){ext}"


def whole(person_dir, row):
    """Whether the file of a manifest row is there, at the size recorded for it."""
    path = os.path.join(person_dir, row["relpath"])
    return os.path.exists(path) and os.path.getsize(path) == int(row["size"])


def read_manifest(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8", newline="") as file:
        return list(csv.DictReader(file))


def write_manifest(path, rows):
    os.makedirs(os.path.dirname(path), exist_ok=True)  # an empty library saves no file that would make it
    part = path + ".part"
    with open(part, "w", encoding="utf-8", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(sorted(rows, key=lambda r: r["relpath"]))
    os.replace(part, path)


def live_parts(item):
    """The Live Photo parts the NAS has for an asset: still and MOV once a MOV is paired to it, which can
    happen after the still was copied (same asset id, same still size); none for anything else."""
    return {"live_photo", "live_video"} if (item.get("motion") or {}).get("kind") == "live-photo" else set()


def fetch(client, user_id, person_dir, scope, log=print):
    """Saves every original the viewing shows into person_dir; returns (saved, kept, refused) counts.
    refused are the files whose name local_path does not accept."""
    manifest_path = os.path.join(person_dir, "manifest.csv")
    rows = read_manifest(manifest_path)
    for r in rows:  # a manifest from before the check may hold a camera's blank time: no time
        r["exif_taken_at"] = _exif_time(r.get("exif_taken_at")) or ""
    done = collections.defaultdict(list)  # (source, asset id) -> its rows: a Live Photo has a still and a MOV
    for r in rows:
        done[(r["source"], r["source_id"].split("#")[0])].append(r)
    taken = {same_file(r["relpath"]) for r in rows}
    _owner, items = library_items(client, user_id) if scope == "library" else space_items(client, user_id)
    items = list(items)
    saved = kept = refused = 0
    for relpath, item in items:
        source = "library" if scope == "library" else "space"
        old = done.pop((source, item["id"]), [])
        if old and all(whole(person_dir, r) for r in old) and \
                sum(int(r["size"]) for r in old if "#" not in r["source_id"]) in (0, int(item["sizeBytes"])) and \
                live_parts(item) == {r["kind"] for r in old if r["kind"] in ("live_photo", "live_video")}:
            kept += 1
            continue
        try:
            local_path(person_dir, relpath)
        except ValueError as error:
            refused += 1
            log(f"  skipped, {error}")
            continue
        for r in old:
            rows.remove(r)
            taken.discard(same_file(r["relpath"]))
        relpath = unique(relpath, taken)
        dest = local_path(person_dir, relpath)
        url = (f"/api/v1/photos/assets/{item['id']}/download" if scope == "library"
               else f"/api/v1/files/{item['id']}/content")
        sha, size, kind = client.save(url, dest, item["sizeBytes"])
        now = datetime.datetime.now(datetime.UTC).isoformat(timespec="seconds")
        nas = nas_exif(None)
        if scope == "library" and not item.get("video"):
            with contextlib.suppress(NasError):
                nas = nas_exif(client.json("GET", f"/api/v1/photos/assets/{item['id']}/metadata"))
        motion = (item.get("motion") or {}).get("kind")
        media = item.get("mediaType") or kind
        role = ("video" if item.get("video") or os.path.splitext(relpath)[1].lower() in VIDEO
                else "motion_photo" if motion == "motion-photo"
                else "live_photo" if motion == "live-photo" else "photo")
        files = [(relpath, dest, sha, size, media, item["id"], role, "")]
        if kind == "application/zip":  # a Live Photo: its still and its MOV, both unchanged
            files = []
            archive_path = dest + ".livephoto.zip"  # out of the way: the still inside usually has dest's name
            os.replace(dest, archive_path)
            dest = archive_path
            with zipfile.ZipFile(dest) as archive:
                for member in archive.infolist():
                    inner = unique(os.path.dirname(relpath) + "/" + os.path.basename(member.filename)
                                   if os.path.dirname(relpath) else os.path.basename(member.filename), taken)
                    try:
                        inner_dest = local_path(person_dir, inner)
                    except ValueError as error:
                        refused += 1
                        log(f"  skipped, {error}")
                        continue
                    data = archive.read(member)
                    with open(inner_dest, "wb") as file:
                        file.write(data)
                    taken.add(same_file(inner))
                    is_mov = os.path.splitext(inner)[1].lower() in VIDEO
                    files.append((inner, inner_dest, hashlib.sha256(data).hexdigest(), len(data),
                                  "video/quicktime" if is_mov else media, f"{item['id']}#{len(files)}",
                                  "live_video" if is_mov else "live_photo", item["id"]))
            os.remove(dest)
        for rel, path, file_sha, file_size, file_media, source_id, file_role, pair in files:
            is_video = os.path.splitext(rel)[1].lower() in VIDEO
            local = nas_exif(None) if is_video else file_exif(path)
            if not is_video and not local["taken"] and not local["lat"]:  # unreadable here (HEIC): the NAS's
                local = {**nas, "lat": None, "lon": None}
            lat, lon, gps_from = local["lat"], local["lon"], "file" if local["lat"] is not None else ""
            if lat is None and not is_video and nas["lat"] is not None:
                lat, lon, gps_from = nas["lat"], nas["lon"], "nas"
            rows.append({"relpath": rel, "original_name": os.path.basename(rel), "source": source,
                         "source_id": source_id, "media_type": file_media, "kind": file_role,
                         "heic": "yes" if os.path.splitext(rel)[1].lower() in (".heic", ".heif") else "no",
                         "pair": pair, "size": file_size, "sha256": file_sha,
                         "api_taken_at": known_time(item.get("takenAt")), "exif_taken_at": local["taken"] or "",
                         "offset": local["offset"] or ("" if is_video else "无偏移"), "camera": local["camera"],
                         "lat": "" if lat is None else f"{lat:.6f}", "lon": "" if lon is None else f"{lon:.6f}",
                         "gps_from": gps_from, "fetched_at": now})
            taken.add(same_file(rel))
        saved += 1
        if saved % 50 == 0:
            write_manifest(manifest_path, rows)
            log(f"  {saved} saved, {kept} already there")
    gone = retire(person_dir, rows, "library" if scope == "library" else "space", {item["id"] for _, item in items})
    if gone:
        log(f"  {gone} files no longer on the NAS moved out of the copy")
    write_manifest(manifest_path, rows)
    return saved, kept, refused


def retire(person_dir, rows, source, listed):
    """Rows whose asset the NAS no longer lists (deleted, often before a re-upload) leave the manifest;
    their files move to <out>-removed/P<n>/, kept rather than deleted."""
    out = os.path.dirname(os.path.abspath(person_dir))
    removed = os.path.join(os.path.dirname(out), os.path.basename(out) + "-removed", os.path.basename(person_dir))
    gone = [r for r in rows if r["source"] == source and r["source_id"].split("#")[0] not in listed]
    for r in gone:
        rows.remove(r)
        path = os.path.join(person_dir, *r["relpath"].split("/"))
        if os.path.exists(path):
            target = os.path.join(removed, *r["relpath"].split("/"))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            os.replace(path, target)
    if gone:
        write_manifest(os.path.join(removed, "manifest.csv"), read_manifest(os.path.join(removed, "manifest.csv")) + gone)
    return len(gone)


def known_time(value):
    """The NAS writes Go's zero time, 0001-01-01T00:00:00Z, for a photo whose capture time it could not read."""
    return "" if not value or value.startswith("0001-01-01") else value


def summary(person_dir):
    """Counts for check: photos, videos, with a capture time, with GPS, days covered."""
    rows = read_manifest(os.path.join(person_dir, "manifest.csv"))
    photos = [r for r in rows if not r["media_type"].startswith("video/")]
    timed = [r for r in photos if known_time(r["api_taken_at"]) or r["exif_taken_at"]]
    located = [r for r in photos if r["lat"]]
    days = sorted({(known_time(r["api_taken_at"]) or r["exif_taken_at"])[:10] for r in timed})
    return {"photos": len(photos), "videos": len(rows) - len(photos), "with_time": len(timed),
            "with_gps": len(located), "days": len(days), "first": days[0] if days else "",
            "last": days[-1] if days else "", "bytes": sum(int(r["size"]) for r in rows)}


def load_people(out):
    path = os.path.join(out, "people.json")
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as file:
        return json.load(file)


def save_people(out, people):
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "people.json"), "w", encoding="utf-8", newline="\n") as file:
        json.dump(people, file, ensure_ascii=False, indent=1)


def run_fetch(args, password=None, log=print, client=None):
    """As the administrator through Administrative Viewing Mode, or (--as-member) signed in as the
    member, where their own library and space are visible without any viewing. A client already
    signed in as the administrator (fetch-all) is reused."""
    as_member = getattr(args, "as_member", False)
    account = args.member if as_member else args.admin
    if password is None:
        password = getpass.getpass(f"{account} 的密码：" if as_member else f"{account} 的管理员密码：")
    if client is None:
        client = Client(args.url)
        user = client.login(account, password)
        log(signed_in(user))
    else:
        user = client.user
    member = user if as_member else find_member(client, args.member)
    own = member["id"] == (user or {}).get("id")  # the administrator's own library needs no viewing
    people = load_people(args.out)
    owner = [p for p, v in people.items() if v.get("userId") == member["id"]]
    if owner and owner[0] != args.person:
        raise SystemExit(f"{args.member} is already {owner[0]} in people.json")
    if args.person in people and people[args.person].get("userId") != member["id"]:
        raise SystemExit(f"{args.person} already belongs to someone else in people.json")
    people[args.person] = {"username": member["username"], "userId": member["id"]}
    save_people(args.out, people)
    grant = None
    if not as_member and not own:
        grant = start_viewing(client, member["id"], password, args.scope, args.reason or reason_for(args.scope))
        log(f"{args.person}: viewing {'opened' if grant else 'already open'} ({args.scope})")
    try:
        saved, kept, refused = fetch(client, member["id"], os.path.join(args.out, args.person), args.scope, log)
    finally:
        if grant and not args.keep_viewing:
            end_viewing(client, grant["id"])
            log(f"{args.person}: viewing ended")
    stats = summary(os.path.join(args.out, args.person))
    log(f"{args.person}: {saved} saved, {kept} already there, {refused} refused for their names; {json.dumps(stats, ensure_ascii=False)}")
    return stats


def run_fetch_all(args, password=None, log=print):
    """Every agreed participant in turn, each source they agreed to and no other, with one administrator
    sign-in; one failure does not stop the rest."""
    round_name, records = load_participants(args.participants)
    agreed = [r for r in records if r["consent"] == "agreed"]
    for record in records:
        if record["consent"] != "agreed":
            log(f"{record['person']}: {record['consent']} this round, skipped")
    password = password if password is not None else getpass.getpass(f"{args.admin} 的管理员密码：")
    client = Client(args.url)
    log(signed_in(client.login(args.admin, password)))
    failed = []
    for record in agreed:
        person = record["person"]
        for scope in record["sources"]:
            one = argparse.Namespace(**{**vars(args), "member": record["account"], "person": person, "scope": scope,
                                        "reason": reason_for(scope, round_name), "as_member": False})
            try:
                run_fetch(one, password, log, client)
            except (NasError, OSError, SystemExit) as error:
                failed.append(f"{person}:{scope}")
                log(f"{person} ({scope}): failed: {error}")
    for record in records:  # copies from an earlier round that this round does not cover are left as they are
        rows = read_manifest(os.path.join(args.out, record["person"], "manifest.csv"))
        allowed = set(record["sources"]) if record["consent"] == "agreed" else set()
        outside = collections.Counter(r["source"] for r in rows if r["source"] not in allowed)
        for source, count in sorted(outside.items()):
            log(f"{record['person']}: {count} files from {source} are not agreed this round; set them aside by hand")
    run_check(args.out, log)
    if failed:
        log(f"failed: {', '.join(failed)}; rerun the same command, what is saved is kept")
    return failed


def run_check(out, log=print):
    people = sorted(p for p in os.listdir(out) if os.path.exists(os.path.join(out, p, "manifest.csv"))) \
        if os.path.isdir(out) else []
    if not people:
        log(f"no manifest under {out}")
        return {}
    log(f"{'人':<4}{'照片':>6}{'视频':>6}{'有时间':>8}{'有GPS':>8}{'天数':>6}  时间范围")
    result = {}
    for person in people:
        s = summary(os.path.join(out, person))
        result[person] = s
        warn = "  ← GPS 不到一半，旅行切不出来" if s["photos"] and s["with_gps"] < s["photos"] / 2 else ""
        log(f"{person:<4}{s['photos']:>6}{s['videos']:>6}{s['with_time']:>8}{s['with_gps']:>8}{s['days']:>6}"
            f"  {s['first']} – {s['last']}{warn}")
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("members", "fetch"):
        p = sub.add_parser(name)
        p.add_argument("--url", required=True, help="the experimental NAS, e.g. http://192.168.1.20")
        p.add_argument("--admin", required=name == "members", help="your administrator username")
    fetch_parser = sub.choices["fetch"]
    fetch_parser.add_argument("--member", required=True, help="the colleague's username")
    fetch_parser.add_argument("--as-member", action="store_true",
                              help="sign in as the member (their password at the prompt) instead of viewing as --admin")
    fetch_parser.add_argument("--person", required=True, help="P1, P2, ...: the only name the data carries")
    fetch_parser.add_argument("--scope", choices=["library", "space"], default="library",
                              help="library: their private photo library; space: their private files space")
    fetch_parser.add_argument("--reason", help="shown in the audit log and to the colleague; by default it names "
                                               "the source agreed to")
    fetch_parser.add_argument("--keep-viewing", action="store_true", help="leave the viewing open afterwards")
    fetch_parser.add_argument("--out", default=DEFAULT_OUT)
    every = sub.add_parser("fetch-all", help="this round's agreed participants with one administrator sign-in")
    every.add_argument("--url", required=True)
    every.add_argument("--admin", required=True)
    every.add_argument("--participants", required=True,
                       help="this round's participants file: person, account, consent and sources each")
    every.add_argument("--keep-viewing", action="store_true")
    every.add_argument("--out", default=DEFAULT_OUT)
    check = sub.add_parser("check")
    check.add_argument("--out", default=DEFAULT_OUT)
    args = parser.parse_args(argv)
    if args.command == "fetch-all":
        return 1 if run_fetch_all(args) else 0
    if args.command == "check":
        run_check(args.out)
    elif args.command == "members":
        client = Client(args.url)
        print(signed_in(client.login(args.admin, getpass.getpass(f"{args.admin} 的管理员密码："))))
        for user in client.json("GET", "/api/v1/users")["items"]:
            print(f"{user['username']:<20}{user['role']:<10}{user['status']}")
    else:
        if not args.person.startswith("P") or not args.person[1:].isdigit():
            raise SystemExit("--person is P1, P2, ...")
        if not args.as_member and not args.admin:
            raise SystemExit("give --admin <your administrator username>, or --as-member to sign in as the member")
        run_fetch(args)


if __name__ == "__main__":
    sys.exit(main())
