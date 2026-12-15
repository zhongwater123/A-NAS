"""File-change tool receipts over stdlib HTTP with an in-memory broker substitute."""

import io
import json
import unittest
from unittest.mock import patch

from tests.test_anas_mcp import load

anas = load()

SUMMARY = "创建测试目录"
OPERATIONS = [{"op": "mkdir", "path": "个人空间/测试"}]


class Socket:
    def __init__(self, reply, *, write_failure=False):
        self.reader = io.BytesIO(reply)
        self.sent = bytearray()
        self.closed = False
        self.write_failure = write_failure

    def sendall(self, data):
        self.sent.extend(data)
        if self.write_failure:
            raise BrokenPipeError("response unavailable after sending")

    def makefile(self, mode):
        return self.reader

    def close(self):
        self.closed = True


def reply(body=b"", *, status=200, extra=0):
    return f"HTTP/1.1 {status} Fixture\r\nContent-Length: {len(body) + extra}\r\nConnection: close\r\n\r\n".encode() + body


class ChangeReceiptTests(unittest.TestCase):
    def call(self, wire, *, write_failure=False, connect_failure=False, history=False):
        conn_socket = Socket(wire, write_failure=write_failure)
        connected = []

        def connect(conn):
            connected.append(conn.path)
            conn.sock = conn_socket
            if connect_failure:
                raise ConnectionRefusedError("the broker is not running")

        with patch.object(anas.UnixHTTP, "connect", connect):
            said = anas.recent_changes() if history else anas.submit_changes(SUMMARY, OPERATIONS)
        self.assertEqual(connected, [anas.BROKER])
        self.assertTrue(conn_socket.closed)
        sent = bytes(conn_socket.sent)
        if connect_failure:
            self.assertEqual(sent, b"")
        elif history:
            self.assertTrue(sent.startswith(b"GET /recent HTTP/1.1\r\n"))
        else:
            self.assertTrue(sent.startswith(b"POST /apply HTTP/1.1\r\n"))
            self.assertEqual(sent.count(b"POST /apply HTTP/1.1\r\n"), 1)
            if not write_failure:
                payload = sent.split(b"\r\n\r\n", 1)[1]
                self.assertEqual(json.loads(payload), {"summary": SUMMARY, "operations": OPERATIONS})
        return said

    def test_an_unreachable_broker_never_received_this_submission(self):
        said = self.call(b"", connect_failure=True)
        self.assertIn("这次没有发出", said)
        self.assertNotIn("不能确定", said)

    def test_an_interrupted_receipt_does_not_confirm_execution_or_repeat_the_request(self):
        success_prefix = "用户已确认，1 项更改已执行".encode()
        for wire, write_failure in (
            (b"", False),
            (reply(success_prefix, extra=32), False),
            (b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" + success_prefix, False),
            (reply(status=503), False),
            (b"HTTP/1.1 200 Fixture\r\nTransfer-Encoding: chunked\r\n\r\n20\r\nshort", False),
            (reply(b"\xff"), False),
            (reply(b" \n"), False),
            (b"", True),
        ):
            with self.subTest(wire=wire, write_failure=write_failure):
                said = self.call(wire, write_failure=write_failure)
                self.assertIn("不能确定是否执行", said)
                self.assertIn("recent_changes", said)
                self.assertIn("即使只有一条记录的摘要和时间相符，也不能仅凭它确认是这一批", said)
                self.assertIn("或判断执行了多少", said)
                self.assertIn("没有能确认本批结果的证据时，结果仍未知", said)
                self.assertIn("不要再次提交", said)
                self.assertNotIn("1 项更改已执行", said)

    def test_success_refusals_and_partial_business_failure_are_unchanged(self):
        for status, answer in (
            (200, "用户已确认，1 项更改已执行（编号 A）。"),
            (200, "这批更改没有得到用户本人的确认，什么都没有改变。"),
            (200, "前 1 项已经生效，后面的没有执行。"),
            (400, "请求读取失败\n"),
            (403, "not available\n"),
            (503, "accounts cannot be verified right now\n"),
        ):
            with self.subTest(status=status, answer=answer):
                self.assertEqual(self.call(reply(answer.encode(), status=status)), answer)

    def test_connection_cleanup_does_not_replace_a_complete_receipt(self):
        def fail_close(sock):
            sock.closed = True
            raise OSError("close failed")

        wire = reply(b"accepted").replace(b"Connection: close", b"Connection: keep-alive")
        with patch.object(Socket, "close", fail_close):
            self.assertEqual(self.call(wire), "accepted")

    def test_history_not_available_is_not_an_empty_history(self):
        empty = "最近没有更改。"
        self.assertEqual(self.call(reply(empty.encode()), history=True), empty)
        for wire, connect_failure in ((b"", True), (reply(empty.encode(), extra=7), False), (reply(), False)):
            with self.subTest(wire=wire, connect_failure=connect_failure):
                said = self.call(wire, history=True, connect_failure=connect_failure)
                self.assertIn("暂时无法读取最近更改", said)
                self.assertNotIn(empty, said)
