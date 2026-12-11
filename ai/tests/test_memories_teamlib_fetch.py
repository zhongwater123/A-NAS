"""The team-library copy against a fake NAS: viewing, every directory and page, originals, resume."""

import argparse
import hashlib
import io
import json
import os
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
    token on writes, and the member's library and space visible only while viewing."""

    def __init__(self):
        self.viewing = None
        self.downloads = []
        self.ended = []
        self.hidden = set()
        self.member = False
        self.photos = {"a1": jpeg(31.0, offset="+08:00"), "a2": jpeg(None), "a3": jpeg(32.0), "a4": live_zip()}
        self.files = {"f1": jpeg(30.0), "f2": b"not media"}
        self.paired = {}  # asset id -> the Live Photo ZIP once a MOV is paired to it later (same id, same still size)
        nas = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, status, body=b"", kind="application/json"):
                data = json.dumps(body).encode() if isinstance(body, (dict, list)) else body
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(data)))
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
                if self.path == "/api/v1/users/u7/viewing":
                    body = self.body()
                    if body.get("password") != "admin-password-1" or not body.get("reason"):
                        return self.send(422, {"error": "reason"})
                    if nas.viewing:
                        return self.send(409, {"error": "already"})
                    nas.viewing = body["scope"]
                    return self.send(201, {"id": "g1", "scope": body["scope"], "spaceId": "x", "ownerUserId": "u7",
                                           "reason": body["reason"], "grantedAt": "x", "expiresAt": "x"})
                return self.send(404, {"error": "no"})

            def do_DELETE(self):
                if self.path == "/api/v1/viewing/g1" and self.headers.get("X-CSRF-Token") == "t1":
                    nas.ended.append("g1")
                    nas.viewing = None
                    return self.send(204)
                return self.send(404, {"error": "no"})

            def do_GET(self):
                if not self.signed_in():
                    return self.send(401, {"error": "login"})
                url = urllib.parse.urlparse(self.path)
                query = dict(urllib.parse.parse_qsl(url.query))
                path = url.path
                if path == "/api/v1/users":
                    return self.send(200, {"items": [{"id": "u0", "username": "owner", "role": "admin", "status": "active"},
                                                     {"id": "u7", "username": "alice", "role": "member", "status": "active"}]})
                if path == "/api/v1/photos/libraries":
                    items = [{"id": "L0", "kind": "private", "ownerUserId": "u0", "createdAt": "x"}]
                    if (nas.viewing == "library" or nas.member):
                        items.append({"id": "L7", "kind": "private", "ownerUserId": "u7", "createdAt": "x"})
                    return self.send(200, {"items": items})
                if path == "/api/v1/photos/libraries/L0/entries":  # the administrator's own, empty library
                    return self.send(200, {"directories": [], "assets": []})
                if path == "/api/v1/photos/libraries/L7/entries" and (nas.viewing == "library" or nas.member):
                    def asset(i, name, **extra):
                        size = len(nas.photos[i])
                        if i in nas.paired:
                            extra = {**extra, "motion": {"kind": "live-photo", "duration": 2}}
                        return {"id": i, "libraryId": "L7", "name": name, "mediaType": "image/jpeg", "sizeBytes": size,
                                "takenAt": "2025-08-05T10:00:00Z", **extra}
                    if query.get("directoryId") == "D1":
                        return self.send(200, {"directories": [], "assets": [
                            asset("a3", "IMG_1.JPG")] if "a3" not in nas.hidden else []})
                    if query.get("cursor") == "p2":
                        return self.send(200, {"directories": [], "assets": [
                            asset("a4", "IMG_9.HEIC", motion={"kind": "live-photo", "duration": 2}),
                            {**asset("a2", "gone.JPG"), "trash": {"at": "x"}}]})
                    return self.send(200, {"directories": [{"id": "D1", "libraryId": "L7", "name": "旅行"}],
                                           "assets": [asset("a1", "IMG_1.JPG"), asset("a2", "IMG_2.JPG")], "next": "p2"})
                if path.startswith("/api/v1/photos/assets/") and (nas.viewing == "library" or nas.member):
                    asset_id, what = path.split("/")[5], path.split("/")[6]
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
                    if nas.viewing == "space":
                        items.append({"id": "S7", "kind": "private", "ownerUserId": "u7", "name": "alice", "createdAt": "x"})
                    return self.send(200, {"items": items})
                if path == "/api/v1/spaces/S0/entries":  # the administrator's own, empty space
                    return self.send(200, {"items": []})
                if path == "/api/v1/spaces/S7/entries" and nas.viewing == "space":
                    if query.get("parentId") == "d1":
                        return self.send(200, {"items": [{"id": "f1", "spaceId": "S7", "name": "a.jpg", "kind": "file",
                                                          "sizeBytes": len(nas.files["f1"]), "modifiedAt": "x"}]})
                    return self.send(200, {"items": [{"id": "d1", "spaceId": "S7", "name": "照片", "kind": "directory",
                                                      "sizeBytes": 0, "modifiedAt": "x"},
                                                     {"id": "f2", "spaceId": "S7", "name": "notes.txt", "kind": "file",
                                                      "sizeBytes": 9, "modifiedAt": "x"}]})
                if path.startswith("/api/v1/files/") and nas.viewing == "space":
                    file_id = path.split("/")[4]
                    nas.downloads.append(file_id)
                    return self.send(200, nas.files[file_id], "image/jpeg")
                return self.send(404, {"error": "no"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def args(out, scope="library", person="P1"):
    return argparse.Namespace(url=None, admin="owner", member="alice", person=person, scope=scope,
                              reason=tf.REASON, keep_viewing=False, out=out)


class TeamlibFetchTest(unittest.TestCase):
    def setUp(self):
        self.nas = FakeNas()
        self.out = tempfile.mkdtemp()

    def tearDown(self):
        self.nas.close()

    def run_fetch(self, scope="library", person="P1"):
        a = args(self.out, scope, person)
        a.url = self.nas.url
        return tf.run_fetch(a, password="admin-password-1", log=lambda *_: None)  # noqa: S106  a made-up test password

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

    def test_signed_in_as_the_member_no_viewing_is_opened(self):
        a = args(self.out)
        a.url, a.as_member, a.admin = self.nas.url, True, None
        tf.run_fetch(a, password="member-password-1", log=lambda *_: None)  # noqa: S106  a made-up test password
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)
        self.assertEqual((self.nas.viewing, self.nas.ended), (None, []))

    def test_fetch_all_signs_in_once_and_one_unknown_member_does_not_stop_the_rest(self):
        a = argparse.Namespace(url=self.nas.url, admin="owner", scope="library", reason=tf.REASON,
                               keep_viewing=False, out=self.out, pairs=["P2=nobody", "P1=alice"])
        failed = tf.run_fetch_all(a, password="admin-password-1", log=lambda *_: None)  # noqa: S106  a made-up test password
        self.assertEqual(failed, ["P2"])
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)
        self.assertEqual(self.nas.ended, ["g1"])
        with self.assertRaises(SystemExit):
            tf.run_fetch_all(argparse.Namespace(**{**vars(a), "pairs": ["P1=alice", "P1=bob"]}), password="x")  # noqa: S106  a made-up test password

    def test_fetch_all_with_all_keeps_known_numbers_and_numbers_new_accounts(self):
        # owner is already P2 from an earlier round; alice is new and takes the first free number.
        tf.save_people(self.out, {"P2": {"username": "owner", "userId": "u0"}})
        a = argparse.Namespace(url=self.nas.url, admin="owner", scope="library", reason=tf.REASON,
                               keep_viewing=False, out=self.out, pairs=[], all=True)
        self.assertEqual(tf.run_fetch_all(a, password="admin-password-1", log=lambda *_: None), [])  # noqa: S106  a made-up test password
        people = tf.load_people(self.out)
        self.assertEqual({p: v["username"] for p, v in people.items()}, {"P1": "alice", "P2": "owner"})
        self.assertEqual(len(tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))), 5)
        # a second round finds nobody new and keeps the numbers
        tf.run_fetch_all(a, password="admin-password-1", log=lambda *_: None)  # noqa: S106  a made-up test password
        self.assertEqual(tf.load_people(self.out), people)

    def test_fetch_all_with_all_tries_the_files_space_when_there_is_no_photo_library(self):
        from unittest import mock
        a = argparse.Namespace(url=self.nas.url, admin="owner", scope="library", reason=tf.REASON,
                               keep_viewing=False, out=self.out, pairs=["P1=alice", "P2=owner"], all=True)
        real = tf.library_items

        def no_library(client, user_id):
            if user_id == "u7":
                raise SystemExit("the member's private library is not visible: is the viewing open, with scope library?")
            return real(client, user_id)
        with mock.patch.object(tf, "library_items", no_library):
            self.assertEqual(tf.run_fetch_all(a, password="admin-password-1", log=lambda *_: None), [])  # noqa: S106  a made-up test password
        rows = tf.read_manifest(os.path.join(self.out, "P1", "manifest.csv"))
        self.assertEqual([(r["relpath"], r["source"]) for r in rows], [("照片/a.jpg", "space")])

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
