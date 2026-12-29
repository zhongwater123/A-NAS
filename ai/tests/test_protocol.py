"""Framing and descriptor ownership over real Unix stream sockets (#427)."""

import array
import contextlib
import errno
import json
import os
import socket
import struct
import tempfile
import threading
import unittest

from anas_ai import protocol


def framed(payload):
    return struct.pack(">I", len(payload)) + payload


class ShortReads:
    """A connection that gives at most limit bytes a read, and notes the descriptors it was sent."""

    def __init__(self, conn, limit):
        self.conn, self.limit, self.fds = conn, limit, []

    def recvmsg(self, size, ancsize):
        result = self.conn.recvmsg(min(size, self.limit), ancsize)
        for _, _, data in result[1]:
            self.fds.extend(array.array("i", data))
        return result

    def recv(self, size):
        return self.conn.recv(min(size, self.limit))


class ProtocolTest(unittest.TestCase):
    def connection(self, frame, *, limit=1 << 21, files=0):
        """A connection on which frame arrives, the first byte with files descriptors, and then ends."""
        sender, receiver = socket.socketpair()
        for conn in (sender, receiver):
            self.enterContext(conn)
            conn.settimeout(30)
        conn = ShortReads(receiver, limit)
        self.addCleanup(self.close_received, conn)
        image = self.enterContext(tempfile.TemporaryFile())
        image.write(b"image")
        image.seek(0)

        def send():
            socket.send_fds(sender, [frame[:1]], [image.fileno()] * files)
            sender.sendall(frame[1:])
            sender.shutdown(socket.SHUT_WR)

        thread = threading.Thread(target=send, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 30)
        return conn

    @staticmethod
    def close_received(conn):
        for fd in conn.fds:
            with contextlib.suppress(OSError):
                os.close(fd)

    def test_reassembles_a_request_and_hands_over_its_descriptors(self):
        request = {"op": "embed_query", "text": "海边的猫"}
        # What follows the declared length is not part of the request.
        for limit, files, rest in ((1, 1, b""), (1 << 21, 2, b"!")):
            with self.subTest(limit=limit):
                conn = self.connection(framed(json.dumps(request).encode()) + rest, limit=limit, files=files)
                self.assertEqual(protocol.read_request(conn, 2), (request, conn.fds))
                self.assertEqual(len(conn.fds), files)
                self.assertEqual(os.read(conn.fds[0], 20), b"image")

    def test_takes_a_frame_of_exactly_the_limit(self):
        text = "x" * (protocol.MAX_FRAME - len('{"text":""}'))
        conn = self.connection(framed(b'{"text":"%s"}' % text.encode()))
        self.assertEqual(protocol.read_request(conn), ({"text": text}, []))
        sender, receiver = socket.socketpair()
        with sender, receiver:
            with self.assertRaises(protocol.ProtocolError):
                protocol.write_response(sender, {"text": text + "x"})
            protocol.write_response(sender, protocol.failure("internal", "猫"))
            self.assertEqual(protocol.read_request(receiver)[0],
                             {"ok": False, "error": {"code": "internal", "message": "猫"}})

    def test_a_refused_request_closes_its_descriptors(self):
        for frame, files, error in (
                (struct.pack(">I", protocol.MAX_FRAME + 1), 1, protocol.ProtocolError),
                (struct.pack(">I", (1 << 32) - 1), 1, protocol.ProtocolError),
                (b"", 0, protocol.ProtocolError), (b"\x00\x00", 1, protocol.ProtocolError),
                (struct.pack(">I", 10) + b"{}", 1, protocol.ProtocolError),
                (framed(b"{"), 1, ValueError), (framed(b"\xff"), 1, ValueError), (framed(b""), 1, ValueError),
                (framed(b"[]"), 1, protocol.ProtocolError),
                (framed(b'{"op":"embed_image"}'), 2, protocol.TooManyDescriptors)):
            with self.subTest(frame=frame, files=files):
                conn = self.connection(frame, limit=1, files=files)
                with self.assertRaises(error):
                    protocol.read_request(conn)
                self.assertEqual(len(conn.fds), min(files, 1))  # the kernel drops the one past the limit
                for fd in conn.fds:
                    with self.assertRaises(OSError) as closed:
                        os.fstat(fd)
                    self.assertEqual(closed.exception.errno, errno.EBADF)
                conn.fds.clear()  # the number may be used again by the next one


if __name__ == "__main__":
    unittest.main()
