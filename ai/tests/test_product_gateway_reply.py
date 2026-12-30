"""Exercise the product model gateway with anonymous sockets and synthetic replies."""

import grp
import http.client
import json
import logging
import os
import pwd
import runpy
import socket
import socketserver
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "gateway.py"
CHAT, MODELS = "/v1/chat/completions", "/v1/models"
EVENT = b'data: {"choices":[],"usage":{"total_tokens":7}}\n\n'
DONE = b"data: [DONE]\n\n"
USAGE = {"total_tokens": 7}
REQUEST = {"model": "synthetic", "stream": True, "messages": [{"role": "user", "content": "private words"}],
           "tools": [{"type": "function", "function": {"name": "read_file"}}]}


def reply(media_type, body, framing=None, status="200 OK"):
    framing = framing or f"Content-Length: {len(body)}"
    return f"HTTP/1.1 {status}\r\nContent-Type: {media_type}\r\n{framing}\r\n\r\n".encode() + body


def chunk(body):
    return b"%x\r\n%b\r\n" % (len(body), body)


class GatewayReplyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """Loads the gateway as its unit starts it; its socket is made, but nobody accepts on it."""
        fixture = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        (fixture / "a-nas-assistant-deepseek").write_text("synthetic-key\n", encoding="utf-8")
        cls.socket, cls.log = fixture / "model.sock", fixture / "requests.log"
        cls.socket.touch()  # As a gateway that was killed leaves it.
        groups = {"a-nas-users": SimpleNamespace(gr_gid=os.getgid())}
        with (patch.object(socketserver.BaseServer, "serve_forever"), patch.object(grp, "getgrnam", groups.get),
              patch.object(sys, "argv", [str(SOURCE), str(cls.socket), str(cls.log)]),
              patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(fixture)}, clear=True)):
            cls.gateway = runpy.run_path(str(SOURCE))["Handler"].handle_request.__globals__
        requests = logging.getLogger("anas.gateway.requests")
        for handler in requests.handlers:
            cls.addClassCleanup(handler.close)
            cls.addClassCleanup(requests.removeHandler, handler)

    def exchange(self, method, path, body=b"", length=None, answer=None, ends=True):
        """What the upstream and the caller got, and the one line logged. Without an answer nothing may go upstream."""
        model, upstream = socket.socketpair()
        client, gateway = socket.socketpair()
        self.log.write_bytes(b"")
        with model, upstream, client, gateway:
            model.settimeout(1)
            upstream.settimeout(1 if ends else 0.025)
            if answer is not None:
                model.sendall(answer)
            if ends:
                model.shutdown(socket.SHUT_WR)
            head = f"{method} {path} HTTP/1.1\r\nHost: local\r\nContent-Length: {length or len(body)}\r\n\r\n"
            client.sendall(head.encode() + body)
            source = http.client.HTTPConnection("fixture.invalid")
            source.sock = upstream
            connect = MagicMock(return_value=source)
            with patch.dict(self.gateway, {"upstream_connection": connect}):
                self.gateway["Handler"](gateway, None, None)
            self.assertEqual(connect.call_count, 0 if answer is None else 1)
            gateway.shutdown(socket.SHUT_WR)
            with client.makefile("rb") as got, model.makefile("rb") as sent:
                (line,) = self.log.read_text(encoding="utf-8").splitlines()
                # Read to its end: the gateway let go of the upstream, though that would have kept the connection.
                return sent.read() if connect.called else b"", got.read(), json.loads(line)

    def test_a_request_goes_upstream_with_the_key_and_is_logged_without_its_messages(self):
        body = json.dumps(REQUEST).encode()
        sent, got, record = self.exchange("POST", CHAT, body, answer=reply("text/event-stream", EVENT + DONE))
        head, _, forwarded = sent.partition(b"\r\n\r\n")
        self.assertTrue(head.startswith(f"POST {CHAT} HTTP/1.1\r\n".encode()))
        self.assertIn(b"\r\nAuthorization: Bearer synthetic-key\r\n", head)
        self.assertEqual(forwarded, body)
        head, _, passed_on = got.partition(b"\r\n\r\n")
        self.assertIn(b"\r\nContent-Type: text/event-stream\r\n", head)
        self.assertEqual(passed_on, EVENT + DONE)
        del record["t"], record["seconds"]
        self.assertEqual(record, {
            "account": pwd.getpwuid(os.getuid()).pw_name, "method": "POST", "path": CHAT, "status": 200,
            "bytes": len(body), "model": "synthetic", "stream": True, "tools": ["read_file"], "messages": 1,
            "usage": USAGE,
        })
        upstream = self.gateway["upstream_connection"]()
        self.assertIsInstance(upstream, http.client.HTTPSConnection)
        self.assertEqual((upstream.host, upstream.port), ("api.deepseek.com", 443))

    def test_only_members_may_connect(self):
        self.assertEqual(oct(self.socket.stat().st_mode), oct(stat.S_IFSOCK | 0o660))

    def test_nothing_but_what_hermes_asks_of_the_model_goes_upstream(self):
        for method, path, length, status in (("POST", "/v1/files", None, 404), ("GET", CHAT, None, 404),
                                             ("DELETE", MODELS, None, 404), ("POST", CHAT, (64 << 20) + 1, 413)):
            with self.subTest(method=method, path=path):
                _, got, record = self.exchange(method, path, length=length)
                self.assertTrue(got.startswith(f"HTTP/1.1 {status} ".encode()), got)
                self.assertEqual((record["path"], record["status"]), (path, "refused"))

    def test_an_answer_is_passed_on_and_an_interrupted_one_is_not_taken_for_complete(self):
        events, models, refusal = EVENT + DONE, b'{"data":[]}', b'{"error":"limit"}'
        chunked = "Transfer-Encoding: chunked"
        for name, answer, ends, status, body, record in (
            ("a chunked stream", reply("text/event-stream", chunk(events) + b"0\r\n\r\n", chunked), True,
             200, events, (200, None, USAGE)),
            ("a document", reply("application/json", models), False, 200, models, (200, None, None)),
            ("a refusal of the model's", reply("application/json", refusal, status="429 Too Many Requests"), True,
             429, refusal, (429, None, None)),
            # A stream that began ends at its last bytes: no second status line inside it, no usage, no made-up end.
            ("a stream that stalls", reply("Text/Event-Stream; charset=utf-8", EVENT, "X: y"), False,
             200, EVENT, ("unreachable", "TimeoutError", None)),
            ("a stream cut short", reply("text/event-stream", EVENT, f"Content-Length: {len(events)}"), True,
             200, EVENT, ("unreachable", "IncompleteRead", None)),
            ("a chunked stream cut short", reply("text/event-stream", chunk(EVENT), chunked), True,
             200, EVENT, ("unreachable", "IncompleteRead", None)),
            # Before anything was passed on the caller still gets one 502.
            ("no answer", b"", True, 502, b"", ("unreachable", "RemoteDisconnected", None)),
            ("a document cut short",
             reply('application/json; note="text/event-stream"', b'{"data":[', "Content-Length: 40"), True,
             502, b"", ("unreachable", "IncompleteRead", None)),
        ):
            with self.subTest(name):
                _, got, logged = self.exchange("GET", MODELS, answer=answer, ends=ends)
                head, _, passed_on = got.partition(b"\r\n\r\n")
                self.assertTrue(head.startswith(f"HTTP/1.1 {status} ".encode()), got)
                self.assertEqual(passed_on, body)
                self.assertEqual((logged["status"], logged.get("error"), logged.get("usage")), record)


if __name__ == "__main__":
    unittest.main()
