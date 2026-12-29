"""The team-library copy against a fake NAS: viewing, every directory and page, originals, resume."""

import contextlib
import hashlib
import io
import json
import os
import re
import tempfile
import threading
import unittest
import urllib.parse
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

try:
    import numpy  # noqa: F401
    from PIL import Image
    from PIL.TiffImagePlugin import IFDRational
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_teamlib_fetch as tf

PASSWORDS = {"owner": "admin-password-1", "alice": "member-password-1"}
USERS = {"u0": "owner", "u7": "alice", "u8": "bob"}
LIVE = {"motion": {"kind": "live-photo", "duration": 2}}
# What the NAS reads from the HEIC this machine cannot, and a place it knows for a photo whose file has none.
METADATA = {"a2": {"location": {"latitude": 1.5, "longitude": 2.5}},
            "a4": {"location": {"latitude": 3.5, "longitude": 4.5}, "exif": {
                "ifd0": {"Make": "Apple", "Model": "iPhone 13"},
                "exif": {"DateTimeOriginal": "2025:08:06 09:00:00", "OffsetTimeOriginal": "+09:00"}}}}


def jpeg(lat=None, when="2025:08:05 10:00:00", offset=None):
    exif = Image.Exif()
    exif[0x010F], exif[0x0110] = "Apple", "iPhone 15"
    exif[0x8769] = {0x9003: when, **({0x9011: offset} if offset else {})}
    if lat is not None:
        exif[0x8825] = {1: "N", 2: (lat, 30.0, 0.0), 3: "E", 4: (121.0, 0.0, 0.0)}
    out = io.BytesIO()
    Image.new("RGB", (8, 8), (200, 100, 50)).save(out, "JPEG", exif=exif)
    return out.getvalue()


def live_zip(still="IMG_9.HEIC", still_bytes=b"heic bytes", mov="IMG_9.MOV"):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr(still, still_bytes)
        archive.writestr(mov, b"mov bytes")
    return out.getvalue()


def item(owner, folder, name, data, size=None, **more):
    """An asset or file: whose it is, the folder it is in, and what the NAS lists and sends for it."""
    return {"owner": owner, "folder": folder, "data": data,
            "listed": {"name": name, "sizeBytes": len(data) if size is None else size, **more}}


