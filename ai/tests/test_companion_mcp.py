"""The companion's MCP server answers every call as a result, and passes on only what the model gave.

CompanionToolTests stand in for the MCP SDK, which only the assistant's runtime
has. SdkPathTests run the server under the real SDK and skip without it, unless
ANAS_COMPANION_MCP_SDK=required, which makes the missing SDK a failure. make
ai-sdk-test (in make check-steps, so in CI) runs them so, under the SDK
Hermes's lock pins (ai/assistant/companion-mcp-sdk.txt); the system test
with the runtime (ANAS_SYSTEM_TEST_ASSISTANT_RUNTIME) runs them under the
runtime itself, and refuses a skip. By hand, with the runtime's Python and its
packages (ai/assistant-spike/build-runtime.sh):

    PYTHONPATH=<runtime venv>/lib/python3.14/site-packages <runtime python> -m unittest tests.test_companion_mcp

The tests of the desktop's and the montage's servers and of the waker use load and Service too.
"""

import asyncio
import importlib.util
import json
import os
import socket
import socketserver
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ASSISTANT = Path(__file__).resolve().parents[1] / "assistant"
SOURCE = ASSISTANT / "anas_companion_mcp.py"
# The servers import what they share from their own folder (anas_window_call.py).
sys.path.insert(0, str(ASSISTANT))
SDK = bool(importlib.util.find_spec("mcp") and importlib.util.find_spec("mcp_types"))
SDK_REQUIRED = os.environ.get("ANAS_COMPANION_MCP_SDK") == "required"
needs_sdk = unittest.skipUnless(
    SDK or SDK_REQUIRED, "the MCP SDK is in the assistant's runtime and make ai-sdk-test only")


