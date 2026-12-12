"""One model request has one response and one log entry, even on a broken stream."""

import http.client
import importlib.util
import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "gateway.py"
OK = b"HTTP/1.1 200 OK\r\n"
SSE = OK + b"Content-Type: text/event-stream\r\n"
EVENT = b'data: {"content":"answer-marker"}\n\n'


class ModelGatewayTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        placeholder = Path(directory, "placeholder")
        placeholder.write_text("unused-placeholder", encoding="utf-8")
        self.log = Path(directory, "requests.jsonl")
        args = [str(SOURCE), str(Path(directory, "unused")), str(self.log)]
        spec = importlib.util.spec_from_file_location("model_gateway", SOURCE)
        self.gateway = importlib.util.module_from_spec(spec)
        with (patch.object(sys, "argv", args),
              patch.dict(os.environ, {"ANAS_ASSISTANT_KEY_FILE": str(placeholder)}, clear=True)):
            spec.loader.exec_module(self.gateway)
        self.addCleanup(self.gateway._handler.close)
        self.addCleanup(self.gateway.REQUESTS.removeHandler, self.gateway._handler)

    def exchange(self, reply, *, wait=False, disconnect=False):
        # The real handler between two socket pairs. The upstream either closes
        # its response here or stalls after the bytes already queued.
        client, incoming = socket.socketpair()
        outgoing, model = socket.socketpair()
        upstream = http.client.HTTPConnection("unused.invalid")
        statuses = []

        class Handler(self.gateway.Handler):
            def send_response(self, code, message=None):
                statuses.append(code)
                super().send_response(code, message)

        with client, incoming, outgoing, model:
            client.settimeout(2)
            incoming.settimeout(2)
            outgoing.settimeout(0.05 if wait else 2)
            upstream.sock = outgoing
            body = json.dumps({"model": "fixture", "stream": reply.startswith(SSE),
                               "messages": [{"role": "user", "content": "prompt-marker"}]}).encode()
            client.sendall(b"POST /v1/chat/completions HTTP/1.1\r\nHost: fixture\r\nContent-Length: "
                           + str(len(body)).encode() + b"\r\n\r\n" + body)
            if disconnect:
                client.shutdown(socket.SHUT_RD)
            model.sendall(reply)
            if not wait:
                model.shutdown(socket.SHUT_WR)
            with (patch.object(self.gateway, "peer_account", return_value="fixture"),
                  patch.object(self.gateway, "upstream_connection", side_effect=[upstream]) as connect):
                Handler(incoming, "fixture", None)
                connect.assert_called_once_with()
            incoming.shutdown(socket.SHUT_WR)
            with client.makefile("rb") as stream:
                raw = stream.read()
        self.assertEqual(len(statuses), 1, statuses)
        if not disconnect:
            self.assertEqual(raw.count(b"HTTP/1.1 "), 1, raw)
            self.assertTrue(raw.startswith(f"HTTP/1.1 {statuses[0]} ".encode()), raw)
        entries = self.log.read_text(encoding="utf-8")
        for marker in ("prompt-marker", "answer-marker", "unused-placeholder"):
            self.assertNotIn(marker, entries)
        record = json.loads(entries)
        self.assertEqual(record["account"], "fixture")
        return raw.partition(b"\r\n\r\n")[2], statuses[0], record

    def test_complete_json_and_usage_are_passed_through(self):
        body = b'{"content":"answer-marker","usage":{"total_tokens":7}}'
        data, status, record = self.exchange(OK + b"Content-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
        self.assertEqual((data, status, record["status"], record["usage"]), (body, 200, 200, {"total_tokens": 7}))

    def test_complete_model_error_keeps_its_status(self):
        body = b'{"error":"answer-marker"}'
        data, status, record = self.exchange(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: "
                                             + str(len(body)).encode() + b"\r\n\r\n" + body)
        self.assertEqual((data, status, record["status"]), (body, 429, 429))

    def test_whole_stream_and_usage_are_passed_through(self):
        body = EVENT + b'data: {"usage":{"total_tokens":4}}\n\ndata: [DONE]\n\n'
        data, status, record = self.exchange(SSE + b"\r\n" + body)
        self.assertEqual((data, status, record["status"], record["usage"]), (body, 200, 200, {"total_tokens": 4}))

    def test_json_timeout_does_not_send_an_early_200(self):
        data, status, record = self.exchange(OK + b'Content-Length: 80\r\n\r\n{"answer-marker":', wait=True)
        self.assertEqual((data, status, record["status"]), (b"", 502, "unreachable"))

    def test_truncated_json_is_a_single_bad_gateway(self):
        data, status, record = self.exchange(OK + b"Content-Length: 80\r\n\r\n{}")
        self.assertEqual((data, status, record["error"]), (b"", 502, "IncompleteRead"))

    def test_stream_timeout_never_appends_an_http_error(self):
        data, status, record = self.exchange(SSE + b"\r\n" + EVENT, wait=True)
        self.assertEqual((data, status, record["status"]), (EVENT, 200, "unreachable"))

    def test_stream_shorter_than_declared_is_not_logged_as_success(self):
        data, status, record = self.exchange(SSE + b"Content-Length: 200\r\n\r\n" + EVENT)
        self.assertEqual((data, status, record["status"]), (EVENT, 200, "unreachable"))

    def test_missing_final_chunk_is_not_logged_as_success(self):
        data, status, record = self.exchange(SSE + b"Transfer-Encoding: chunked\r\n\r\n"
                                              + f"{len(EVENT):x}\r\n".encode() + EVENT + b"\r\n")
        self.assertEqual((data, status, record["status"]), (EVENT, 200, "unreachable"))

    def test_failed_write_of_headers_does_not_try_another_status(self):
        _, status, record = self.exchange(OK + b"Content-Length: 2\r\n\r\n{}", disconnect=True)
        self.assertEqual((status, record["status"]), (200, "unreachable"))
