"""Exercise both deployment probe entrypoints with local HTTP response bytes."""

import contextlib
import http.client
import importlib.util
import io
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("probe", Path(__file__).with_name("verify-container-deployment.py"))
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


def response(body, status="200 OK", headers=()):
    head = "".join(f"{name}: {value}\r\n" for name, value in headers).encode()
    return f"HTTP/1.1 {status}\r\n".encode() + head + b"\r\n" + body


def complete(body, status="200 OK", headers=()):
    return response(body, status, (*headers, ("Content-Length", len(body))))


class ReceiptSocket:
    """Only the connection to the fixture is substituted; HTTP framing is real."""

    def __init__(self, reply):
        self.reply = reply
        self.sent = b""
        self.closed = False

    def makefile(self, mode):
        return io.BytesIO(self.reply)

    def sendall(self, data):
        self.sent += bytes(data)

    def close(self):
        self.closed = True


class ReceiptConnection(http.client.HTTPConnection):
    def __init__(self, reply):
        super().__init__("synthetic")
        self.receipt = ReceiptSocket(reply)

    def connect(self):
        self.sock = self.receipt


class DeploymentProbeTest(unittest.TestCase):
    health = b'{"status":"ok"}'
    snapshot = b'{"engine":{"version":"test","apiVersion":"test"},"containers":[],"images":[]}'
    catalog = b'{"apps":[{}]}'
    media = b"x" * 1024
    range_header = (("Content-Range", "bytes 0-1023/4096"),)

    def run_mode(self, mode, *replies):
        connections = [ReceiptConnection(reply) for reply in replies]
        output, errors = io.StringIO(), io.StringIO()
        with (
            patch.object(probe.sys, "argv", ["verify-container-deployment.py", mode]),
            self.patch_factory(mode, connections),
            contextlib.redirect_stdout(output),
            contextlib.redirect_stderr(errors),
        ):
            result = probe.main()
        for conn in connections:
            if conn.receipt.sent:
                self.assertTrue(conn.receipt.closed)
        return result, output.getvalue(), errors.getvalue(), [conn.receipt.sent for conn in connections]

    @staticmethod
    def patch_factory(mode, connections):
        if mode == "--agent-only":
            return patch.object(probe, "UnixHTTPConnection", side_effect=connections)
        return patch.object(http.client, "HTTPConnection", side_effect=connections)

    def desktop(self, media_reply):
        return self.run_mode(
            "--desktop-only",
            complete(self.health),
            complete(b'<html><script src="/assets/example.js">'),
            complete(b'{"videos":["/fixture.mp4"]}'),
            media_reply,
        )

    def test_agent_does_not_accept_a_truncated_but_parseable_snapshot(self):
        short = response(self.snapshot, headers=(("Content-Length", len(self.snapshot) + 5),))
        result, out, errors, requests = self.run_mode("--agent-only", short, complete(self.catalog))
        self.assertEqual(result, 1)
        self.assertIn("FAIL: /v1/snapshot: HTTP 200: truncated response", errors)
        self.assertNotIn("/v1/snapshot: HTTP 200", out)
        self.assertEqual(requests[1], b"")

    def test_desktop_does_not_accept_a_truncated_range_with_the_expected_prefix(self):
        short = response(
            self.media, "206 Partial Content", (*self.range_header, ("Content-Length", len(self.media) * 2))
        )
        result, out, errors, requests = self.desktop(short)
        self.assertEqual(result, 1)
        self.assertIn("FAIL: /fixture.mp4: HTTP 206: truncated response", errors)
        self.assertNotIn("/fixture.mp4: HTTP 206", out)
        self.assertIn(b"Range: bytes=0-1023\r\n", requests[-1])

    def test_complete_agent_and_desktop_still_pass(self):
        result, out, errors, _ = self.run_mode("--agent-only", complete(self.snapshot), complete(self.catalog))
        self.assertEqual((result, errors), (0, ""))
        self.assertIn("app_catalog=1", out)
        result, out, errors, _ = self.desktop(complete(self.media, "206 Partial Content", self.range_header))
        self.assertEqual((result, errors), (0, ""))
        self.assertIn("/fixture.mp4: HTTP 206, 1024 bytes", out)

    def test_chunked_and_close_delimited_receipts_keep_their_framing(self):
        chunk = f"{len(self.snapshot):x}\r\n".encode() + self.snapshot + b"\r\n0\r\n\r\n"
        chunked = response(chunk, headers=(("Transfer-Encoding", "chunked"), ("Content-Length", 4096)))
        closed = response(self.catalog, headers=(("Connection", "close"),))
        result, _, errors, _ = self.run_mode("--agent-only", chunked, closed)
        self.assertEqual((result, errors), (0, ""))

    def test_incomplete_chunk_never_passes_as_valid_json(self):
        short = response(b"100\r\n" + self.snapshot, headers=(("Transfer-Encoding", "chunked"),))
        result, out, errors, _ = self.run_mode("--agent-only", short)
        self.assertEqual(result, 1)
        self.assertIn("FAIL: /v1/snapshot: HTTP 200:", errors)
        self.assertNotIn("/v1/snapshot: HTTP 200", out)

    def test_wrong_status_and_oversize_remain_distinct(self):
        result, _, errors, _ = self.desktop(complete(b"", "404 Not Found"))
        self.assertEqual(result, 1)
        self.assertIn("HTTP 404, expected 206", errors)
        result, _, errors, _ = self.desktop(complete(self.media + b"x", "206 Partial Content", self.range_header))
        self.assertEqual(result, 1)
        self.assertIn("response exceeds probe size limit", errors)
