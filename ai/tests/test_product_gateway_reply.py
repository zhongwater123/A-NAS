"""Exercise the product model gateway with anonymous sockets and synthetic replies."""

import grp
import http.client
import json
import logging
import os
import runpy
import socket
import socketserver
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "gateway.py"
EVENT = b'data: {"choices":[],"usage":{"total_tokens":7}}\n\n'
DONE = b"data: [DONE]\n\n"


def response(media_type, body, *, length=None, chunked=False, status=b"200 OK", keep_alive=False):
    connection = b"Connection: keep-alive" if keep_alive else b"Connection: close"
    headers = [b"HTTP/1.1 " + status, b"Content-Type: " + media_type, connection]
    if length is not None:
        headers.append(b"Content-Length: " + str(length).encode())
    if chunked:
        headers.append(b"Transfer-Encoding: chunked")
    return b"\r\n".join(headers) + b"\r\n\r\n" + body


class StandInListener:
    """Load the gateway without opening or binding any listener socket."""

    def __init__(self, *_args):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def serve_forever(self):
        pass


class GatewayReplyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        key = fixture / "only-synthetic-key"
        key.write_text("stand-in", encoding="utf-8")
        logger = logging.Logger("synthetic.gateway")
        with (patch.object(logging, "getLogger", return_value=logger),
              patch.object(socketserver, "UnixStreamServer", StandInListener),
              patch.object(grp, "getgrnam", return_value=SimpleNamespace(gr_gid=1)),
              patch.object(os, "chown"), patch.object(os, "chmod"),
              patch.object(sys, "argv", [str(SOURCE), str(fixture / "unused"), str(fixture / "unused.log")]),
              patch.dict(os.environ, {"ANAS_ASSISTANT_KEY_FILE": str(key), "GATEWAY_LOG_MESSAGES": "0",
                                      "GATEWAY_NO_CACHE": "0", "ANAS_ASSISTANT_UPSTREAM": "http://fixture.invalid"})):
            cls.handler = runpy.run_path(str(SOURCE))["Handler"]
        for handler in logger.handlers:
            cls.addClassCleanup(handler.close)

    def simulate(self, raw, *, end=True, method="POST"):
        model, upstream = socket.socketpair()
        client, gateway = socket.socketpair()
        with model, upstream, client, gateway:
            upstream.settimeout(0.5 if end else 0.025)
            client.settimeout(1)
            model.settimeout(1)
            model.sendall(raw)
            if end:
                model.shutdown(socket.SHUT_WR)
            path = "/v1/models" if method == "GET" else "/v1/chat/completions"
            req = {"model": "synthetic", "stream": True} if method == "POST" else {}
            body = json.dumps(req).encode() if req else b""
            client.sendall(f"{method} {path} HTTP/1.1\r\nHost: local\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body)
            client.shutdown(socket.SHUT_WR)
            source = http.client.HTTPConnection("fixture.invalid")
            source.sock = upstream
            records = []
            ns = self.handler.forward.__globals__
            with patch.dict(ns, {"upstream_connection": lambda: source, "log": records.append,
                                 "peer_account": lambda _sock: "synthetic"}):
                self.handler(gateway, None, None)
            request_line = f"{method} {path} ".encode()
            self.assertEqual(model.recv(len(request_line), socket.MSG_WAITALL), request_line)
            with client.makefile("rb") as output:
                # The stand-in handler does not own the socket's outer lifetime.
                gateway.shutdown(socket.SHUT_WR)
                answer = output.read()
            self.assertIsNone(source.sock)
            self.assertEqual(len(records), 1)
            return answer, records[0]

    def test_only_the_media_type_identifies_streams_regardless_of_case(self):
        answer, record = self.simulate(response(b"Text/Event-Stream; charset=utf-8", EVENT), end=False)
        self.assertEqual(answer.split(b"\r\n\r\n", 1)[1], EVENT)
        self.assertEqual(record["error"], "TimeoutError")
        answer, _ = self.simulate(response(b'application/json; note="text/event-stream"', b"{", length=10))
        self.assertTrue(answer.startswith(b"HTTP/1.1 502 "))

    def test_stream_timeout_does_not_insert_an_http_status_into_sse(self):
        answer, record = self.simulate(response(b"text/event-stream", EVENT), end=False)
        header, body = answer.split(b"\r\n\r\n", 1)
        self.assertTrue(header.startswith(b"HTTP/1.1 200 OK\r\n"), answer)
        self.assertEqual(body, EVENT)
        self.assertEqual(record["status"], "unreachable")
        self.assertEqual(record["error"], "TimeoutError")
        self.assertNotIn("usage", record)

    def test_known_incomplete_or_chunked_eof_is_not_logged_as_a_successful_stream(self):
        for raw in (response(b"text/event-stream", EVENT, length=len(EVENT) + 4),
                    response(b"text/event-stream", b"%x\r\n" % len(EVENT) + EVENT + b"\r\n", chunked=True)):
            with self.subTest(raw=raw):
                answer, record = self.simulate(raw)
                self.assertTrue(answer.startswith(b"HTTP/1.1 200 OK\r\n"))
                self.assertEqual(answer.split(b"\r\n\r\n", 1)[1], EVENT)
                self.assertEqual(record["status"], "unreachable")
                self.assertEqual(record["error"], "IncompleteRead")

    def test_a_provider_disconnect_before_headers_still_gets_one_502(self):
        answer, record = self.simulate(b"")
        self.assertTrue(answer.startswith(b"HTTP/1.1 502 Bad Gateway\r\n"), answer)
        self.assertEqual(answer.count(b"HTTP/1.1 "), 1)
        self.assertEqual(record["status"], "unreachable")
        self.assertEqual(record["error"], "RemoteDisconnected")

    def test_no_nonstream_response_is_committed_for_an_incomplete_body(self):
        answer, record = self.simulate(response(b"application/json", b'{"models":[', length=40), method="GET")
        self.assertTrue(answer.startswith(b"HTTP/1.1 502 Bad Gateway\r\n"), answer)
        self.assertEqual(answer.count(b"HTTP/1.1 "), 1)
        self.assertTrue(answer.endswith(b"\r\n\r\n"), answer)
        self.assertEqual(record["status"], "unreachable")
        self.assertEqual(record["error"], "IncompleteRead")

    def test_complete_keep_alive_upstream_is_released(self):
        body = b'{"data":[]}'
        answer, record = self.simulate(response(b"application/json", body, length=len(body), keep_alive=True),
                                       method="GET")
        self.assertTrue(answer.startswith(b"HTTP/1.1 200 OK\r\n"))
        self.assertEqual(answer.split(b"\r\n\r\n", 1)[1], body)
        self.assertEqual((record["status"], record["usage"]), (200, None))

    def test_complete_responses_and_a_later_request_preserve_bytes_and_usage(self):
        interruption = response(b"text/event-stream", EVENT)
        self.simulate(interruption, end=False)
        for raw in (response(b"text/event-stream", EVENT + DONE, length=len(EVENT + DONE)),
                    response(b"text/event-stream", b"%x\r\n" % len(EVENT + DONE) + EVENT + DONE + b"\r\n0\r\n\r\n",
                             chunked=True)):
            answer, record = self.simulate(raw)
            self.assertEqual(answer.split(b"\r\n\r\n", 1)[1], EVENT + DONE)
            self.assertEqual((record["status"], record["usage"]), (200, {"total_tokens": 7}))
        body = b'{"error":"stand-in limit"}'
        answer, record = self.simulate(response(b"application/json", body, length=len(body), status=b"429 Too Many Requests"))
        self.assertTrue(answer.startswith(b"HTTP/1.1 429 Too Many Requests\r\n"))
        self.assertEqual(answer.split(b"\r\n\r\n", 1)[1], body)
        self.assertEqual((record["status"], record["usage"]), (429, None))


if __name__ == "__main__":
    unittest.main()
