"""The VideoCut compute Worker consumes its existing sealed array descriptors."""

import errno
import json
import os
import socket
import struct
import unittest
from unittest.mock import patch

from tests.test_videocut_worker import RUNTIME

# linux/fcntl.h: fcntl has these names only in a Python built against a newer C library, which uv's are not.
F_ADD_SEALS, ALL_SEALS = 1033, 0b1111  # seal, shrink, grow, write
# Sealed memfds are Linux's, as the Worker is.
RUNS = RUNTIME and hasattr(os, "memfd_create")

if RUNS:
    import fcntl

    import numpy as np

    from anas_ai import protocol
    from anas_videocut import worker


@unittest.skipUnless(RUNS, "NumPy and Pillow are in the AI runtime, sealed memfds on Linux")
class ArrayDescriptorTest(unittest.TestCase):
    def descriptor(self, array):
        fd = os.memfd_create("array-test", os.MFD_ALLOW_SEALING)
        try:
            self.assertEqual(os.write(fd, array.tobytes()), array.nbytes)
            fcntl.fcntl(fd, F_ADD_SEALS, ALL_SEALS)
            read_only = os.open(f"/proc/self/fd/{fd}", os.O_RDONLY)
        finally:
            os.close(fd)
        self.addCleanup(os.close, read_only)
        os.lseek(read_only, array.nbytes, os.SEEK_SET)
        return read_only

    def handle(self, op, inputs):
        specs = [{"name": name, "shape": list(array.shape), "dtype": str(array.dtype)} for name, array, _ in inputs]
        fds = [fd for _, _, fd in inputs]
        received = []
        real_request = protocol.read_request

        def read_request(connection, maximum):
            request, descriptors = real_request(connection, maximum)
            received.extend(descriptors)
            return request, descriptors

        client, server = socket.socketpair()
        with client, server:
            client.settimeout(2)
            body = json.dumps({"op": op, "arrays": specs}).encode()
            socket.send_fds(client, [struct.pack(">I", len(body)) + body], fds)
            with patch.object(protocol, "read_request", side_effect=read_request):
                worker.handle(server)
            (length,) = struct.unpack(">I", client.recv(4, socket.MSG_WAITALL))
            reply = json.loads(client.recv(length, socket.MSG_WAITALL))
        self.assertEqual(len(received), len(inputs))
        for fd in received:
            with self.assertRaises(OSError) as closed:
                os.fstat(fd)
            self.assertEqual(closed.exception.errno, errno.EBADF)
        return reply

    def test_short_positional_reads_preserve_bytes_shape_and_sender_offsets(self):
        floats = np.array([0x80000000, 0x3f800000, 0x7fc01234], dtype=np.uint32).view(np.float32).reshape(1, 3)
        arrays = {"floats": floats, "empty": np.empty((0, 2), np.uint8), "scalar": np.array(42, np.uint8)}
        inputs = [(name, array, self.descriptor(array)) for name, array in arrays.items()]
        received = {}
        real_preadv = os.preadv
        positions = []

        def partial(fd, buffers, offset):
            positions.append(offset)
            # A legal short read can split a float; the following read must
            # resume at the byte offset rather than skip part of an element.
            return real_preadv(fd, [buffers[0][:3]], offset)

        def inspect(_request, arrays):
            received.update(arrays)
            return {}

        with (
            patch.object(worker.os, "preadv", side_effect=partial),
            patch.dict(worker.OPS, {"inspect": inspect}),
        ):
            self.assertEqual(self.handle("inspect", inputs), protocol.ok())

        self.assertEqual(positions, [0, 3, 6, 9, 0])
        for name, original, fd in inputs:
            answer = received[name]
            self.assertEqual(answer.shape, original.shape)
            self.assertEqual(answer.dtype, original.dtype)
            self.assertEqual(answer.tobytes(), original.tobytes())
            self.assertTrue(answer.flags.writeable)
            if original.size:
                answer.flat[0] = 1
            self.assertEqual(os.pread(fd, original.nbytes, 0), original.tobytes())
            self.assertEqual(os.lseek(fd, 0, os.SEEK_CUR), original.nbytes)

    def test_an_incomplete_read_is_local_to_one_request(self):
        a = np.array([[1, 0], [1, 0]], dtype=np.float32)
        inputs = [(name, a, self.descriptor(a)) for name in ("a", "b")]
        real_preadv = os.preadv

        def stop_after_first(interrupted):
            def unexpectedly_finished(fd, buffers, offset):
                if offset == 0:
                    return real_preadv(fd, [buffers[0][:3]], offset)
                if interrupted:
                    # Only an interruption propagated by Python (if its
                    # handler raises) reaches the Worker as an exception.
                    raise InterruptedError(errno.EINTR, "synthetic interruption")
                return 0
            return unexpectedly_finished

        for interrupted in (False, True):
            with (
                self.subTest(interrupted=interrupted),
                patch.object(worker.os, "preadv", side_effect=stop_after_first(interrupted)),
                self.assertLogs(worker.log, level="ERROR"),
            ):
                self.assertEqual(self.handle("likeness", inputs),
                                 protocol.failure(protocol.CODE_INTERNAL, "the operation failed"))
        self.assertEqual(self.handle("likeness", inputs), protocol.ok(likeness=1.0))

    def test_wrong_length_still_refuses_before_reading(self):
        a = np.array([[1, 0]], dtype=np.float32)
        short = self.descriptor(np.array([[1]], dtype=np.float32))
        inputs = [("a", a, short), ("b", a, self.descriptor(a))]
        with patch.object(worker.os, "preadv") as read:
            reply = self.handle("likeness", inputs)
        read.assert_not_called()
        self.assertEqual(reply, protocol.failure(protocol.CODE_INVALID_INPUT, "array 'a' has 4 bytes, not 8"))