def execute(source):
    spec = importlib.util.spec_from_file_location(source.stem.replace("-", "_"), source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load(source):
    """A server module with stand-ins for the MCP SDK and anyio: what it answers are plain values."""
    async def run_sync(function, *args):
        return function(*args)

    to_thread = SimpleNamespace(run_sync=run_sync)
    answers = ("CallToolResult", "ImageContent", "ListToolsResult", "TextContent", "Tool", "ToolAnnotations")
    with patch.dict(sys.modules, {
        "mcp.server": SimpleNamespace(Server=lambda name, **given: SimpleNamespace(name=name, **given)),
        "mcp.server.stdio": SimpleNamespace(stdio_server=None),
        "mcp_types": SimpleNamespace(**dict.fromkeys(answers, SimpleNamespace)),
        "anyio": SimpleNamespace(to_thread=to_thread),
        "anyio.to_thread": to_thread,
    }):
        return execute(source)


class Service:
    """The service behind a module's Unix socket, whose path the module has in attribute; nobody serves it at first."""

    def __init__(self, case, module, attribute):
        self.case, self.module, self.received = case, module, []
        self.path = os.path.join(case.enterContext(tempfile.TemporaryDirectory()), "service.sock")
        case.enterContext(patch.object(module, attribute, self.path))

    def serve(self, status, body=None):
        """Answers each call so. Without a status it goes away once it has read the call."""
        received = self.received

        class Handler(BaseHTTPRequestHandler):
            wbufsize = -1  # Head and body at once: some callers read no further than the status.

            def do_POST(self):
                received.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                if status is not None:
                    self.send_response(status)
                    self.end_headers()
                    self.wfile.write(body if isinstance(body, bytes) else json.dumps(body).encode())

            def log_message(self, *_):
                pass

        server = socketserver.UnixStreamServer(self.path, Handler)
        self.case.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.case.addCleanup(server.shutdown)

    def call(self, tool, arguments=None):
        """The server's answer, asked for as the SDK does. Never an error: Hermes's circuit breaker counts those."""
        result = asyncio.run(self.module.server.on_call_tool(None, SimpleNamespace(name=tool, arguments=arguments)))
        self.case.assertIs(result.is_error, False)
        return result

    def tools(self):
        """Each tool the model is shown, with its arguments (text unless said otherwise) and the ones it must give."""
        def shown(name, schema):
            kind = "|".join(schema["enum"]) if "enum" in schema else schema["type"]
            return name if kind == "string" else f"{name}:{kind}"

        return {tool.name: (" ".join(shown(*argument) for argument in tool.input_schema["properties"].items()),
                            " ".join(tool.input_schema["required"]))
                for tool in asyncio.run(self.module.server.on_list_tools(None, None)).tools}

    def client_calls(self, *calls):
        """The names of the tools, and each call's answer, as Hermes's MCP client gets them under the real SDK."""
        import anyio
        from mcp.client import Client

        async def run():
            async with Client(self.module.server) as client:
                listed = await client.list_tools()
                return {tool.name for tool in listed.tools}, [await client.call_tool(*call) for call in calls]

        names, results = anyio.run(run)
        self.case.assertEqual([result.is_error for result in results], [False] * len(calls))
        return names, results


def under_sdk(case, source, attribute):
    """A server under the real SDK, with its service."""
    if not SDK:
        case.fail("ANAS_COMPANION_MCP_SDK=required, but the MCP SDK cannot be imported")
    return Service(case, execute(source), attribute)


companion = load(SOURCE)


class CompanionToolTests(unittest.TestCase):
    def service(self):
        return Service(self, companion, "COMPANION")

    def test_the_answer_of_the_window_is_the_result_and_one_line_of_text(self):
        for answer, said in (
            ({"status": "ok", "x": 0.1, "y": 0.5}, "伙伴照做了。"),
            ({"status": "rejected", "reason": "member-quiet", "message": "成员让伙伴安静了，只有成员能叫醒它"},
             "伙伴没有照做（member-quiet）：成员让伙伴安静了，只有成员能叫醒它。"),
            ({"status": "cancelled", "reason": "turn-ended"}, "动画没播完就停了（turn-ended）。"),
            # A page from before the companion went over windows can still be open: it says where the companion went.
            ({"status": "ok", "x": 0.198, "y": 0.5, "stepped_aside": True},
             "伙伴没去要求的位置：为了不挡住最上层的窗口（通常是 VNAS 窗口），它停在 x=0.198、y=0.5。"),
        ):
            with self.subTest(answer=answer):
                service = self.service()
                service.serve(200, answer)
                self.assertEqual(service.call("wake"), SimpleNamespace(
                    content=[SimpleNamespace(type="text", text=said)], structured_content=answer, is_error=False))

    def test_only_the_tools_own_arguments_are_passed_on_and_as_the_model_wrote_them(self):
        service = self.service()
        service.serve(200, {"status": "ok"})
        calls = (
            ("position", {"x": 0.5, "y": "0.5", "mode": "teleport", "lock": None, "url": "http://example.com"},
             {"x": 0.5, "y": "0.5", "mode": "teleport"}),
            ("anim", {"facing": "", "lock": ""}, {"facing": "", "lock": ""}),
            ("lock", None, {}),
        )
        for tool, given, _ in calls:
            service.call(tool, given)
        self.assertEqual(service.received, [("/call", {"tool": tool, "args": sent}) for tool, _, sent in calls])
        # A lone surrogate, as JSON's \ud800 decodes, which UTF-8 cannot carry: the call never leaves.
        refused = service.call("broadcast", {"text": "\ud800"}).structured_content
        self.assertEqual((refused["status"], refused["reason"]), ("rejected", "bad-request"))
        self.assertEqual(len(service.received), len(calls))

    def test_a_call_without_an_answer_of_the_window_says_what_is_known_of_it(self):
        for status, body, said, words in (
            (403, {"error": {"code": "authentication_required"}}, "no_desktop", "没有在用的桌面"),
            (200, ["ok"], "no_desktop", "伙伴没有动"),
            (200, b"<html>", "no_desktop", "伙伴没有动"),
            (400, {}, "rejected", "bad-request"),
            # The product service reads at most 8 KiB; the model hears what is too long.
            (413, {}, "rejected", "200 字"),
            # Gone with the call on its way: the window may have acted, so not "nothing happened".
            (None, None, "timeout", "不知道伙伴动了没有"),
        ):
            with self.subTest(status=status, body=body):
                service = self.service()
                service.serve(status, body)
                result = service.call("broadcast", {"text": "长" * 4000})
                self.assertEqual(result.structured_content["status"], said)
                self.assertIn(words, result.content[0].text)

    def test_a_service_that_never_answers_is_a_timeout(self):
        service = self.service()
        listener = self.enterContext(socket.socket(socket.AF_UNIX))
        listener.bind(service.path)
        listener.listen()
        with patch.object(companion, "TIMEOUT", 0.2):
            self.assertEqual(service.call("wake").structured_content, {"status": "timeout"})

    def test_the_mount_point_alone_is_no_desktop(self):
        # A scheduled task's sandbox sees the empty file the socket is bound over elsewhere.
        service = self.service()
        Path(service.path).touch()
        self.assertEqual(service.call("wake").structured_content, {"status": "no_desktop"})

    def test_a_connection_closed_before_the_call_was_sent_is_busy_not_a_timeout(self):
        # Over the member's connections the product service answers as it accepts one, before it reads
        # anything: sending the call fails, and the answer is still there to read.
        busy = {"reason": "rate-limited", "status": "busy"}
        for left, said in ((b"HTTP/1.1 200 OK\r\n\r\n" + json.dumps(busy).encode(), busy), (b"", {"status": "busy"})):
            def connect(conn, left=left):
                conn.sock, peer = socket.socketpair()
                peer.sendall(left)
                peer.close()

            with self.subTest(left=left), patch.object(companion.anas_window_call.UnixHTTP, "connect", connect):
                self.assertEqual(self.service().call("wake").structured_content, said)

    def test_the_model_is_shown_each_tool_with_its_arguments(self):
        self.assertEqual(self.service().tools(), {
            "anim": ("name facing:left|right lock", "name"),
            "broadcast": ("text duration:number anim:boolean lock", "text"),
            "bubble_clear": ("lock", ""),
            "position": ("x:number y:number mode:instant|spring|line duration:number lock", "x y mode"),
            "throw": ("angle:number power:number lock", "angle power"),
            "sleep": ("", ""),
            "wake": ("", ""),
            "lock": ("lockId ttl:number", ""),
            "lock_release": ("lockId", "lockId"),
        })


@needs_sdk
class SdkPathTests(unittest.TestCase):
    """The server under the real SDK, called as Hermes's MCP client calls it."""

    def test_every_call_reaches_the_product_service_as_the_model_wrote_it(self):
        service = under_sdk(self, SOURCE, "COMPANION")
        service.serve(200, {"status": "rejected", "reason": "sleeping"})
        given = [
            # Missing required arguments: no SDK error, which Hermes's circuit breaker counts.
            ("anim", {}), ("position", {"x": 1}),
            # Strings that look like JSON stay strings.
            ("broadcast", {"text": "42"}), ("broadcast", {"text": "[1,2]"}), ("broadcast", {"text": "null"}),
        ]
        names, results = service.client_calls(*given, ("broadcast", {"text": "\ud800"}))
        self.assertEqual(names, set(companion.TOOLS))
        reasons = [result.structured_content["reason"] for result in results]
        self.assertEqual(reasons, ["sleeping"] * len(given) + ["bad-request"])
        self.assertEqual(service.received, [("/call", {"tool": tool, "args": arguments}) for tool, arguments in given])


if __name__ == "__main__":
    unittest.main()
