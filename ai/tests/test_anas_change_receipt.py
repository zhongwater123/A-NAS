"""File-change tool receipts over stdlib HTTP with an in-memory broker substitute."""

import io
import json
import unittest
from unittest.mock import patch

from tests.test_anas_mcp import load

anas = load()

SUBMISSION = {"summary": "创建测试目录", "operations": [{"op": "mkdir", "path": "个人空间/测试"}]}


class Broker:
    """The broker's end of a connection: answers with these bytes, whatever it is sent. None: it is not there."""

    def __init__(self, answer, breaks=False):
        self.answer, self.breaks, self.sent, self.closed = answer, breaks, b"", False

    def connect(self, conn):
        if conn.path != anas.BROKER or self.answer is None:
            raise ConnectionRefusedError("the broker is not running")
        conn.sock = self

    def sendall(self, data):
        self.sent += data
        if self.breaks:
            raise BrokenPipeError("response unavailable after sending")

    def makefile(self, _mode):
        return io.BytesIO(self.answer)

    def close(self):
        self.closed = True


def reply(body, status=200, extra=0):
    return f"HTTP/1.1 {status} Fixture\r\nContent-Length: {len(body.encode()) + extra}\r\n\r\n{body}".encode()


class ChangeReceiptTests(unittest.TestCase):
    def said(self, broker, tool=lambda: anas.submit_changes(**SUBMISSION)):
        with patch.object(anas.UnixHTTP, "connect", lambda conn: broker.connect(conn)):
            said = tool()
        self.assertEqual(broker.closed, broker.answer is not None)
        return said

    def test_a_submission_is_sent_once_and_its_receipt_or_refusal_passed_on_as_it_is(self):
        for status, receipt in (
            (200, "用户已确认，1 项更改已执行（编号 A）。"),
            (400, "请求读取失败\n"), (403, "not available\n"), (503, "accounts cannot be verified right now\n"),
        ):
            broker = Broker(reply(receipt, status))
            self.assertEqual(self.said(broker), receipt)
            head, _, body = broker.sent.partition(b"\r\n\r\n")
            self.assertTrue(head.startswith(b"POST /apply HTTP/1.1\r\n"))
            self.assertEqual(json.loads(body), SUBMISSION)

    def test_an_unreachable_broker_never_received_this_submission(self):
        said = self.said(Broker(None))
        self.assertIn("这次没有发出", said)
        self.assertNotIn("不能确定", said)

    def test_an_interrupted_receipt_does_not_confirm_execution_or_invite_a_second_submission(self):
        success = "用户已确认，1 项更改已执行"
        for name, broker in (
            ("nothing", Broker(b"")),
            ("cut short", Broker(reply(success, extra=32))),
            ("no length to tell a whole receipt by", Broker(b"HTTP/1.1 200 OK\r\n\r\n" + success.encode())),
            ("chunk cut short", Broker(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n20\r\nshort")),
            ("not text", Broker(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n\xff")),
            ("blank", Broker(reply(" \n", 503))),
            ("gone after the request was written", Broker(b"", breaks=True)),
        ):
            with self.subTest(name):
                said = self.said(broker)
                for words in ("不能确定是否执行", "recent_changes 只能提供只读线索", "也不能仅凭它确认是这一批",
                              "或判断执行了多少", "结果仍未知", "不要再次提交"):
                    self.assertIn(words, said)
                self.assertNotIn(success, said)
                self.assertEqual(broker.sent.count(b"POST /apply"), 1)

    def test_history_not_available_is_not_an_empty_history(self):
        empty = "最近没有更改。"
        broker = Broker(reply(empty))
        self.assertEqual(self.said(broker, anas.recent_changes), empty)
        self.assertTrue(broker.sent.startswith(b"GET /recent HTTP/1.1\r\n"))
        for answer in (None, reply(empty, extra=7), reply(""), b"HTTP/1.1 200 OK\r\n\r\n" + empty.encode()):
            with self.subTest(answer=answer):
                self.assertEqual(self.said(Broker(answer), anas.recent_changes), "暂时无法读取最近更改，不代表没有更改记录。")


if __name__ == "__main__":
    unittest.main()
