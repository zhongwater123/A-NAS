"""Replay the installed readiness probe without a real HTTP service or clock."""

import contextlib
import http.client
import socket
import time
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "deploy/site/a-nas-check.sh"


def response(body, *, status=200, length=None):
    expected = len(body) if length is None else length
    return (
        f"HTTP/1.1 {status} fixture\r\nContent-Type: application/json\r\n"
        f"Content-Length: {expected}\r\nConnection: close\r\n\r\n".encode()
        + body
    )


@contextlib.contextmanager
def open_response(wire):
    # The actual stdlib parser sees normal and incomplete bodies. There is no
    # listener, real machine name, or port.
    upstream, client = socket.socketpair()
    with upstream, client:
        upstream.sendall(wire)
        upstream.shutdown(socket.SHUT_WR)
        with http.client.HTTPResponse(client) as reply:
            reply.begin()
            yield reply


class ProductReadinessTest(unittest.TestCase):
    def probe(self, replies):
        source = SCRIPT.read_text(encoding="utf-8")
        begin = "if python3 -I - <<'PY'; then\n"
        read = source.split(begin, 1)[1].split("\nPY\n", 1)[0]
        attempts = iter(replies)

        def next_reply(url, timeout):
            self.assertEqual((url, timeout), ("http://127.0.0.1:8080/healthz", 3))
            reply = next(attempts)
            if isinstance(reply, Exception):
                raise reply
            return open_response(reply)

        fetch = Mock(side_effect=next_reply)
        with (patch.object(urllib.request, "urlopen", fetch),
              patch.object(time, "sleep") as wait, self.assertRaises(SystemExit) as result):
            exec(compile(read, str(SCRIPT), "exec"), {})
        self.assertTrue(all(call.args == (1,) for call in wait.call_args_list))
        return result.exception.code, fetch.call_count, wait.call_count

    def test_only_an_http_200_with_the_current_reply_ok_is_ready(self):
        ready = response(b'{"status":"ok"}')
        self.assertEqual(self.probe([ready]), (0, 1, 0))
        self.assertEqual(self.probe([
            response(b'{"status":"ok"}', status=202),
            response(b'{"status":"starting"}'),
            response(b'{"status":"OK"}'),
            response(b'{}'),
            ready,
        ]), (0, 5, 4))

    def test_complete_wrong_json_shapes_are_transient_not_process_errors(self):
        for body in (b'null', b'[]', b'"ok"', b'false', b'3'):
            with self.subTest(body=body):
                self.assertEqual(self.probe([
                    response(body), response(b'{"status":"ok"}'),
                ]), (0, 2, 1))

    def test_an_incomplete_body_can_never_certify_readiness(self):
        body = b'{"status":"ok"}'
        # It already looks like valid JSON: only the HTTP receipt says that
        # the whole reply was not delivered.
        incomplete = response(body, length=len(body) + 6)
        self.assertEqual(self.probe([
            incomplete, response(b'{"status":"ok"}'),
        ]), (0, 2, 1))
        self.assertEqual(self.probe([incomplete] * 30), (1, 30, 30))
        unended_chunks = (
            b"HTTP/1.1 200 fixture\r\nTransfer-Encoding: chunked\r\n\r\n"
            + b"%x\r\n" % len(body) + body + b"\r\n"
        )
        self.assertEqual(self.probe([
            unended_chunks, response(body),
        ]), (0, 2, 1))

    def test_a_response_cut_short_before_its_body_is_retried(self):
        ready = response(b'{"status":"ok"}')
        for cut in (b"HTT", b"HTTP/1.1 2"):
            with self.subTest(cut=cut):
                self.assertEqual(self.probe([cut, ready]), (0, 2, 1))
                self.assertEqual(self.probe([cut] * 30), (1, 30, 30))

    def test_invalid_or_unavailable_still_use_the_existing_attempt_budget(self):
        self.assertEqual(self.probe(
            [OSError("fixture offline"), response(b'{')] * 15,
        ), (1, 30, 30))


if __name__ == "__main__":
    unittest.main()
