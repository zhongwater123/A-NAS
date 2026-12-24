"""The team-library copy against a fake NAS: viewing, every directory and page, originals, resume."""

import argparse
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

try:
    import numpy  # noqa: F401
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_teamlib_fetch as tf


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


class FakeNas:
    """Just the routes the copy uses, with the checks that matter: a session, the CSRF
    token on writes, and a member's library and space visible only while viewing them.
    Two members: alice (u7) and bob (u8), each with a library and a space."""

    def __init__(self):
        self.GRANTS = {"u7": "g1", "u8": "g2"}  # member id -> the id of the viewing opened on them
        self.viewing = {}  # member id -> the scope of the viewing open on them
        self.grants = []  # (member id, scope, reason) of every viewing opened
        self.downloads = []
        self.ended = []
        self.hidden = set()
        self.names = {}  # asset or directory id -> the name the NAS gives it instead
        self.requests = set()  # (method, path) of everything asked
        self.cut = None  # "short": a download stops early; "resized": it is whole, but not of the listed size
        self.member = False
        self.photos = {"a1": jpeg(31.0, offset="+08:00"), "a2": jpeg(None), "a3": jpeg(32.0), "a4": live_zip()}
        self.files = {"f1": jpeg(30.0), "f2": b"not media", "h1": jpeg(33.0)}
        self.bob = {"b1": jpeg(34.0)}
        self.paired = {}  # asset id -> the Live Photo ZIP once a MOV is paired to it later (same id, same still size)
        nas = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, status, body=b"", kind="application/json"):
                nas.requests.add((self.command, urllib.parse.urlparse(self.path).path))
                data = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
                self.send_response(status)
                self.send_header("Content-Type", kind)
                if nas.cut == "resized" and kind == "image/jpeg":
                    data = data[:-10]
                self.send_header("Content-Length", str(len(data)))
                if nas.cut == "short" and kind == "image/jpeg":
                    data = data[:-10]
                    self.close_connection = True
                if status == 200 and self.path == "/api/v1/session":
                    self.send_header("Set-Cookie", "anas_session=s1; Path=/; HttpOnly")
                self.end_headers()
                self.wfile.write(data)

            def signed_in(self):
                return "anas_session=s1" in (self.headers.get("Cookie") or "")

            def body(self):
                return json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")

            def do_POST(self):
                if self.path == "/api/v1/session":
                    body = self.body()
                    who = (body.get("username"), body.get("password"))
                    if who not in (("owner", "admin-password-1"), ("alice", "member-password-1")):
                        return self.send(401, {"error": "bad"})
                    nas.member = who[0] == "alice"
                    user = {"id": "u7", "username": "alice"} if nas.member else {"id": "u0", "username": "owner"}
                    return self.send(200, {"csrfToken": "t1", "expiresAt": "x", "user": user})
                if not self.signed_in() or self.headers.get("X-CSRF-Token") != "t1":
                    return self.send(403, {"error": "csrf"})
                uid = self.path.split("/")[4] if self.path.endswith("/viewing") else None
                if uid in nas.GRANTS:
                    body = self.body()
                    if body.get("password") != "admin-password-1" or not body.get("reason"):
                        return self.send(422, {"error": "reason"})
                    if uid in nas.viewing:
                        return self.send(409, {"error": "already"})
                    nas.viewing[uid] = body["scope"]
                    nas.grants.append((uid, body["scope"], body["reason"]))
                    return self.send(201, {"id": nas.GRANTS[uid], "scope": body["scope"], "spaceId": "x",
                                           "ownerUserId": uid, "reason": body["reason"], "grantedAt": "x",
                                           "expiresAt": "x"})
                return self.send(404, {"error": "no"})

            def do_DELETE(self):
                grant = self.path.rsplit("/", 1)[-1]
                uid = next((u for u, g in nas.GRANTS.items() if g == grant), None)
                if self.path.startswith("/api/v1/viewing/") and uid in nas.viewing and \
                        self.headers.get("X-CSRF-Token") == "t1":
                    nas.ended.append(grant)
                    del nas.viewing[uid]
                    return self.send(204)
                return self.send(404, {"error": "no"})

            def sees(self, uid, scope):
                return nas.viewing.get(uid) == scope or (nas.member and uid == "u7")

            def do_GET(self):
                if not self.signed_in():
                    return self.send(401, {"error": "login"})
                url = urllib.parse.urlparse(self.path)
                query = dict(urllib.parse.parse_qsl(url.query))
                path = url.path
                if path == "/api/v1/users":
                    return self.send(200, {"items": [{"id": "u0", "username": "owner", "role": "admin", "status": "active"},
                                                     {"id": "u7", "username": "alice", "role": "member", "status": "active"},
                                                     {"id": "u8", "username": "bob", "role": "member", "status": "active"}]})
                if path == "/api/v1/photos/libraries":
                    items = [{"id": "L0", "kind": "private", "ownerUserId": "u0", "createdAt": "x"}]
                    items.extend({"id": "L" + uid[1:], "kind": "private", "ownerUserId": uid, "createdAt": "x"}
                                 for uid in ("u7", "u8") if self.sees(uid, "library"))
                    return self.send(200, {"items": items})
                if path == "/api/v1/photos/libraries/L8/entries" and self.sees("u8", "library"):
                    return self.send(200, {"directories": [], "assets": [
                        {"id": "b1", "libraryId": "L8", "name": "B_1.JPG", "mediaType": "image/jpeg",
                         "sizeBytes": len(nas.bob["b1"]), "takenAt": "2025-09-01T10:00:00Z"}]})
                if path == "/api/v1/photos/libraries/L0/entries":  # the administrator's own, empty library
                    return self.send(200, {"directories": [], "assets": []})
                if path == "/api/v1/photos/libraries/L7/entries" and self.sees("u7", "library"):
                    def asset(i, name, **extra):
                        size = len(nas.photos[i])
                        if i in nas.paired:
                            extra = {**extra, "motion": {"kind": "live-photo", "duration": 2}}
                        return {"id": i, "libraryId": "L7", "name": nas.names.get(i, name), "mediaType": "image/jpeg", "sizeBytes": size,
                                "takenAt": "2025-08-05T10:00:00Z", **extra}
                    if query.get("directoryId") == "D1":
                        return self.send(200, {"directories": [], "assets": [
                            asset("a3", "IMG_1.JPG")] if "a3" not in nas.hidden else []})
                    if query.get("cursor") == "p2":
                        return self.send(200, {"directories": [], "assets": [
                            asset("a4", "IMG_9.HEIC", motion={"kind": "live-photo", "duration": 2}),
                            {**asset("a2", "gone.JPG"), "trash": {"at": "x"}}]})
                    return self.send(200, {"directories": [{"id": "D1", "libraryId": "L7", "name": nas.names.get("D1", "旅行")}],
                                           "assets": [asset("a1", "IMG_1.JPG"), asset("a2", "IMG_2.JPG")], "next": "p2"})
                if path.startswith("/api/v1/photos/assets/") and self.sees(
                        "u8" if path.split("/")[5] in nas.bob else "u7", "library"):
                    asset_id, what = path.split("/")[5], path.split("/")[6]
                    if what == "download" and asset_id in nas.bob:
                        nas.downloads.append(asset_id)
                        return self.send(200, nas.bob[asset_id], "image/jpeg")
                    if what == "download":
                        nas.downloads.append(asset_id)
                        if asset_id in nas.paired:
                            return self.send(200, nas.paired[asset_id], "application/zip")
                        kind = "application/zip" if asset_id == "a4" else "image/jpeg"
                        return self.send(200, nas.photos[asset_id], kind)
                    if what == "metadata":
                        if asset_id == "a4":  # the HEIC this machine cannot read: the NAS's EXIF stands in
                            return self.send(200, {"location": {"latitude": 3.5, "longitude": 4.5}, "exif": {
                                "ifd0": {"Make": "Apple", "Model": "iPhone 13"},
                                "exif": {"DateTimeOriginal": "2025:08:06 09:00:00", "OffsetTimeOriginal": "+09:00"}}})
                        return self.send(200, {"location": {"latitude": 1.5, "longitude": 2.5}} if asset_id == "a2" else {})
                if path == "/api/v1/spaces":
                    items = [{"id": "S0", "kind": "private", "ownerUserId": "u0", "name": "me", "createdAt": "x"}]
                    items.extend({"id": "S" + uid[1:], "kind": "private", "ownerUserId": uid, "name": uid, "createdAt": "x"}
                                 for uid in ("u7", "u8") if nas.viewing.get(uid) == "space")
                    return self.send(200, {"items": items})
                if path == "/api/v1/spaces/S8/entries" and nas.viewing.get("u8") == "space":
                    return self.send(200, {"items": [{"id": "h1", "spaceId": "S8", "name": "b.jpg", "kind": "file",
                                                      "sizeBytes": len(nas.files["h1"]), "modifiedAt": "x"}]})
                if path == "/api/v1/spaces/S0/entries":  # the administrator's own, empty space
                    return self.send(200, {"items": []})
                if path == "/api/v1/spaces/S7/entries" and nas.viewing.get("u7") == "space":
                    if query.get("parentId") == "d1":
                        return self.send(200, {"items": [{"id": "f1", "spaceId": "S7", "name": "a.jpg", "kind": "file",
                                                          "sizeBytes": len(nas.files["f1"]), "modifiedAt": "x"}]})
                    return self.send(200, {"items": [{"id": "d1", "spaceId": "S7", "name": "照片", "kind": "directory",
                                                      "sizeBytes": 0, "modifiedAt": "x"},
                                                     {"id": "f2", "spaceId": "S7", "name": "notes.txt", "kind": "file",
                                                      "sizeBytes": 9, "modifiedAt": "x"}]})
                file_id = path.split("/")[4] if path.startswith("/api/v1/files/") else None
                if file_id and nas.viewing.get("u8" if file_id == "h1" else "u7") == "space":
                    nas.downloads.append(file_id)
                    return self.send(200, nas.files[file_id], "image/jpeg")
                return self.send(404, {"error": "no"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()  # polled this often for close()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def args(out, scope="library", person="P1"):
    return argparse.Namespace(url=None, admin="owner", member="alice", person=person, scope=scope,
                              reason=None, keep_viewing=False, out=out)


class TeamlibFetchTest(unittest.TestCase):
    def setUp(self):
        self.nas = FakeNas()
        self.out = tempfile.mkdtemp()

    def tearDown(self):
        self.nas.close()

    def run_fetch(self, scope="library", person="P1", log=lambda *_: None):
        a = args(self.out, scope, person)
        a.url = self.nas.url
        return tf.run_fetch(a, password="admin-password-1", log=log)  # noqa: S106  a made-up test password

    def test_library_originals_are_saved_unchanged_with_a_manifest_and_the_viewing_ends(self):
        stats = self.run_fetch()
        rows = {r["relpath"]: r for r in tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))}
        # every directory and page; the trashed asset left out; the Live Photo ZIP unpacked; a name clash renamed
        self.assertEqual(sorted(rows), ["IMG_1.JPG", "IMG_2.JPG", "IMG_9.HEIC", "IMG_9.MOV", "旅行/IMG_1.JPG"])
        with open(os.path.join(self.out, "P1", "IMG_1.JPG"), "rb") as file:
            data = file.read()
        self.assertEqual(data, self.nas.photos["a1"])
        self.assertEqual(rows["IMG_1.JPG"]["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual((rows["IMG_1.JPG"]["lat"], rows["IMG_1.JPG"]["gps_from"]), ("31.500000", "file"))
        self.assertEqual(rows["IMG_1.JPG"]["exif_taken_at"], "2025-08-05 10:00:00")
        self.assertEqual((rows["IMG_2.JPG"]["lat"], rows["IMG_2.JPG"]["gps_from"]), ("1.500000", "nas"))
        self.assertEqual(rows["IMG_9.MOV"]["media_type"], "video/quicktime")
        # what A needs without reading EXIF again: kind, HEIC, the Live Photo pair, offset, camera
        self.assertEqual([(rows[n]["kind"], rows[n]["heic"], rows[n]["pair"]) for n in ("IMG_9.HEIC", "IMG_9.MOV")],
                         [("live_photo", "yes", "a4"), ("live_video", "no", "a4")])
        self.assertEqual((rows["IMG_1.JPG"]["offset"], rows["IMG_1.JPG"]["camera"]), ("+08:00", "Apple iPhone 15"))
        self.assertEqual(rows["IMG_2.JPG"]["offset"], "无偏移")
        self.assertEqual((rows["IMG_9.HEIC"]["exif_taken_at"], rows["IMG_9.HEIC"]["offset"], rows["IMG_9.HEIC"]["camera"],
                          rows["IMG_9.HEIC"]["lat"], rows["IMG_9.HEIC"]["gps_from"]),
                         ("2025-08-06 09:00:00", "+09:00", "Apple iPhone 13", "3.500000", "nas"))
        self.assertEqual(rows["IMG_9.MOV"]["offset"], "")
        self.assertEqual(self.nas.ended, ["g1"])
        self.assertEqual((stats["photos"], stats["videos"], stats["with_gps"]), (4, 1, 4))
        with open(os.path.join(self.out, "people.json"), encoding="utf-8") as file:
            self.assertEqual(json.load(file), {"P1": {"username": "alice", "userId": "u7"}})
        with open(os.path.join(self.out, "P1", "manifest.csv"), encoding="utf-8") as file:
            self.assertNotIn("alice", file.read())
        self.assertEqual(sorted(os.listdir(os.path.join(self.out, "P1"))),
                         ["IMG_1.JPG", "IMG_2.JPG", "IMG_9.HEIC", "IMG_9.MOV", "manifest.csv", "旅行"])

    def test_a_rerun_downloads_nothing_already_saved_and_refetches_a_missing_file(self):
        self.run_fetch()
        first = list(self.nas.downloads)
        self.run_fetch()
        self.assertEqual(self.nas.downloads, first)
        os.remove(os.path.join(self.out, "P1", "旅行", "IMG_1.JPG"))
        self.run_fetch()
        self.assertEqual(self.nas.downloads, [*first, "a3"])
        # A file cut short on disk is fetched again too, a Live Photo when either part is.
        for name, asset in (("IMG_1.JPG", "a1"), ("IMG_9.MOV", "a4")):
            path = os.path.join(self.out, "P1", name)
            with open(path, "rb") as file:
                data = file.read()
            with open(path, "wb") as file:
                file.write(data[: len(data) // 2])
            self.run_fetch()
            self.assertEqual(self.nas.downloads[-1], asset)
            with open(path, "rb") as file:
                self.assertEqual(file.read(), data)
        self.assertEqual(len(self.nas.downloads), len(first) + 3)
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)

    def test_a_rerun_fetches_a_live_photo_whose_mov_was_paired_after_the_first_copy(self):
        self.run_fetch()
        path = os.path.join(self.out, "P1", "manifest.csv")
        self.assertEqual({r["relpath"]: r["kind"] for r in tf.read_manifest(path)}["IMG_1.JPG"], "photo")
        first = list(self.nas.downloads)
        # the MOV is uploaded later and paired to the same asset: same id, the still's size unchanged
        self.nas.paired["a1"] = live_zip("IMG_1.JPG", self.nas.photos["a1"], "IMG_1.MOV")
        self.run_fetch()
        self.assertEqual(self.nas.downloads, [*first, "a1"])
        rows = {r["relpath"]: r for r in tf.read_manifest(path)}
        self.assertEqual([(rows[n]["kind"], rows[n]["pair"]) for n in ("IMG_1.JPG", "IMG_1.MOV")],
                         [("live_photo", "a1"), ("live_video", "a1")])
        self.assertEqual(len(rows), 6)
        self.assertTrue(os.path.exists(os.path.join(self.out, "P1", "IMG_1.MOV")))
        with open(os.path.join(self.out, "P1", "IMG_1.JPG"), "rb") as file:
            self.assertEqual(file.read(), self.nas.photos["a1"])
        # once both parts are here, a third run downloads nothing
        self.run_fetch()
        self.assertEqual(self.nas.downloads, [*first, "a1"])

    def test_a_rerun_moves_out_what_the_nas_no_longer_lists(self):
        self.run_fetch()
        self.nas.hidden = {"a3"}  # deleted on the NAS, e.g. before a re-upload
        self.run_fetch()
        rows = tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))
        self.assertNotIn("旅行/IMG_1.JPG", [r["relpath"] for r in rows])
        self.assertEqual(len(rows), 4)
        self.assertFalse(os.path.exists(os.path.join(self.out, "P1", "旅行", "IMG_1.JPG")))
        removed = self.out + "-removed"
        self.assertTrue(os.path.exists(os.path.join(removed, "P1", "旅行", "IMG_1.JPG")))
        self.assertEqual([r["relpath"] for r in tf.read_manifest(os.path.join(removed, "P1", "manifest.csv"))],
                         ["旅行/IMG_1.JPG"])

    def test_a_name_that_would_leave_the_folder_is_not_written(self):
        self.nas.names = {"a1": "../../outside.jpg", "D1": "..", "a2": "..\\outside.jpg"}
        self.nas.photos["a4"] = live_zip(mov="..")
        lines = []
        self.run_fetch(log=lines.append)
        # a1, a2, a3 (in the folder named ..) and the MOV inside a4, counted in the last line too
        self.assertEqual(len([line for line in lines if "unsafe name" in line]), 4)
        self.assertIn("1 saved, 0 already there, 4 refused for their names", lines[-1])
        rows = tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))
        self.assertEqual([r["relpath"] for r in rows], ["IMG_9.HEIC"])
        self.assertEqual(self.nas.downloads, ["a4"])  # refused by name, before anything is downloaded
        saved = [name for _folder, _dirs, names in os.walk(self.out) for name in names]
        self.assertEqual(sorted(saved), ["IMG_9.HEIC", "manifest.csv", "people.json"])

    def test_names_that_differ_only_in_case_get_two_files(self):
        self.nas.names = {"a1": "IMG_2.jpg"}  # next to a2's IMG_2.JPG
        for _ in range(2):  # and a rerun keeps both
            self.run_fetch()
            rows = {r["source_id"]: r for r in tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))}
            names = [rows["a1"]["relpath"], rows["a2"]["relpath"]]
            self.assertEqual(len({name.casefold() for name in names}), 2, names)
            for asset, name in zip(("a1", "a2"), names, strict=True):
                with open(os.path.join(self.out, "P1", name), "rb") as file:
                    self.assertEqual(file.read(), self.nas.photos[asset])
        self.assertEqual(sorted(self.nas.downloads), ["a1", "a2", "a3", "a4"])

    def test_names_that_differ_only_in_how_an_accent_is_written_get_two_files(self):
        self.nas.names = {"a1": "caf\u00e9.jpg", "a2": "cafe\u0301.JPG"}  # macOS keeps both in one file
        for _ in range(2):  # and a rerun keeps both
            self.run_fetch()
            rows = {r["source_id"]: r for r in tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))}
            self.assertEqual(rows["a1"]["relpath"], "caf\u00e9.jpg")
            self.assertEqual(rows["a2"]["relpath"], "cafe\u0301 (2).JPG")
        self.assertEqual(sorted(self.nas.downloads), ["a1", "a2", "a3", "a4"])

    def test_a_download_cut_short_is_not_kept(self):
        for cut in ("short", "resized"):
            self.nas.cut = cut
            with self.assertRaisesRegex(ConnectionError, "bytes arrived"):
                self.run_fetch()
            saved = [name for _folder, _dirs, names in os.walk(self.out) for name in names]
            self.assertEqual(saved, ["people.json"], cut)
        self.assertEqual(len(self.nas.ended), 2)  # the viewing is closed all the same
        self.nas.cut = None
        self.run_fetch()
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)

    def test_local_path_stays_inside(self):
        inside = tf.local_path(self.out, "旅行/IMG_1.JPG")
        self.assertEqual(inside, os.path.join(os.path.abspath(self.out), "旅行", "IMG_1.JPG"))
        for name in ("../a.jpg", "a/../../b.jpg", "/etc/passwd", "a//b.jpg", "", ".", "..\\a.jpg", "a\\b.jpg", "a\0.jpg"):
            with self.assertRaises(ValueError):
                tf.local_path(self.out, name)

    def test_every_route_it_calls_is_in_the_contract(self):
        self.run_fetch()
        self.run_fetch(scope="space")
        with open(os.path.join(os.path.dirname(__file__), "..", "..", "api", "openapi.yaml"), encoding="utf-8") as file:
            routes = re.findall(r"^  (/api/v1/[^:\s]+):", file.read(), re.MULTILINE)
        known = [re.compile(re.sub(r"\\\{\w+\\\}", "[^/]+", re.escape(route))) for route in routes]
        self.assertGreater(len(known), 100)
        self.assertEqual([path for _method, path in sorted(self.nas.requests)
                          if not any(route.fullmatch(path) for route in known)], [])
        shapes = {re.sub(r"/(u|L|S|g|a|f)\d+(?=/|$)", "/*", path) for _method, path in self.nas.requests}
        self.assertEqual(len(shapes), 11, shapes)  # the docstring's number: every route was exercised

    def test_signed_in_as_the_member_no_viewing_is_opened(self):
        a = args(self.out)
        a.url, a.as_member, a.admin = self.nas.url, True, None
        tf.run_fetch(a, password="member-password-1", log=lambda *_: None)  # noqa: S106  a made-up test password
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)
        self.assertEqual((self.nas.viewing, self.nas.ended), ({}, []))

    def participants(self, records, round_name="2026-12"):
        path = os.path.join(self.out, "round.json")
        with open(path, "w", encoding="utf-8") as file:
            json.dump({"round": round_name, "participants": records}, file)
        return argparse.Namespace(url=self.nas.url, admin="owner", keep_viewing=False, out=self.out, participants=path)

    def test_fetch_all_copies_only_the_sources_each_participant_agreed_to(self):
        # alice agreed to her photo library only, bob to his files space only, carol declined
        a = self.participants([
            {"person": "P1", "account": "alice", "consent": "agreed", "sources": ["library"]},
            {"person": "P2", "account": "bob", "consent": "agreed", "sources": ["space"]},
            {"person": "P3", "account": "carol", "consent": "declined", "sources": []}])
        lines = []
        self.assertEqual(tf.run_fetch_all(a, password="admin-password-1", log=lines.append), [])  # noqa: S106  a made-up test password
        self.assertEqual([(uid, scope) for uid, scope, _ in self.nas.grants], [("u7", "library"), ("u8", "space")])
        self.assertEqual([reason for *_, reason in self.nas.grants],
                         [tf.reason_for("library", "2026-12"), tf.reason_for("space", "2026-12")])
        self.assertIn("相册", self.nas.grants[0][2])
        self.assertNotIn("相册", self.nas.grants[1][2])
        self.assertNotIn("f1", self.nas.downloads)  # alice's space is not copied
        self.assertNotIn("b1", self.nas.downloads)  # bob's library is not copied
        self.assertEqual({r["source"] for r in tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))},
                         {"library"})
        self.assertEqual([(r["relpath"], r["source"]) for r in tf.read_manifest(os.path.join(self.out, "P2", "manifest.csv"))],
                         [("b.jpg", "space")])
        self.assertFalse(os.path.exists(os.path.join(self.out, "P3")))
        self.assertEqual(sorted(self.nas.ended), ["g1", "g2"])
        self.assertIn("P3: declined this round, skipped", lines)
        self.assertEqual({p: v["username"] for p, v in tf.load_people(self.out).items()}, {"P1": "alice", "P2": "bob"})

    def test_fetch_all_flags_copies_a_participant_no_longer_agrees_to(self):
        self.run_fetch(scope="space")  # an earlier round copied alice's space
        a = self.participants([{"person": "P1", "account": "alice", "consent": "agreed", "sources": ["library"]}])
        lines = []
        tf.run_fetch_all(a, password="admin-password-1", log=lines.append)  # noqa: S106  a made-up test password
        self.assertIn("P1: 1 files from space are not agreed this round; set them aside by hand", lines)

    def test_one_failure_does_not_stop_the_rest(self):
        a = self.participants([{"person": "P2", "account": "nobody", "consent": "agreed", "sources": ["library"]},
                               {"person": "P1", "account": "alice", "consent": "agreed", "sources": ["library"]}])
        self.assertEqual(tf.run_fetch_all(a, password="admin-password-1", log=lambda *_: None), ["P2:library"])  # noqa: S106  a made-up test password
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)

    def test_a_participants_file_must_say_who_agreed_to_what(self):
        bad = [
            [{"person": "P1", "account": "alice", "sources": ["library"]}],  # no consent
            [{"person": "P1", "account": "alice", "consent": "agreed", "sources": []}],  # agreed to nothing
            [{"person": "P1", "account": "alice", "consent": "agreed", "sources": ["everything"]}],
            [{"person": "P1", "account": "alice", "consent": "agreed", "sources": ["library"]},
             {"person": "P1", "account": "bob", "consent": "agreed", "sources": ["space"]}],
            [{"person": "alice", "account": "alice", "consent": "agreed", "sources": ["library"]}]]
        for records in bad:
            with self.assertRaises(SystemExit, msg=records):
                tf.load_participants(self.participants(records).participants)
        with self.assertRaises(SystemExit):
            tf.load_participants(self.participants([], round_name="").participants)

    def test_space_scope_takes_only_photos_and_videos(self):
        self.run_fetch(scope="space")
        rows = tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))
        self.assertEqual([(r["relpath"], r["source"], r["lat"]) for r in rows], [("照片/a.jpg", "space", "30.500000")])
        self.assertEqual(self.nas.downloads, ["f1"])

    def test_one_person_one_member(self):
        self.run_fetch()
        with self.assertRaises(SystemExit):
            self.run_fetch(person="P2")  # alice is already P1

    def test_check_flags_a_library_mostly_without_gps(self):
        os.makedirs(os.path.join(self.out, "P2"))
        tf.write_manifest(os.path.join(self.out, "P2", "manifest.csv"), [
            {"relpath": f"{i}.jpg", "source": "library", "source_id": str(i), "media_type": "image/jpeg", "size": 1,
             "sha256": "x", "api_taken_at": f"2025-01-0{i + 1}T10:00:00Z", "exif_taken_at": "",
             "lat": "1.0" if i == 0 else "", "lon": "", "gps_from": "", "fetched_at": "x"} for i in range(3)])
        rows = tf.read_manifest(os.path.join(self.out, "P2", "manifest.csv"))
        rows.append({**rows[0], "relpath": "zero.jpg", "api_taken_at": "0001-01-01T00:00:00Z", "lat": ""})
        tf.write_manifest(os.path.join(self.out, "P2", "manifest.csv"), rows)  # the NAS's zero time is no time
        lines = []
        result = tf.run_check(self.out, log=lines.append)
        self.assertEqual((result["P2"]["photos"], result["P2"]["with_time"], result["P2"]["days"], result["P2"]["first"]),
                         (4, 3, 3, "2025-01-01"))
        self.assertIn("GPS 不到一半", lines[-1])

    def test_exif_times_are_parsed_and_a_blank_or_broken_one_is_no_time(self):
        self.assertEqual(tf._exif_time("2025:08:05 10:00:00"), "2025-08-05 10:00:00")
        self.assertEqual(tf._exif_time("2025-08-05T10:00:00"), "2025-08-05 10:00:00")
        self.assertEqual(tf._exif_time("2025-08-05 10:00:00"), "2025-08-05 10:00:00")
        self.assertEqual(tf._exif_time("2025:08:05 10:00:00\x00"), "2025-08-05 10:00:00")
        for broken in ("    :  :     :  :  ", "2025:13:05 10:00:00", "2025:08:05 25:00:00", "abcd:ef:gh ij:kl:mn",
                       "0000:00:00 00:00:00", "0001-01-01T00:00:00Z", "", None, 20250805):
            self.assertIsNone(tf._exif_time(broken), broken)

    def test_a_blank_capture_time_falls_back_to_the_nas_and_a_rerun_clears_an_old_one(self):
        self.nas.photos["a1"] = jpeg(31.0, when="    :  :     :  :  ")
        self.run_fetch()
        path = os.path.join(self.out, "P1", "manifest.csv")
        rows = {r["relpath"]: r for r in tf.read_manifest(path)}
        self.assertEqual(rows["IMG_1.JPG"]["exif_taken_at"], "")
        self.assertEqual(rows["IMG_1.JPG"]["lat"], "31.500000")
        # a manifest written before the check still holds the blank time: a rerun clears it without a download
        rows["IMG_1.JPG"]["exif_taken_at"] = "    -  -     :  :  "
        tf.write_manifest(path, list(rows.values()))
        downloads = list(self.nas.downloads)
        self.run_fetch()
        self.assertEqual(self.nas.downloads, downloads)
        self.assertEqual({r["relpath"]: r for r in tf.read_manifest(path)}["IMG_1.JPG"]["exif_taken_at"], "")

    def test_gps_tags_without_a_fix_are_no_location(self):
        from PIL import TiffImagePlugin
        zero = TiffImagePlugin.IFDRational(0, 0)
        exif = Image.Exif()
        exif[0x8825] = {1: "N", 2: (zero, zero, zero), 3: "E", 4: (zero, zero, zero)}
        path = os.path.join(self.out, "nofix.jpg")
        Image.new("RGB", (8, 8)).save(path, "JPEG", exif=exif)
        found = tf.file_exif(path)
        self.assertEqual((found["lat"], found["lon"]), (None, None))


if __name__ == "__main__":
    unittest.main()