class FakeNas:
    """Just the routes the copy uses, with the checks that matter: a session, the CSRF token on writes, and
    a member's library and space visible only while viewing them (or to the member)."""

    def __init__(self):
        self.library = {"a1": item("u7", None, "IMG_1.JPG", jpeg(31.0, offset="+08:00")),
                        "a2": item("u7", None, "IMG_2.JPG", jpeg()),
                        "a3": item("u7", "D1", "IMG_1.JPG", jpeg(32.0)),
                        "a4": item("u7", None, "IMG_9.HEIC", live_zip(), len(b"heic bytes"), **LIVE),
                        "a5": item("u7", None, "gone.JPG", b"", trash={"at": "x"}),
                        "b1": item("u8", None, "B_1.JPG", jpeg(34.0))}
        self.space = {"f1": item("u7", "D2", "a.jpg", jpeg(30.0)), "f2": item("u7", None, "notes.txt", b"not media"),
                      "h1": item("u8", None, "b.jpg", jpeg(33.0))}
        self.folders = {"D1": ("u7", "旅行"), "D2": ("u7", "照片")}
        self.signed_in = None  # the member's ID
        self.viewing = {}  # member ID: the scope of the viewing open on them
        self.opened, self.ended, self.downloads, self.requests = [], [], [], set()
        self.cut = None  # "short": a download stops early; "resized": it is whole, but not of the listed size
        nas = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                url = urllib.parse.urlparse(self.path)
                nas.requests.add((self.command, url.path))
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                login = (self.command, url.path) == ("POST", "/api/v1/session")
                if not login and "anas_session=s1" not in (self.headers.get("Cookie") or ""):
                    status, answer = 401, {"error": "login"}
                elif not login and self.command != "GET" and self.headers.get("X-CSRF-Token") != "t1":
                    status, answer = 403, {"error": "csrf"}
                else:
                    status, answer = nas.answer(self.command, url.path.split("/")[3:],
                                                dict(urllib.parse.parse_qsl(url.query)), body)
                download = isinstance(answer, bytes)
                data = answer if download else json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json" if not download else
                                 "application/zip" if data[:2] == b"PK" else "image/jpeg")
                self.send_header("Set-Cookie", "anas_session=s1; Path=/; HttpOnly")
                if download and nas.cut == "resized":
                    data = data[:-10]
                self.send_header("Content-Length", str(len(data)))
                if download and nas.cut == "short":
                    data, self.close_connection = data[:-10], True
                self.end_headers()
                self.wfile.write(data if status != 204 else b"")

            do_POST = do_DELETE = do_GET

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        # Polled this often, for close().
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def sees(self, user, scope):
        return self.viewing.get(user) == scope or self.signed_in == user

    def entries(self, items, user, folder):
        return [{"id": key, "mediaType": "image/jpeg", "kind": "file", "takenAt": "2025-08-05T10:00:00Z",
                 **entry["listed"]}
                for key, entry in items.items() if (entry["owner"], entry["folder"]) == (user, folder)]

    def subfolders(self, items, user):
        return [{"id": key, "name": name, "kind": "directory"} for key, (owner, name) in self.folders.items()
                if owner == user and any(entry["folder"] == key for entry in items.values())]

    def answer(self, method, route, query, body):
        match method, *route:  # library L7 and space S7 are u7's
            case "POST", "session":
                if PASSWORDS.get(body["username"]) != body["password"]:
                    return 401, {"error": "bad"}
                self.signed_in = next(key for key, name in USERS.items() if name == body["username"])
                return 200, {"csrfToken": "t1", "user": {"id": self.signed_in, "username": body["username"]}}
            case "POST", "users", member, "viewing":
                if body["password"] != PASSWORDS["owner"] or member in self.viewing:
                    return 409 if member in self.viewing else 422, {"error": "refused"}
                self.viewing[member] = body["scope"]
                self.opened.append((USERS[member], body["scope"], body["reason"]))
                return 201, {"id": "g" + member[1:]}
            case "DELETE", "viewing", grant:
                self.ended.append(USERS["u" + grant[1:]])
                return (204, {}) if self.viewing.pop("u" + grant[1:], None) else (404, {"error": "no"})
            case "GET", "users":
                return 200, {"items": [{"id": key, "username": name} for key, name in USERS.items()]}
            case "GET", "photos", "libraries":
                return 200, {"items": [{"id": "L" + key[1:], "kind": "private", "ownerUserId": key}
                                       for key in USERS if self.sees(key, "library")]}
            case "GET", "spaces":
                return 200, {"items": [{"id": "S" + key[1:], "kind": "private", "ownerUserId": key}
                                       for key in USERS if self.sees(key, "space")]}
            case "GET", "photos", "libraries", library, "entries" if self.sees("u" + library[1:], "library"):
                user, folder, start = "u" + library[1:], query.get("directoryId"), int(query.get("cursor", 0))
                assets = self.entries(self.library, user, folder)
                return 200, {"assets": assets[start:start + 2],
                             "directories": self.subfolders(self.library, user) if not folder and not start else [],
                             **({"next": str(start + 2)} if len(assets) > start + 2 else {})}
            case "GET", "spaces", space, "entries" if self.sees("u" + space[1:], "space"):
                user, folder = "u" + space[1:], query.get("parentId")
                return 200, {"items": ([] if folder else self.subfolders(self.space, user))
                             + self.entries(self.space, user, folder)}
            case "GET", "photos", "assets", asset, "metadata" if self.sees(self.library[asset]["owner"], "library"):
                return 200, METADATA.get(asset, {})
            case ("GET", "photos", "assets", key, "download") | ("GET", "files", key, "content"):
                items, scope = (self.library, "library") if route[0] == "photos" else (self.space, "space")
                if self.sees(items[key]["owner"], scope):
                    self.downloads.append(key)
                    return 200, items[key]["data"]
        return 404, {"error": "no"}


