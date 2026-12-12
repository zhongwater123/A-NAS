"""The OCR worker can finish after the server marks the answer complete."""

import contextlib
import json
import os
import socket
import struct
import tempfile
import unittest
from unittest.mock import Mock, patch

from anas_ai import protocol, providers, worker


HEADER = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
DONE = b"data: [DONE]\n\n"
ROLE = {"choices": [{"delta": {"role": "assistant"}}]}
CONTENT = {"choices": [{"delta": {"content": "桌上放着一本书"},
                        "logprobs": {"content": [{"token": "桌", "logprob": -0.12512}]}}]}
STOP = {"choices": [{"finish_reason": "stop"}]}
USAGE = {"choices": [], "usage": {"prompt_tokens": 6510}}
READ = {"op": "read_text", "kind": "text"}
DESCRIBE = {"op": "describe_frames", "offsets": [0, 1, 2], "groups": [1, 2, 3], "duration": 3}


def wire(events, *, marker=DONE, close=False):
    body = b"".join(b"data: " + json.dumps(event).encode() + b"\n\n" for event in events) + marker
    return HEADER + (b"%x\r\n" % len(body)) + body + b"\r\n" + (b"0\r\n\r\n" if close else b"")


class CompletedAnswerTest(unittest.TestCase):
    def setUp(self):
        self.process = Mock()
        self.process.poll.return_value = None
        self.reader = providers.LlamaReader.__new__(providers.LlamaReader)
        self.reader.model = "synthetic"
        self.reader._process = self.process
        self.reader._directory = None
        self.reader._log = None
        self.start = self.enterContext(patch.object(self.reader, "_start", return_value="not used"))

    def call(self, raw, request=READ, *, caller_hung_up=False):
        upstream, server = socket.socketpair()
        caller, conn = socket.socketpair()
        with upstream, server, caller, conn, contextlib.ExitStack() as inputs:
            # A test timeout, not a timing assertion. The open server socket
            # never sends the HTTP zero chunk unless the test says so.
            upstream.settimeout(0.30 if caller_hung_up else 0.08)
            caller.settimeout(1)
            server.sendall(raw)
            header = json.dumps(request).encode()
            fds = []
            for _ in range(3 if request == DESCRIBE else 1):
                f = inputs.enter_context(tempfile.TemporaryFile())
                f.write(b"synthetic opaque input")
                f.seek(0)
                fds.append(f.fileno())
            socket.send_fds(caller, [struct.pack(">I", len(header)) + header], fds)
            if caller_hung_up:
                caller.shutdown(socket.SHUT_RDWR)

            def connect(connection):
                connection.sock = upstream

            with patch.object(providers.UnixHTTPConnection, "connect", connect):
                worker.handle(conn, providers.FakeProvider(), None, worker.Detector(),
                              reader=worker.Detector(self.reader))
            if caller_hung_up:
                return None
            length, = struct.unpack(">I", caller.recv(4, socket.MSG_WAITALL))
            return json.loads(caller.recv(length, socket.MSG_WAITALL))

    def test_completed_photo_is_returned_without_waiting_for_http_end(self):
        expected = {"text": "桌上放着一本书", "logprobs": [["桌", -0.1251]], "finish": "stop"}
        for marker in (DONE, b"data: [DONE]\r\n\r\n"):
            with self.subTest(marker=marker):
                result = self.call(wire([ROLE, CONTENT, STOP, USAGE], marker=marker))
                self.assertTrue(result["ok"], result)
                self.assertEqual(result["reading"], expected)
                self.assertIs(self.reader._process, self.process)
        self.assertEqual(self.start.call_count, 2)
        self.process.terminate.assert_not_called()

    def test_terminal_marker_is_not_a_finish_reason(self):
        for close, error in ((True, "Failed"), (False, "TimeoutError")):
            with self.subTest(close=close):
                self.process.reset_mock()
                self.reader._process = self.process
                result = self.call(wire([ROLE], close=close))
                self.assertEqual(result["error"], {"code": protocol.CODE_INTERNAL, "message": error})
                self.process.terminate.assert_called_once_with()
        self.assertEqual(self.start.call_count, 2)

    def test_role_only_empty_read_waits_for_existing_http_end(self):
        result = self.call(wire([ROLE, STOP], close=True))
        self.assertEqual(result["reading"], {"text": "", "logprobs": [], "finish": "stop"})
        self.process.terminate.assert_not_called()
        result = self.call(wire([ROLE, STOP]))
        self.assertEqual(result["error"]["code"], protocol.CODE_INTERNAL)
        self.process.terminate.assert_called_once_with()

    def test_legacy_clean_http_end_without_marker(self):
        result = self.call(wire([CONTENT, STOP], marker=b"", close=True))
        self.assertEqual(result["reading"]["text"], "桌上放着一本书")
        self.process.terminate.assert_not_called()

    def test_unterminated_marker_does_not_hide_transport_error(self):
        for marker in (b"data: [DONE]", b"data: [DONE]\n"):
            with self.subTest(marker=marker):
                self.process.reset_mock()
                self.reader._process = self.process
                result = self.call(wire([CONTENT, STOP], marker=marker))
                self.assertEqual(result["error"], {"code": protocol.CODE_INTERNAL, "message": "TimeoutError"})
                self.process.terminate.assert_called_once_with()
        self.assertEqual(self.start.call_count, 2)

    def test_marker_must_be_the_only_data_line_of_an_event(self):
        raw = wire([CONTENT, STOP, USAGE]).replace(b"\n\ndata: [DONE]", b" \ndata: [DONE]")
        result = self.call(raw)
        self.assertEqual(result["error"], {"code": protocol.CODE_INTERNAL, "message": "TimeoutError"})
        self.process.terminate.assert_called_once_with()

    def test_cancelled_caller_still_kills_stalled_read_before_first_token(self):
        self.assertIsNone(self.call(b"", caller_hung_up=True))
        self.process.kill.assert_called_once_with()
        self.process.terminate.assert_not_called()
        self.assertEqual(self.start.call_count, 1)

    def test_explicit_provider_failure_before_terminal_still_wins(self):
        result = self.call(wire([CONTENT, STOP, {"error": {"message": "synthetic provider failure"}}]))
        self.assertEqual(result["error"]["code"], protocol.CODE_INTERNAL)
        self.process.terminate.assert_called_once_with()

    def test_completed_card_keeps_timeline_metadata_without_waiting_for_http_end(self):
        contents = {"camera": "室内", "beats": [{"shot_size": "近景", "what": "一本书"}] * 3,
                    "process": ["看书"], "summary": "在客厅看书", "scene": "客厅"}
        card = {"choices": [{"delta": {"content": json.dumps(contents)}}]}
        result = self.call(wire([card, STOP, USAGE]), DESCRIBE)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["template"], "montage-card/v1")
        self.assertEqual(result["description"]["summary"], "在客厅看书")
        self.assertEqual([beat["frames"] for beat in result["description"]["beats"]], [[1, 1], [2, 2], [3, 3]])
        self.process.terminate.assert_not_called()
        self.assertEqual(self.start.call_count, 1)

    def test_card_keeps_usage_before_marker_for_its_size_decision(self):
        length = {"choices": [{"finish_reason": "length"}]}
        result = self.call(wire([CONTENT, length, USAGE]), DESCRIBE)
        self.assertEqual(result["error"]["code"], protocol.CODE_INVALID_INPUT)
        self.assertIn("6510 prompt tokens", result["error"]["message"])
        self.assertEqual(self.start.call_count, 1)
        self.process.terminate.assert_not_called()
