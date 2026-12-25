"""The photo tools hand the model what the device read from a photo, and say what to do when refused.

The tests stand in for the MCP SDK, which only the assistant's runtime has, and
for the photo service's assistant socket, using a table of paths or HTTP
replies over socket pairs. What the service gives an assistant (handles in place of
numbers, no view of a document) is tested with it, in internal/photos.
"""

import base64
import importlib.util
import json
import os
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "anas_mcp.py"


class _Result:
    def __init__(self, **fields):
        self.__dict__.update(fields)


class _Server:
    """Stands in for the MCP SDK's server: a tool stays the plain function."""

    def __init__(self, name, instructions=""):
        self.name = name

    def tool(self, description="", **_):
        def keep(function):
            function.description = description
            return function

        return keep


def load():
    stand_ins = {
        "mcp": types.ModuleType("mcp"),
        "mcp.server": types.ModuleType("mcp.server"),
        "mcp_types": types.ModuleType("mcp_types"),
    }
    stand_ins["mcp.server"].MCPServer = _Server
    for name in ("CallToolResult", "ImageContent", "TextContent", "ToolAnnotations"):
        setattr(stand_ins["mcp_types"], name, _Result)
    saved = {name: sys.modules.get(name) for name in stand_ins}
    sys.modules.update(stand_ins)
    try:
        spec = importlib.util.spec_from_file_location("anas_mcp", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


anas = load()
anas.add_cloak_tools()

HANDLE = "⟦身份证号·1a2b3c⟧"
FRONT = {
    "status": "read", "kind": "id_card", "complete": True,
    "text": f"姓名 张三\n性别 男\n住址 某市某路1号\n公民身份号码 {HANDLE}",
    "fields": [
        {"name": "姓名", "value": "张三", "read": "张三", "passed": True, "sensitive": False},
        {"name": "民族", "value": "", "read": "", "passed": False, "sensitive": False},
        {"name": "住址", "value": "某市某路1号", "read": "某市某路1号", "passed": False, "sensitive": False},
        {"name": "公民身份号码", "value": HANDLE, "read": HANDLE, "passed": True, "sensitive": True},
    ],
}
SCREENSHOT = {"status": "read", "kind": "plain", "complete": False, "text": "会议通知 " * 60, "fields": []}


def asset(photo_id, name, text=""):
    item = {"id": photo_id, "name": name, "libraryId": "lib:alice", "mediaType": "image/jpeg",
            "width": 4000, "height": 3000, "sizeBytes": 1234}
    if text:
        item["text"] = text
    return item


class PhotoToolTests(unittest.TestCase):
    def setUp(self):
        self.asked = []
        self.answers = {
            "/libraries": {"items": [{"id": "lib:alice", "kind": "private"}, {"id": "lib:shared", "kind": "shared"}]},
        }
        self.addCleanup(setattr, anas, "photos", anas.photos)
        anas.photos = self.photos

    def photos(self, path, **query):
        self.asked.append(path)
        answer = self.answers[path]
        if isinstance(answer, Exception):
            raise answer
        return answer

    def data(self, result):
        self.assertFalse(getattr(result, "is_error", False), getattr(result, "content", None))
        return json.loads(result.content[0].text)

    def test_a_search_brings_what_was_read_from_the_photos_that_matched_by_it(self):
        self.answers["/search"] = {
            "items": [asset("photo:named", "身份证.jpg"), asset("photo:front", "IMG_1.jpg"), asset("photo:shot", "IMG_2.png"),
                      asset("photo:sea", "IMG_3.jpg")],
            "names": 1, "texts": 2, "closest": 3, "semantic": True,
        }
        self.answers["/assets/photo%3Anamed/text"] = {"status": "none", "complete": False, "fields": []}
        self.answers["/assets/photo%3Afront/text"] = FRONT
        self.answers["/assets/photo%3Ashot/text"] = SCREENSHOT

        named, front, shot, sea = self.data(anas.search_photos("身份证"))["photos"]

        self.assertEqual(front["document"], "身份证人像面")
        # The number is the handle the photo service gave, untouched; empty fields are left out.
        self.assertEqual(front["fields"], {"姓名": "张三", "住址": "某市某路1号", "公民身份号码": HANDLE})
        self.assertEqual(front["unchecked"], ["住址"])
        # A document's fields say it all; its whole text comes with photo_details.
        self.assertNotIn("text", front)
        # A photo that is no document brings the start of its text.
        self.assertEqual(len(shot["text"]), anas.EXCERPT + 1)
        self.assertTrue(shot["text"].endswith("…"))
        for plain in (named, sea):
            self.assertFalse({"document", "fields", "text"} & plain.keys())
        # Only the name and text matches were asked about: the rest matched by the picture.
        self.assertNotIn("/assets/photo%3Asea/text", self.asked)

    def test_a_later_page_skips_text_and_a_failed_read_keeps_the_match(self):
        self.answers["/search"] = {"items": [asset("photo:front", "IMG_1.jpg")], "names": 0, "texts": 1, "closest": 1,
                                   "semantic": True}
        self.answers["/assets/photo%3Afront/text"] = anas.PhotoError("相册暂时连不上，请稍后再试")
        self.assertEqual(self.data(anas.search_photos("身份证"))["photos"][0]["name"], "IMG_1.jpg")

        self.asked.clear()
        self.answers["/assets/photo%3Afront/text"] = FRONT
        self.assertNotIn("fields", self.data(anas.search_photos("身份证", page="next"))["photos"][0])
        self.assertNotIn("/assets/photo%3Afront/text", self.asked)

    def test_details_carry_the_whole_text_and_say_when_it_is_not_all_there(self):
        self.answers["/assets/photo%3Ashot"] = asset("photo:shot", "IMG_2.png", text="read")
        self.answers["/assets/photo%3Ashot/metadata"] = {"exif": {}}
        self.answers["/assets/photo%3Ashot/text"] = SCREENSHOT
        details = self.data(anas.photo_details("photo:shot"))
        self.assertEqual(details["text"], SCREENSHOT["text"])
        self.assertEqual(details["text_status"], "文字没有读完，后面的缺失")

        self.answers["/assets/photo%3Ashot"] = asset("photo:shot", "IMG_2.png", text="queued")
        self.answers["/assets/photo%3Ashot/text"] = {"status": "queued", "complete": False, "fields": []}
        self.assertEqual(self.data(anas.photo_details("photo:shot"))["text_status"], "照片上的文字还没读完")

        # A photo the device reads no text from is not asked about.
        self.asked.clear()
        self.answers["/assets/photo%3Ashot"] = asset("photo:shot", "IMG_2.png")
        self.assertNotIn("text", self.data(anas.photo_details("photo:shot")))
        self.assertNotIn("/assets/photo%3Ashot/text", self.asked)

    def test_incomplete_reading_is_not_a_blank_detail_or_an_error_about_empty_metadata(self):
        self.answers["/assets/photo%3Ashot"] = asset("photo:shot", "IMG.png", text="read")
        self.answers["/assets/photo%3Ashot/metadata"] = {}
        self.answers["/assets/photo%3Ashot/text"] = {"status": "read", "fields": []}
        details = self.data(anas.photo_details("photo:shot"))
        self.assertEqual(details["id"], "photo:shot")
        self.assertNotIn("text", details)
        self.assertIn("未能读取", details["text_status"])
        for status in ("none", "off", "future"):
            self.answers["/assets/photo%3Ashot/text"] = {"status": status}
            details = self.data(anas.photo_details("photo:shot"))
            self.assertEqual(details["id"], "photo:shot")
            self.assertNotIn("text", details)
            self.assertNotIn("text_status", details)

    def test_similarity_waiting_for_analysis_is_not_a_completed_empty_search(self):
        path = "/assets/photo%3Anew/similar"
        self.answers[path] = {"ready": False, "items": []}
        waiting = self.data(anas.similar_photos("photo:new"))
        self.assertEqual(waiting["photos"], [])
        self.assertIn("还没整理好", waiting["note"])
        self.assertEqual(self.asked, [path])
        self.answers[path] = {"ready": True, "items": []}
        self.assertEqual(self.data(anas.similar_photos("photo:new")), {"photos": []})

    def test_search_without_query_vector_can_still_match_stored_text(self):
        self.answers["/search"] = {"items": [asset("photo:shot", "IMG_2.png")], "names": 0, "texts": 1,
                                   "closest": 1, "semantic": False}
        self.answers["/assets/photo%3Ashot/text"] = SCREENSHOT
        data = self.data(anas.search_photos("会议"))
        self.assertIn("会议", data["photos"][0]["text"])
        self.assertIn("未按画面相似度搜索", data["note"])
        self.assertNotIn("只按名称", data["note"])


def reply(body, status="200 OK"):
    if not isinstance(body, bytes):
        body = json.dumps(body).encode()
    return f"HTTP/1.1 {status}\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body


class PhotoResponseTests(unittest.TestCase):
    """Exercise http.client and the tools together, including ordinary mid-response disconnects."""

    def exchange(self, call, *steps):
        sockets = []

        def connect(conn):
            self.assertEqual(conn.path, anas.PHOTOS)
            self.assertLess(len(sockets), len(steps), "unexpected extra photo request")
            _, response = steps[len(sockets)]
            client, peer = socket.socketpair()
            self.addCleanup(client.close)
            self.addCleanup(peer.close)
            client.settimeout(2)
            peer.settimeout(2)
            peer.sendall(response)
            peer.shutdown(socket.SHUT_WR)
            sockets.append((client, peer))
            conn.sock = client

        with patch.object(anas.UnixHTTP, "connect", connect):
            result = call()
        for (client, peer), (path, _) in zip(sockets, steps, strict=True):
            self.assertEqual(client.fileno(), -1)
            with peer.makefile("rb") as request:
                self.assertEqual(request.readline(), f"GET /api/v1/photos{path} HTTP/1.1\r\n".encode())
        return result

    def test_interrupted_optional_text_keeps_both_matches_and_the_next_reading(self):
        found = {"items": [asset("photo:a", "a.jpg"), asset("photo:b", "b.jpg")], "names": 1, "texts": 1,
                 "closest": 2, "semantic": True, "next": "more"}
        libs = {"items": [{"id": "lib:alice", "kind": "private"}]}
        incomplete = [{}, {"status": 1}, {"status": ""}, {"status": "read"},
                      {**SCREENSHOT, "fields": {}}, {**SCREENSHOT, "fields": [None]},
                      {**SCREENSHOT, "fields": [{"name": "标题", "value": "未核对"}]},
                      {**SCREENSHOT, "text": None}, {**SCREENSHOT, "kind": []}]
        refusals = [reply({"error": error}, "503 Service Unavailable")
                    for error in ("busy", {"code": ["busy"]}, {"message": ["busy"]})]
        for broken in (reply(SCREENSHOT)[:-2], reply(b""), reply(b"not JSON"), reply(None),
                       *map(reply, incomplete), *refusals):
            with self.subTest(length=len(broken)):
                result = self.exchange(lambda: anas.search_photos("ticket"),
                                       ("/search?q=ticket&limit=30", reply(found)), ("/libraries", reply(libs)),
                                       ("/assets/photo%3Aa/text", broken), ("/assets/photo%3Ab/text", reply(FRONT)))
                data = json.loads(result.content[0].text)
                self.assertEqual(data, result.structured_content)
                self.assertEqual((data["closest"], data["next"]), (2, "more"))
                first, second = data["photos"]
                self.assertEqual([first["id"], second["id"]], ["photo:a", "photo:b"])
                self.assertIn("未能读取", first["text_status"])
                self.assertNotIn("text", first)
                self.assertEqual(second["fields"]["公民身份号码"], HANDLE)

    def test_incomplete_required_response_is_a_tool_error_not_an_empty_result_or_image(self):
        chunk = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\npart"
        for call, path, body in (
            (anas.browse_photos, "/libraries", chunk),
            (lambda: anas.photo_details("photo:a"), "/assets/photo%3Aa", reply(b"")),
            (lambda: anas.look_at_photo("photo:a"), "/assets/photo%3Aa/view", reply(b"picture")[:-2]),
            (lambda: anas.look_at_photo("photo:a"), "/assets/photo%3Aa/view", chunk),
            (lambda: anas.look_at_photo("photo:a"), "/assets/photo%3Aa/view", reply(b"")),
        ):
            with self.subTest(path=path, length=len(body)):
                result = self.exchange(call, (path, body))
                self.assertTrue(getattr(result, "is_error", False))
                self.assertEqual([part.type for part in result.content], ["text"])
                self.assertIn("稍后再试", result.content[0].text)

    def test_complete_view_and_refusal_keep_their_original_meaning(self):
        path = "/assets/photo%3Aa/view"
        image = self.exchange(lambda: anas.look_at_photo("photo:a"), (path, reply(b"synthetic jpeg")))
        self.assertEqual(base64.b64decode(image.content[1].data), b"synthetic jpeg")
        for code, hint in (("sensitive_photo", "photo_details"), ("unread_photo", "还没读完")):
            refusal = reply({"error": {"code": code}}, "403 Forbidden")
            result = self.exchange(lambda: anas.look_at_photo("photo:a"), (path, refusal))
            self.assertTrue(result.is_error)
            self.assertIn(hint, result.content[0].text)


class RefusalTests(unittest.TestCase):
    def test_a_refused_view_tells_the_model_what_to_do_instead(self):
        refusal = json.dumps({"error": {"code": "sensitive_photo", "message": "the photo is an ID card"}}).encode()
        error = anas.refused(403, refusal)
        self.assertEqual(error.code, "sensitive_photo")
        self.assertIn("photo_details", str(error))
        self.assertIn("句柄", str(error))
        self.assertIn("还没读完", str(anas.refused(403, b'{"error": {"code": "unread_photo", "message": "x"}}')))

    def test_any_other_refusal_keeps_the_photo_services_words(self):
        error = anas.refused(404, b'{"error": {"code": "not_found", "message": "photo library item was not found"}}')
        self.assertEqual((error.code, str(error)), ("not_found", "photo library item was not found"))
        self.assertEqual(str(anas.refused(502, b"<html>")), "相册返回了看不懂的结果（502）")
        self.assertEqual(str(anas.refused(500, b"{}")), "相册返回 500")


class CloakToolTests(unittest.TestCase):
    """The cloak's tools pass the model's arguments on as written: the member's card was made
    from the same call, so nothing may be added or changed on the way."""

    def setUp(self):
        self.calls = []
        self.addCleanup(setattr, anas, "cloak", anas.cloak)
        anas.cloak = self.cloak
        self.nas = tempfile.TemporaryDirectory()
        self.addCleanup(self.nas.cleanup)
        self.addCleanup(setattr, anas, "NAS", anas.NAS)
        anas.NAS = os.path.realpath(self.nas.name) + os.sep

    def cloak(self, op, body):
        self.calls.append((op, body))
        return json.dumps({"result": "done"} if op == "apply" else {"items": []})

    def test_read_only_tools_leave_out_what_the_model_did_not_write(self):
        anas.cloak_status()
        anas.cloak_status(profile="Cleo Sample")
        anas.cloak_guide(topic="channel", state="TX")
        self.assertEqual(self.calls, [("status", {}), ("status", {"profile": "Cleo Sample"}),
                                      ("guide", {"topic": "channel", "state": "TX"})])

    def test_a_change_goes_on_as_the_model_wrote_it(self):
        self.assertEqual(anas.cloak_send_letters(profile="self", brokers=["acxiom", "nuwber"]), "done")
        anas.cloak_review_reply(profile="self", reply="r-1", verdict="deleted", note="")
        (op, first), (_, second) = self.calls[:2]
        self.assertEqual(op, "apply")
        self.assertEqual(first["tool"], "mcp__anas__cloak_send_letters")
        self.assertEqual(first["args"], {"profile": "self", "brokers": ["acxiom", "nuwber"]})
        self.assertEqual(first["attachment"], "")
        self.assertEqual(second["args"], {"profile": "self", "reply": "r-1", "verdict": "deleted"})
        anas.cloak_send_appeal(profile="self", broker="acxiom")
        self.assertEqual(self.calls[-1][1]["tool"], "mcp__anas__cloak_send_appeal")
        self.assertEqual(self.calls[-1][1]["args"], {"profile": "self", "broker": "acxiom"})

    def test_the_shared_calls_are_sent_as_the_product_service_expects(self):
        # internal/cloak/contract_test.go reads the same cases: the card's call and this one
        # must come to the same digest there.
        fixture = Path(__file__).parent / "fixtures" / "cloak-apply.json"
        for case in json.loads(fixture.read_text(encoding="utf-8")):
            name = case["tool"].removeprefix("mcp__anas__")
            getattr(anas, name)(**case["written"])
            op, body = self.calls[-1]
            self.assertEqual((op, body["tool"], body["args"]), ("apply", case["tool"], case["sent"]))

    def test_profiles_are_filled_in_on_the_settings_page(self):
        # What is said to VNAS goes to its cloud model: no tool takes a profile's details, and
        # the tools say where the profile is filled in instead of claiming it stays on the NAS.
        self.assertFalse(hasattr(anas, "cloak_save_profile"))
        self.assertIn("设置 → 隐形斗篷", anas.CLOAK_NOTE)
        self.assertIn("云端", anas.CLOAK_NOTE)
        self.assertNotIn("只存在", anas.CLOAK_NOTE)
        # A reply that waits is read by the member on the settings page; the
        # tools never offer its words.
        self.assertNotIn("摘要", anas.cloak_status.description)
        self.assertIn("往来邮件", anas.cloak_review_reply.description)
        self.assertIn("不要猜", anas.cloak_review_reply.description)
        # What the member did themselves is theirs to record there too.
        self.assertIn("我办完了", anas.CLOAK_NOTE)

    def test_a_drop_screenshot_is_read_from_the_nas_only(self):
        picture = Path(self.nas.name) / "drop.png"
        picture.write_bytes(b"\x89PNG\r\n\x1a\n picture")
        anas.cloak_record_drop(profile="self", stage="submitted", screenshot=str(picture))
        body = self.calls[-1][1]
        self.assertEqual(body["args"], {"profile": "self", "stage": "submitted", "screenshot": str(picture)})
        self.assertEqual(base64.b64decode(body["attachment"]), picture.read_bytes())

        with tempfile.NamedTemporaryFile(suffix=".png") as outside:
            self.assertIn("/nas/", anas.cloak_record_drop(profile="self", stage="status", screenshot=outside.name))
        self.assertIn("读不到", anas.cloak_record_drop(profile="self", stage="status", screenshot=str(Path(self.nas.name) / "none.png")))
        large = Path(self.nas.name) / "large.png"
        large.write_bytes(b"0" * (anas.MAX_SCREENSHOT + 1))
        self.assertIn("10 MiB", anas.cloak_record_drop(profile="self", stage="status", screenshot=str(large)))
        self.assertEqual(len(self.calls), 1)

    def test_the_shared_note_is_said_once(self):
        described = [function.description for function, _ in anas.CLOAK_TOOLS]
        self.assertEqual(sum(anas.CLOAK_NOTE in text for text in described), 1)
        self.assertIn(anas.CLOAK_NOTE, anas.cloak_status.description)
        self.assertTrue(all(text.startswith("隐形斗篷：") for text in described))

    def test_the_tools_are_there_only_while_the_cloak_is_on(self):
        for answer, on in [(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}", True),
                           (b"HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}", False),
                           # Busy, or gone in the middle: not an answer to the question.
                           (b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\n{}", True),
                           (b"", True)]:
            ours, theirs = socket.socketpair()
            with theirs, patch.object(anas.UnixHTTP, "connect", lambda conn, sock=ours: setattr(conn, "sock", sock)):
                theirs.sendall(answer)
                theirs.shutdown(socket.SHUT_WR)
                self.assertIs(anas.cloak_on(), on, answer)
        empty = os.path.join(self.nas.name, "empty.sock")
        Path(empty).touch()
        for path in (os.path.join(self.nas.name, "no.sock"), empty):
            with patch.object(anas, "CLOAK", path):
                self.assertFalse(anas.cloak_on(), path)


if __name__ == "__main__":
    unittest.main()
