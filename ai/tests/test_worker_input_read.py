"""A request-local read error does not stop the photo Worker's framed server."""

import errno
import json
import os
import socket
import struct
import tempfile
import unittest
from unittest.mock import patch

from anas_ai import protocol, providers, worker


class Listener:
    """Feeds already connected socket pairs to the real serve loop."""

    def __init__(self, connections):
        self.connections = iter(connections)

    def settimeout(self, seconds):
        pass

    def accept(self):
        connection = next(self.connections, None)
        if connection is None:
            raise TimeoutError
        return connection, None


class WorkerInputReadTest(unittest.TestCase):
    def image(self, content=b"synthetic image bytes"):
        file = self.enterContext(tempfile.TemporaryFile())
        file.write(content)
        file.seek(0)
        return file

    def serve(self, requests, faults, **providers_by_role):
        clients, connections = [], []
        for request, files in requests:
            client, connection = socket.socketpair()
            self.addCleanup(client.close)
            self.addCleanup(connection.close)
            client.settimeout(2)
            clients.append(client)
            connections.append(connection)
            body = json.dumps(request).encode()
            frame = struct.pack(">I", len(body)) + body
            if files:
                socket.send_fds(client, [frame], [file.fileno() for file in files])
            else:
                client.sendall(frame)

        originals = {os.fstat(file.fileno()).st_ino for file in faults}
        real_read, real_request = os.read, protocol.read_request
        seen = set()
        received = []

        def failing_read(fd, size):
            inode = os.fstat(fd).st_ino
            if inode not in originals:
                return real_read(fd, size)
            # An ordinary partial read precedes the storage error. The next
            # step must not treat those bytes as an image or start a provider.
            if inode not in seen:
                seen.add(inode)
                return real_read(fd, min(size, 3))
            raise OSError(errno.EIO, "synthetic storage detail")

        def receive(conn, maximum):
            request, descriptors = real_request(conn, maximum)
            received.extend(descriptors)
            return request, descriptors

        with (
            patch.object(worker.os, "read", side_effect=failing_read),
            patch.object(worker.protocol, "read_request", side_effect=receive),
        ):
            worker.serve(Listener(connections), providers.FakeProvider(dimensions=8), **providers_by_role)

        self.assertEqual(seen, originals)
        self.assertEqual(len(received), sum(len(files) for _, files in requests))
        for fd in received:
            with self.assertRaises(OSError) as closed:
                os.fstat(fd)
            self.assertEqual(closed.exception.errno, errno.EBADF)
        replies = []
        for client in clients:
            (length,) = struct.unpack(">I", client.recv(4, socket.MSG_WAITALL))
            replies.append(json.loads(client.recv(length, socket.MSG_WAITALL)))
        return replies

    def test_single_image_read_failures_do_not_stop_the_worker(self):
        detector = providers.FakeDetector()
        read_text = {"op": "read_text", "kind": "text"}
        find_objects = {"op": "detect_objects"}
        failures = (
            find_objects,
            {"op": "detect_faces"},
            {"op": "embed_animals", "boxes": [[0, 0, 1, 1]]},
            read_text,
            {"op": "score_aesthetic"},
            {"op": "embed_image"},
        )
        faults = [self.image() for _ in failures]
        requests = [
            (find_objects, [self.image()]),
            *[(request, [file]) for request, file in zip(failures, faults, strict=True)],
            (find_objects, [self.image()]),
            (find_objects, [self.image(b"")]),
            (find_objects, [self.image(b"x" * 33)]),
        ]
        with (
            patch.object(worker, "MAX_IMAGE_BYTES", 32),
            patch.object(detector, "detect", wraps=detector.detect) as run,
            patch.object(detector, "release", wraps=detector.release) as release,
            self.assertLogs(worker.log, level="WARNING") as messages,
        ):
            before, *errors, after, empty, oversized = self.serve(
                requests, faults,
                detector=worker.Detector(detector),
                faces=worker.Detector(providers.FakeFaces()),
                animals=worker.Detector(providers.FakeAnimals()),
                reader=worker.Detector(providers.FakeReader()),
                scorer=worker.Detector(providers.FakeScorer()),
            )
        self.assertTrue(before["ok"], before)
        self.assertEqual(after, before)
        self.assertTrue(detector.loaded)
        self.assertEqual(run.call_count, 3)  # Two good inputs; provider also rejects clean EOF with no bytes.
        self.assertEqual(errors, [protocol.failure(protocol.CODE_INTERNAL, "OSError")] * len(failures))
        release.assert_not_called()
        read_warnings = [record.getMessage() for record in messages.records if record.levelname == "WARNING"]
        self.assertEqual(read_warnings, ["could not read an input image descriptor: OSError (EIO)"] * 5)
        self.assertEqual(empty["error"]["code"], protocol.CODE_INVALID_INPUT)
        self.assertEqual(oversized, protocol.failure(protocol.CODE_INVALID_INPUT, "image larger than 32 bytes"))

    def test_keyframe_read_failure_closes_all_inputs_and_discards_partial_results(self):
        reader = providers.FakeReader()
        describe = {"op": "describe_frames", "offsets": [0, 1, 2], "groups": [1, 2, 3], "duration": 3}
        failed = [self.image(), self.image(), self.image()]
        with (
            patch.object(reader, "describe", wraps=reader.describe) as run,
            patch.object(reader, "release", wraps=reader.release) as release,
            self.assertLogs(worker.log, level="WARNING") as messages,
        ):
            before, error, after, invalid = self.serve([
                (describe, [self.image() for _ in range(3)]),
                (describe, failed),
                (describe, [self.image() for _ in range(3)]),
                (describe, [self.image(providers.FAKE_INVALID) for _ in range(3)]),
            ], [failed[1]], reader=worker.Detector(reader))
        self.assertTrue(before["ok"], before)
        self.assertEqual(after, before)
        self.assertTrue(reader.loaded)
        self.assertEqual(run.call_count, 3)
        self.assertEqual(error, protocol.failure(protocol.CODE_INTERNAL, "OSError"))
        self.assertEqual(invalid["error"]["code"], protocol.CODE_INVALID_RESULT)
        release.assert_not_called()
        self.assertEqual([record.getMessage() for record in messages.records],
                         ["could not read an input image descriptor: OSError (EIO)"])