class TeamlibFetchTest(unittest.TestCase):
    def setUp(self):
        self.nas = FakeNas()
        self.addCleanup(self.nas.close)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.top, self.out = folder.name, os.path.join(folder.name, "teamlib")

    def command(self, *command, password=PASSWORDS["owner"]):
        """Runs the command, the password typed at the prompt: (exit status, lines printed)."""
        with mock.patch("getpass.getpass", return_value=password), contextlib.redirect_stdout(io.StringIO()) as out:
            status = tf.main([*command, "--url", self.nas.url, "--out", self.out])
        return status, out.getvalue().splitlines()

    def fetch(self, *more, member="alice", person="P1"):
        """What a copy of alice's library downloads."""
        before = len(self.nas.downloads)
        self.lines = self.command("fetch", "--admin", "owner", "--member", member, "--person", person, *more)[1]
        return self.nas.downloads[before:]

    def files(self, folder="teamlib"):
        """{path: content} of every file saved in the folder, less the manifests."""
        found = {}
        for directory, _dirs, names in os.walk(os.path.join(self.top, folder)):
            for name in names:
                path = os.path.join(directory, name)
                with open(path, "rb") as file:
                    found[os.path.relpath(path, os.path.join(self.top, folder)).replace(os.sep, "/")] = file.read()
        return {name: data for name, data in found.items() if not name.endswith(("manifest.csv", "people.json"))}

    def rows(self, folder="teamlib", person="P1"):
        """{relpath: row} of a manifest, less the time of the copy."""
        rows = tf.read_manifest(os.path.join(self.top, folder, person, "manifest.csv"))
        return {row["relpath"]: {name: value for name, value in row.items() if name not in ("relpath", "fetched_at")}
                for row in rows}

    def test_library_originals_are_saved_unchanged_with_a_manifest_and_the_viewing_ends(self):
        self.fetch()
        # Every directory and page; the trashed asset left out; the Live Photo's ZIP unpacked.
        assets, files = self.nas.library, self.files()
        self.assertEqual(files, {"P1/IMG_1.JPG": assets["a1"]["data"], "P1/IMG_2.JPG": assets["a2"]["data"],
                                 "P1/IMG_9.HEIC": b"heic bytes", "P1/IMG_9.MOV": b"mov bytes",
                                 "P1/旅行/IMG_1.JPG": assets["a3"]["data"]})
        photo = {"source": "library", "media_type": "image/jpeg", "kind": "photo", "heic": "no", "pair": "",
                 "api_taken_at": "2025-08-05T10:00:00Z", "exif_taken_at": "2025-08-05 10:00:00", "offset": "无偏移",
                 "camera": "Apple iPhone 15", "lon": "121.000000", "gps_from": "file"}
        rows = {"IMG_1.JPG": {**photo, "source_id": "a1", "offset": "+08:00", "lat": "31.500000"},
                "IMG_2.JPG": {**photo, "source_id": "a2", "lat": "1.500000", "lon": "2.500000", "gps_from": "nas"},
                "旅行/IMG_1.JPG": {**photo, "source_id": "a3", "lat": "32.500000"},
                "IMG_9.HEIC": {**photo, "source_id": "a4#0", "kind": "live_photo", "heic": "yes", "pair": "a4",
                               "lat": "3.500000", "lon": "4.500000", "exif_taken_at": "2025-08-06 09:00:00",
                               "offset": "+09:00", "camera": "Apple iPhone 13", "gps_from": "nas"},
                "IMG_9.MOV": {**photo, "source_id": "a4#1", "media_type": "video/quicktime", "kind": "live_video",
                              "pair": "a4", "lat": "", "lon": "", "exif_taken_at": "", "offset": "", "camera": "",
                              "gps_from": ""}}
        for name, row in rows.items():
            data = files["P1/" + name]
            row.update(original_name=os.path.basename(name), size=str(len(data)),
                       sha256=hashlib.sha256(data).hexdigest())
        self.assertEqual(self.rows(), rows)
        self.assertEqual((self.nas.opened, self.nas.ended), ([("alice", "library", "回忆评测：本人已同意导出其相册做本地评估")], ["alice"]))
        # Who P1 is stays in people.json.
        self.assertEqual(tf.load_people(self.out), {"P1": {"username": "alice", "userId": "u7"}})
        with open(os.path.join(self.out, "P1", "manifest.csv"), encoding="utf-8") as file:
            self.assertNotIn("alice", file.read())
        self.assertEqual(tf.summary(os.path.join(self.out, "P1")), {
            "photos": 4, "videos": 1, "with_time": 4, "with_gps": 4, "days": 1, "first": "2025-08-05",
            "last": "2025-08-05", "bytes": sum(map(len, files.values()))})

    def test_a_rerun_downloads_only_what_is_missing_cut_short_or_paired_since(self):
        self.fetch()
        files, rows = self.files(), self.rows()
        self.assertEqual(self.fetch(), [])
        for name, asset in (("旅行/IMG_1.JPG", "a3"), ("IMG_1.JPG", "a1"), ("IMG_9.MOV", "a4")):
            with self.subTest(damaged=name):
                with open(os.path.join(self.out, "P1", name), "wb") as file:
                    file.write(files["P1/" + name][:5])
                if asset == "a3":
                    os.remove(os.path.join(self.out, "P1", name))
                self.assertEqual(self.fetch(), [asset])
                self.assertEqual((self.files(), self.rows()), (files, rows))
        # The MOV is uploaded later and paired to the same asset: same ID, the still's size unchanged.
        still = self.nas.library["a1"]
        still["data"], still["listed"] = live_zip("IMG_1.JPG", still["data"], "IMG_1.MOV"), {**still["listed"], **LIVE}
        self.assertEqual([self.fetch(), self.fetch()], [["a1"], []])
        self.assertEqual(self.files(), {**files, "P1/IMG_1.MOV": b"mov bytes"})
        self.assertEqual({name: (row["kind"], row["pair"])
                          for name, row in self.rows().items() if name not in rows or row != rows[name]},
                         {"IMG_1.JPG": ("live_photo", "a1"), "IMG_1.MOV": ("live_video", "a1")})

    def test_a_rerun_moves_out_what_the_nas_no_longer_lists(self):
        self.fetch()
        files, rows = self.files(), self.rows()
        for asset, name in (("a3", "旅行/IMG_1.JPG"), ("a2", "IMG_2.JPG")):  # deleted on the NAS, e.g. before a re-upload
            del self.nas.library[asset]
            self.fetch()
            self.assertNotIn(name, self.rows())
        moved = {"旅行/IMG_1.JPG", "IMG_2.JPG"}
        self.assertEqual(self.files(), {name: data for name, data in files.items() if name[3:] not in moved})
        self.assertEqual(self.files("teamlib-removed"), {"P1/" + name: files["P1/" + name] for name in moved})
        self.assertEqual(self.rows("teamlib-removed"), {name: rows[name] for name in moved})

    def test_a_name_that_would_leave_the_folder_is_not_written(self):
        for asset, name in (("a1", "../../outside.jpg"), ("a2", "..\\outside.jpg")):
            self.nas.library[asset]["listed"]["name"] = name
        self.nas.folders["D1"] = ("u7", "..")
        self.nas.library["a4"]["data"] = live_zip(mov="..")
        self.assertEqual(self.fetch(), ["a4"])  # the others are refused by name, before anything is downloaded
        self.assertEqual((self.files(""), list(self.rows())),
                         ({"teamlib/P1/IMG_9.HEIC": b"heic bytes"}, ["IMG_9.HEIC"]))
        self.assertIn("1 saved, 0 already there, 4 refused for their names", self.lines[-1])
        self.assertEqual(tf.local_path(self.out, "旅行/IMG_1.JPG"),
                         os.path.join(os.path.abspath(self.out), "旅行", "IMG_1.JPG"))
        for name in ("../a.jpg", "a/../../b.jpg", "/etc/passwd", "a//b.jpg", "", ".", "..\\a.jpg", "a\\b.jpg",
                     "a\0.jpg"):
            with self.subTest(name), self.assertRaises(ValueError):
                tf.local_path(self.out, name)

    def test_names_one_file_would_hold_on_a_mac_or_windows_get_two(self):
        for first, second, saved in (("IMG_2.jpg", "IMG_2.JPG", "IMG_2 (2).JPG"),
                                     ("caf\u00e9.jpg", "cafe\u0301.JPG", "cafe\u0301 (2).JPG")):
            with self.subTest(second):
                self.nas.library = {"a1": item("u7", None, first, jpeg(31.0)),
                                    "a2": item("u7", None, second, jpeg(32.0))}
                self.assertEqual([self.fetch(), self.fetch()], [["a1", "a2"], []])
                self.assertEqual(self.files(), {"P1/" + first: jpeg(31.0), "P1/" + saved: jpeg(32.0)})
                self.nas.library = {}
                self.fetch()

    def test_a_download_cut_short_is_not_kept_and_the_viewing_ends(self):
        for cut in ("short", "resized"):
            self.nas.cut = cut
            with self.subTest(cut), self.assertRaisesRegex(ConnectionError, "bytes arrived"):
                self.fetch()
            self.assertEqual((self.files(), self.rows()), ({}, {}))
        self.assertEqual(self.nas.ended, ["alice", "alice"])

    def test_a_viewing_is_opened_only_where_needed_and_only_its_own_is_ended(self):
        self.nas.viewing["u7"] = "library"  # the administrator is looking already
        self.fetch()
        self.assertEqual((len(self.rows()), self.nas.viewing), (5, {"u7": "library"}))
        self.nas.viewing = {}
        self.command("fetch", "--as-member", "--member", "alice", "--person", "P1", password=PASSWORDS["alice"])
        self.assertEqual((len(self.rows()), self.nas.opened, self.nas.ended), (5, [], []))

    def participants(self, *records, round_name="2026-12"):
        path = os.path.join(self.top, "round.json")
        with open(path, "w", encoding="utf-8") as file:
            json.dump({"round": round_name, "participants": [
                dict(zip(("person", "account", "consent", "sources"), record, strict=False)) for record in records]},
                      file)
        return path

    def test_fetch_all_copies_only_what_each_participant_agreed_to(self):
        self.fetch("--scope", "space")  # an earlier round copied alice's space: only photos and videos
        self.assertEqual({name: row["source"] for name, row in self.rows().items()}, {"照片/a.jpg": "space"})
        self.nas.opened, self.nas.ended, self.nas.downloads = [], [], []
        status, lines = self.command("fetch-all", "--admin", "owner", "--participants", self.participants(
            ("P4", "nobody", "agreed", ["library"]), ("P1", "alice", "agreed", ["library"]),
            ("P2", "bob", "agreed", ["space"]),
            ("P3", "carol", "declined", ["library"])))
        # One failure does not stop the rest, and the command says so.
        self.assertEqual((status, lines[-1].split(";")[0]), (1, "failed: P4:library"))
        self.assertEqual(self.nas.opened, [("alice", "library", "回忆评测（2026-12）：本人已同意导出其相册做本地评估"),
                                           ("bob", "space", "回忆评测（2026-12）：本人已同意导出其私人空间里的照片和视频做本地评估")])
        self.assertEqual((sorted(self.nas.downloads), self.nas.ended),
                         (["a1", "a2", "a3", "a4", "h1"], ["alice", "bob"]))
        self.assertEqual({name: row["source"] for name, row in self.rows(person="P2").items()}, {"b.jpg": "space"})
        self.assertEqual({person: known["username"] for person, known in tf.load_people(self.out).items()},
                         {"P1": "alice", "P2": "bob"})
        self.assertFalse(os.path.exists(os.path.join(self.out, "P3")))
        self.assertIn("P3: declined this round, skipped", lines)
        self.assertIn("P1: 1 files from space are not agreed this round; set them aside by hand", lines)
        # Every route the client has was called, and the product's contract has it.
        with open(os.path.join(os.path.dirname(__file__), "..", "..", "api", "openapi.yaml"), encoding="utf-8") as file:
            routes = [re.sub(r"\{\w+\}", "[^/]+", route)
                      for route in re.findall(r"^  (/api/v1/[^:\s]+):", file.read(), re.MULTILINE)]
        known = {path: next((route for route in routes if re.fullmatch(route, path)), None)
                 for _method, path in self.nas.requests}
        self.assertEqual([path for path, route in known.items() if route is None], [])
        self.assertEqual(len(set(known.values())), 11)

    def test_a_participants_file_must_say_who_agreed_to_what(self):
        good = ("P1", "alice", "agreed", ["library"])
        name, records = tf.load_participants(self.participants(good, ("P2", "bob", "pending", [])))
        self.assertEqual((name, [record["person"] for record in records]), ("2026-12", ["P1", "P2"]))
        for reason, records, name in (
                ("no consent", [("P1", "alice")], "r"), ("unknown consent", [("P1", "alice", "yes", ["library"])], "r"),
                ("no sources", [("P1", "alice", "agreed")], "r"),
                ("agreed to nothing", [("P1", "alice", "agreed", [])], "r"),
                ("unknown source", [("P1", "alice", "agreed", ["everything"])], "r"),
                ("a person twice", [good, ("P1", "bob", "agreed", ["space"])], "r"),
                ("an account twice", [good, ("P2", "alice", "agreed", ["space"])], "r"),
                ("a name as the person", [("alice", "alice", "agreed", ["library"])], "r"), ("no round", [good], " ")):
            with self.subTest(reason), self.assertRaises(SystemExit):
                tf.load_participants(self.participants(*records, round_name=name))

    def test_one_person_one_member(self):
        self.fetch()
        for member, person in (("alice", "P2"), ("bob", "P1")):
            with self.subTest(member=member, person=person), self.assertRaises(SystemExit):
                self.fetch(member=member, person=person)
        self.assertEqual((len(self.nas.opened), list(tf.load_people(self.out))), (1, ["P1"]))

    def test_check_flags_a_library_mostly_without_gps(self):
        def photo(name, api="", exif="", lat=""):
            return {**dict.fromkeys(tf.FIELDS, ""), "relpath": name, "media_type": "image/jpeg", "size": 1,
                    "api_taken_at": api,
                    "exif_taken_at": exif, "lat": lat}

        rows = [photo("a.jpg", "2025-01-01T10:00:00Z", lat="1.0"), photo("b.jpg", exif="2025-01-03 10:00:00"),
                photo("zero.jpg", "0001-01-01T00:00:00Z")]  # the NAS's zero time is no time
        for located, flagged in ((1, True), (2, False)):
            rows[1]["lat"] = "2.0" if located == 2 else ""
            tf.write_manifest(os.path.join(self.out, "P2", "manifest.csv"), rows)
            lines = []
            self.assertEqual(tf.run_check(self.out, log=lines.append), {"P2": {
                "photos": 3, "videos": 0, "with_time": 2, "with_gps": located, "days": 2, "first": "2025-01-01",
                "last": "2025-01-03", "bytes": 3}})
            self.assertEqual("GPS 不到一半" in lines[-1], flagged)

    def test_exif_times_are_parsed_and_a_blank_or_broken_one_is_no_time(self):
        for text in ("2025:08:05 10:00:00", "2025-08-05T10:00:00", "2025-08-05 10:00:00", "2025:08:05 10:00:00\x00"):
            self.assertEqual(tf._exif_time(text), "2025-08-05 10:00:00")
        for broken in ("    :  :     :  :  ", "2025:13:05 10:00:00", "2025:08:05 25:00:00", "abcd:ef:gh ij:kl:mn",
                       "0000:00:00 00:00:00", "0001-01-01T00:00:00Z", "", None, 20250805):
            self.assertIsNone(tf._exif_time(broken), broken)

    def test_a_blank_capture_time_is_none_and_a_rerun_clears_one_from_an_older_manifest(self):
        self.nas.library["a1"] = item("u7", None, "IMG_1.JPG", jpeg(31.0, when="    :  :     :  :  "))
        self.fetch()
        rows = self.rows()
        self.assertEqual((rows["IMG_1.JPG"]["exif_taken_at"], rows["IMG_1.JPG"]["lat"]), ("", "31.500000"))
        path = os.path.join(self.out, "P1", "manifest.csv")
        tf.write_manifest(path, [{**row, "exif_taken_at": row["exif_taken_at"] or "    -  -     :  :  "}
                                 for row in tf.read_manifest(path)])
        self.assertEqual((self.fetch(), self.rows()), ([], rows))

    def test_gps_tags_without_a_fix_are_no_location(self):
        for name, degrees in (("0/0", IFDRational(0, 0)), ("0", IFDRational(0, 1))):
            exif = Image.Exif()
            exif[0x8825] = {1: "N", 2: (degrees,) * 3, 3: "E", 4: (degrees,) * 3}
            path = os.path.join(self.top, "nofix.jpg")
            Image.new("RGB", (8, 8)).save(path, "JPEG", exif=exif)
            found = tf.file_exif(path)
            self.assertEqual((found["lat"], found["lon"]), (None, None), name)


if __name__ == "__main__":
    unittest.main()
