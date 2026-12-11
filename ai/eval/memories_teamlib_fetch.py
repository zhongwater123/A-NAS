"""Copies colleagues' photos off the experimental NAS for the team-library round.

Colleagues upload to their own private photo library (or private space) and reply
that they agree. An administrator then runs this with their own account: it opens
Administrative Viewing Mode on that member (read-only, 24 hours, audited, the owner
notified), walks every directory, saves each original unchanged under
teamlib/P<n>/ and writes manifest.csv with its SHA-256, size, capture time and GPS,
then ends the viewing. Nobody's password but the administrator's is needed, and that
one is asked for at the prompt, never taken from the command line or stored.

    python -m eval.memories_teamlib_fetch members --url http://<nas> --admin <name>
    python -m eval.memories_teamlib_fetch fetch --url http://<nas> --admin <name> --member <username> --person P1
    python -m eval.memories_teamlib_fetch check

A rerun keeps what is already saved with the size the NAS reports and, for a
Live Photo, both its still and its MOV (a MOV paired later is fetched), so an
interrupted copy resumes. The username behind each P<n> is kept only in
teamlib/people.json, never in the manifest, code or reports.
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
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from PIL import Image

from eval import datasets

DEFAULT_OUT = os.path.join(datasets.ROOT, "teamlib")
REASON = "回忆评测：本人已同意导出照片做本地评估"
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
    """A signed-in session against the product API: a cookie plus the CSRF token."""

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

    def save(self, path, dest):
        """Streams one download to dest (via a temporary name); returns (sha256, size, content type)."""
        digest, size = hashlib.sha256(), 0
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        part = dest + ".part"
        with self.request("GET", path) as response, open(part, "wb") as file:
            kind = response.headers.get("Content-Type", "").split(";")[0].strip()
            while chunk := response.read(CHUNK):
                digest.update(chunk)
                size += len(chunk)
                file.write(chunk)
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


def start_viewing(client, user_id, password, scope, reason=REASON):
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


def unique(relpath, taken):
    if relpath not in taken:
        return relpath
    stem, ext = os.path.splitext(relpath)
    n = 2
    while f"{stem} ({n}){ext}" in taken:
        n += 1
    return f"{stem} ({n}){ext}"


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
    """Saves every original the viewing shows into person_dir; returns (saved, kept) counts."""
    manifest_path = os.path.join(person_dir, "manifest.csv")
    rows = read_manifest(manifest_path)
    for r in rows:  # a manifest from before the check may hold a camera's blank time: no time
        r["exif_taken_at"] = _exif_time(r.get("exif_taken_at")) or ""
    done = collections.defaultdict(list)  # (source, asset id) -> its rows: a Live Photo has a still and a MOV
    for r in rows:
        done[(r["source"], r["source_id"].split("#")[0])].append(r)
    taken = {r["relpath"] for r in rows}
    _owner, items = library_items(client, user_id) if scope == "library" else space_items(client, user_id)
    items = list(items)
    saved = kept = 0
    for relpath, item in items:
        source = "library" if scope == "library" else "space"
        old = done.pop((source, item["id"]), [])
        if old and all(os.path.exists(os.path.join(person_dir, r["relpath"])) for r in old) and \
                sum(int(r["size"]) for r in old if "#" not in r["source_id"]) in (0, int(item["sizeBytes"])) and \
                live_parts(item) == {r["kind"] for r in old if r["kind"] in ("live_photo", "live_video")}:
            kept += 1
            continue
        for r in old:
            rows.remove(r)
            taken.discard(r["relpath"])
        relpath = unique(relpath, taken)
        dest = os.path.join(person_dir, *relpath.split("/"))
        url = (f"/api/v1/photos/assets/{item['id']}/download" if scope == "library"
               else f"/api/v1/files/{item['id']}/content")
        sha, size, kind = client.save(url, dest)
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
                    inner_dest = os.path.join(person_dir, *inner.split("/"))
                    data = archive.read(member)
                    with open(inner_dest, "wb") as file:
                        file.write(data)
                    taken.add(inner)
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
            taken.add(rel)
        saved += 1
        if saved % 50 == 0:
            write_manifest(manifest_path, rows)
            log(f"  {saved} saved, {kept} already there")
    gone = retire(person_dir, rows, "library" if scope == "library" else "space", {item["id"] for _, item in items})
    if gone:
        log(f"  {gone} files no longer on the NAS moved out of the copy")
    write_manifest(manifest_path, rows)
    return saved, kept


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
        grant = start_viewing(client, member["id"], password, args.scope, args.reason)
        log(f"{args.person}: viewing {'opened' if grant else 'already open'} ({args.scope})")
    try:
        saved, kept = fetch(client, member["id"], os.path.join(args.out, args.person), args.scope, log)
    finally:
        if grant and not args.keep_viewing:
            end_viewing(client, grant["id"])
            log(f"{args.person}: viewing ended")
    stats = summary(os.path.join(args.out, args.person))
    log(f"{args.person}: {saved} saved, {kept} already there; {json.dumps(stats, ensure_ascii=False)}")
    return stats


def every_member(client, people, pairs, log=print):
    """--all: every account on the NAS. One already in people.json keeps its P<n>, matched by userId;
    a new one takes the next free number, in username order, unless the command line names it."""
    named = {member: person for person, member in pairs}
    known = {v["userId"]: p for p, v in people.items()}
    taken = {int(p[1:]) for p in people} | {int(p[1:]) for p in named.values()}
    result = []
    for user in sorted(client.json("GET", "/api/v1/users")["items"], key=lambda u: u["username"]):
        person = named.get(user["username"]) or known.get(user["id"])
        if person is None:
            person = f"P{next(n for n in range(1, len(taken) + 2) if n not in taken)}"
            taken.add(int(person[1:]))
            log(f"{person}: new account")
        result.append((person, user["username"]))
    return sorted(result, key=lambda pair: int(pair[0][1:]))


def run_fetch_all(args, password=None, log=print):
    """Every P<n>=username pair in turn with one administrator sign-in; one failure does not stop the rest."""
    pairs = []
    for pair in args.pairs:
        person, _, member = pair.partition("=")
        if not (person.startswith("P") and person[1:].isdigit() and member):
            raise SystemExit(f"{pair!r}: write P1=username")
        pairs.append((person, member))
    if len({p for p, _ in pairs}) != len(pairs) or len({m for _, m in pairs}) != len(pairs):
        raise SystemExit("each P<n> and each username once")
    password = password if password is not None else getpass.getpass(f"{args.admin} 的管理员密码：")
    client = Client(args.url)
    log(signed_in(client.login(args.admin, password)))
    if getattr(args, "all", False):
        pairs = every_member(client, load_people(args.out), pairs, log)
    if len({p for p, _ in pairs}) != len(pairs) or len({m for _, m in pairs}) != len(pairs):
        raise SystemExit("each P<n> and each username once")
    failed = []
    for person, member in pairs:
        one = argparse.Namespace(**{**vars(args), "member": member, "person": person, "as_member": False})
        try:
            try:
                stats = run_fetch(one, password, log, client)
            except SystemExit as error:
                if not (getattr(args, "all", False) and args.scope == "library" and "not visible" in str(error)):
                    raise
                stats = {"photos": 0, "videos": 0}
                log(f"{person}: no photo library")
            if getattr(args, "all", False) and args.scope == "library" and not stats["photos"] + stats["videos"]:
                # --all: one who never used Photos may have put their pictures in their files space instead
                log(f"{person}: nothing in the photo library, trying the files space")
                run_fetch(argparse.Namespace(**{**vars(one), "scope": "space"}), password, log, client)
        except (NasError, OSError, SystemExit) as error:
            failed.append(person)
            log(f"{person}: failed: {error}")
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
    fetch_parser.add_argument("--reason", default=REASON, help="shown in the audit log and to the colleague")
    fetch_parser.add_argument("--keep-viewing", action="store_true", help="leave the viewing open afterwards")
    fetch_parser.add_argument("--out", default=DEFAULT_OUT)
    every = sub.add_parser("fetch-all", help="several members with one administrator sign-in")
    every.add_argument("--url", required=True)
    every.add_argument("--admin", required=True)
    every.add_argument("--scope", choices=["library", "space"], default="library")
    every.add_argument("--reason", default=REASON)
    every.add_argument("--keep-viewing", action="store_true")
    every.add_argument("--out", default=DEFAULT_OUT)
    every.add_argument("--all", action="store_true",
                       help="every account on the NAS: known ones keep their P<n>, new ones take the next")
    every.add_argument("pairs", nargs="*", metavar="P1=username")
    check = sub.add_parser("check")
    check.add_argument("--out", default=DEFAULT_OUT)
    args = parser.parse_args(argv)
    if args.command == "fetch-all":
        if not args.pairs and not args.all:
            raise SystemExit("name P1=username pairs, or --all")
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
