"""The photo tools hand the model what the device read from a photo, and say what to do when refused.

The tests stand in for the MCP SDK, which only the assistant's runtime has, and
for the photo service's assistant socket: `photos` answers from a table of
paths. What the photo service itself gives an assistant (handles in place of
numbers, no view of a document) is tested with it, in internal/photos.
"""

import contextlib
import importlib.util
import json
import socket
import sys
import types
import unittest
import urllib.parse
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

    def tool(self, **_):
        return lambda function: function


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


class PhotoTransportTests(unittest.TestCase):
    """Run the tool's GETs through stdlib HTTP, without a service or a library."""

    def reads(self, call, replies):
        pending = iter(replies)
        observed = []

        def connect(connection):
            self.assertEqual(connection.path, anas.PHOTOS)
            client, service = socket.socketpair()
            stack.enter_context(client)
            stack.enter_context(service)
            for sock in (client, service):
                sock.settimeout(2)
            path, query, raw = next(pending)
            service.sendall(raw)
            service.shutdown(socket.SHUT_WR)
            observed.append((path, query, service))
            connection.sock = client

        with contextlib.ExitStack() as stack, patch.object(anas.UnixHTTP, "connect", connect):
            result = call()
            self.assertEqual(len(observed), len(replies))
            for path, query, service in observed:
                with service.makefile("rb") as received:
                    method, route, http = received.readline().decode().rstrip().split(" ")
                    _, end_headers, remainder = received.read().partition(b"\r\n\r\n")
                    self.assertEqual((end_headers, remainder), (b"\r\n\r\n", b""))
                uri = urllib.parse.urlsplit(route)
                self.assertEqual((method, uri.path, http), ("GET", "/api/v1/photos" + path, "HTTP/1.1"))
                self.assertEqual(urllib.parse.parse_qs(uri.query), query)
        return result

    def response(self, body, *, status=200, complete=True):
        length = len(body) + (0 if complete else 64)
        return f"HTTP/1.1 {status} Fixture\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n".encode() + body

    def libraries(self):
        return ("/libraries", {}, self.response(b'{"items":[{"id":"lib:alice","kind":"private"}]}'))

    def test_truncated_month_read_says_retry_and_the_next_read_can_succeed(self):
        item = asset("photo:shore", "海边.jpg")
        month = "/libraries/lib:alice/timeline"
        query = {"limit": ["500"], "month": ["2026-12"]}
        body = json.dumps({"items": [item]}).encode()
        # Even if the available bytes are valid JSON, do not pass them off as all thumbnails.
        result = self.reads(lambda: anas.browse_photos(month="2026-12"), [
            self.libraries(), (month, query, self.response(body, complete=False)),
        ])
        self.assertIs(result.is_error, True)
        self.assertEqual(result.content[0].text, "相册：相册暂时连不上，请稍后再试")
        recovered = self.reads(lambda: anas.browse_photos(month="2026-12"), [
            self.libraries(), (month, query, self.response(body)),
        ])
        self.assertFalse(getattr(recovered, "is_error", False))
        self.assertEqual(recovered.structured_content["photos"],
                         [{"id": "photo:shore", "name": "海边.jpg", "library": "我的"}])

    def test_a_truncated_optional_text_read_keeps_the_successful_search(self):
        item = asset("photo:shore", "海边.jpg")
        page = json.dumps({"items": [item], "names": 1, "semantic": True}).encode()
        partial = b"HTTP/1.1 200 Fixture\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc"
        result = self.reads(lambda: anas.search_photos("海边"), [
            ("/search", {"q": ["海边"], "limit": ["30"]}, self.response(page)),
            self.libraries(), ("/assets/photo%3Ashore/text", {}, partial),
        ])
        self.assertFalse(getattr(result, "is_error", False))
        self.assertEqual(result.structured_content["photos"],
                         [{"id": "photo:shore", "name": "海边.jpg", "library": "我的"}])

    def test_a_truncated_picture_is_not_forwarded_and_nominal_replies_are_unchanged(self):
        route = "/assets/photo%3Ashore/view"
        fixture = b"\xff\xd8\xff\xd9"
        result = self.reads(lambda: anas.look_at_photo("photo:shore"), [(route, {}, self.response(fixture, complete=False))])
        self.assertIs(result.is_error, True)
        self.assertEqual(len(result.content), 1)
        self.assertIn("请稍后再试", result.content[0].text)
        recovered = self.reads(lambda: anas.look_at_photo("photo:shore"), [(route, {}, self.response(fixture))])
        self.assertEqual((recovered.content[1].data, recovered.content[1].mime_type), ("/9j/2Q==", "image/jpeg"))
        refused = self.reads(lambda: anas.look_at_photo("photo:shore"), [
            (route, {}, self.response(b'{"error":{"code":"unread_photo"}}', status=403)),
        ])
        self.assertIs(refused.is_error, True)
        self.assertIn("不要改用别的办法", refused.content[0].text)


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

    def test_a_later_page_and_a_failed_read_leave_the_results_as_they_are(self):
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


if __name__ == "__main__":
    unittest.main()
