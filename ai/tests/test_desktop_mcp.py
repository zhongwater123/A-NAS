"""The desktop's MCP server passes each step to the product service and says what came back.

DesktopToolTests stand in for the MCP SDK, which only the assistant's runtime has.
SdkPathTests run the server under the real SDK and skip without it; make ai-sdk-test
and the system test with the runtime run them and refuse a skip (see
test_companion_mcp.py for how to by hand). How a call without an answer ends is the
companion's too (anas_window_call.py) and tested there.
"""

import unittest
from types import SimpleNamespace

from tests.test_companion_mcp import ASSISTANT, Service, load, needs_sdk, under_sdk

SOURCE = ASSISTANT / "anas_desktop_mcp.py"
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

desktop = load(SOURCE)


class DesktopToolTests(unittest.TestCase):
    def service(self):
        return Service(self, desktop, "DESKTOP")

    def test_a_step_that_was_taken_returns_only_what_the_window_did(self):
        labels = [{"ref": "e1", "name": "上传"}, {"ref": "e3"}, {"name": "无编号"}, "e9"]
        picture = {"mime_type": "image/png", "data": PNG, "width": 1, "height": 1, "annotations": labels}
        page = '- window "相册"\n  - button "上传" [ref=e1]'
        for tool, result, said, *image in (
            ("snapshot", {"snapshot": page}, page),
            ("click", {"clicked": "@e2", "element": "相册"}, '{"clicked": "@e2", "element": "相册"}'),
            ("press", None, "做了。"),
            # A control without a name is its ref alone, and what is no labelled control is left out.
            ("look", picture, "成员桌面此刻的画面如下；用 vision_analyze 看它，并写清要看什么。画面上标出的控件：e1 上传；e3。",
             SimpleNamespace(type="image", data=PNG, mime_type="image/png")),
            ("look", {"mime_type": "text/html", "data": "<script>"}, "桌面的画面没有取到。"),
        ):
            with self.subTest(tool=tool, result=result):
                service = self.service()
                service.serve(200, {"status": "ok", "result": result})
                self.assertEqual(service.call(tool), SimpleNamespace(
                    content=[SimpleNamespace(type="text", text=said), *image], is_error=False))

    def test_only_the_tools_own_arguments_are_passed_on(self):
        service = self.service()
        service.serve(200, {"status": "ok"})
        service.call("snapshot", {"full": True, "url": "https://example.com", "depth": None})
        service.call("click", {"ref": None})
        self.assertEqual(service.received, [("/desktop/call", {"tool": "snapshot", "args": {"full": True}}),
                                            ("/desktop/call", {"tool": "click", "args": {}})])

    def test_a_step_that_was_not_taken_says_why(self):
        self.assertIn("没有在用的桌面", self.service().call("snapshot").content[0].text)
        failed = {"status": "failed", "message": "成员没有允许这一步，NAS 上什么都没有改"}
        for status, body, answer, said in (
            (200, {**failed, "result": {}}, failed, "这一步没有完成：成员没有允许这一步，NAS 上什么都没有改。"),
            (200, {"status": "busy", "reason": "rate-limited"}, {"status": "busy", "reason": "rate-limited"},
             "桌面上的操作太频繁，稍后再试。"),
            (413, {}, desktop.TOO_LONG, "参数不对：参数太长：一次输入最多 4000 字节。"),
        ):
            with self.subTest(status=status, body=body):
                service = self.service()
                service.serve(status, body)
                self.assertEqual(service.call("press", {"key": "Enter"}), SimpleNamespace(
                    content=[SimpleNamespace(type="text", text=said)], structured_content=answer, is_error=False))

    def test_the_tools_never_leave_the_desktop(self):
        # None takes an address.
        self.assertEqual(self.service().tools(), {
            "snapshot": ("full:boolean", ""),
            "click": ("ref", "ref"),
            "type": ("ref text", "ref text"),
            "press": ("key", "key"),
            "scroll": ("direction:up|down", "direction"),
            "look": ("annotate:boolean", ""),
        })


@needs_sdk
class SdkPathTests(unittest.TestCase):
    """The server under the real SDK, called as Hermes's MCP client calls it."""

    def test_a_picture_reaches_the_client_as_an_image(self):
        service = under_sdk(self, SOURCE, "DESKTOP")
        service.serve(200, {"status": "ok", "result": {"mime_type": "image/png", "data": PNG, "width": 1, "height": 1}})
        names, (result,) = service.client_calls(("look", {}))
        self.assertEqual(names, set(desktop.TOOLS))
        self.assertEqual([block.type for block in result.content], ["text", "image"])
        self.assertEqual(result.content[1].data, PNG)

    def test_missing_arguments_reach_the_product_service(self):
        # No SDK error for a missing argument, which Hermes's circuit breaker would count.
        service = under_sdk(self, SOURCE, "DESKTOP")
        service.serve(200, {"status": "rejected", "reason": "bad-request", "message": "缺少参数 ref"})
        _, results = service.client_calls(("click", {}), ("type", {"ref": "e1"}))
        self.assertEqual([result.structured_content["status"] for result in results], ["rejected"] * 2)
        self.assertEqual([call["args"] for _, call in service.received], [{}, {"ref": "e1"}])


if __name__ == "__main__":
    unittest.main()
