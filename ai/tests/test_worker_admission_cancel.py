"""Cancelled queued background requests should not start the photo providers."""

import errno
import json
import os
import socket
import tempfile
import unittest
from unittest.mock import patch

from anas_ai import protocol, providers, worker


class Session:
    model = "fake-background"

    def __init__(self):
        self.calls = []

    def run_options(self):
        self.calls.append("options")
        return providers.RunHandle()

    def detect(self, data, _run):
        self.calls.append(("detect", data))
        return []

    def embed(self, data, _boxes, run):
        return self.detect(data, run)

    def score(self, data, run):
        self.detect(data, run)
        return {"aesthetic": 3, "technical": 4}


class AdmissionCancelTest(unittest.TestCase):
    def ask(self, request, model, cancel_when=None):
        """One framed request with the Go client's full-duplex socket contract."""
        with tempfile.TemporaryFile() as image:
            image.write(b"synthetic")
            image.seek(0)
            client, server = socket.socketpair()
            with client, server:
                data = json.dumps(request).encode()
                socket.send_fds(client, [len(data).to_bytes(4, "big") + data], [image.fileno()])
                server.settimeout(2)
                client.settimeout(2)
                fds = []
                read = worker.read_limited

                def read_image(fd, limit):
                    fds.append(fd)
                    image_data = read(fd, limit)
                    if cancel_when == "after read":
                        client.close()
                    return image_data

                if cancel_when == "queued":
                    client.close()
                detector = worker.Detector(model)
                with patch.object(worker, "read_limited", side_effect=read_image):
                    self.assertFalse(worker.handle(
                        server, providers.FakeProvider(4), None, detector,
                        faces=detector, animals=detector, scorer=detector,
                    ))
                self.assertEqual(len(fds), 1)
                with self.assertRaises(OSError) as closed:
                    os.fstat(fds[0])
                self.assertEqual(closed.exception.errno, errno.EBADF)
                if cancel_when is None:
                    result, received = protocol.read_request(client)
                    self.assertEqual(received, [])
                    return result
                return None

    def test_closed_peer_never_dispatches_a_background_provider(self):
        requests = (
            ({"op": "detect_objects"}, "boxes", []),
            ({"op": "detect_faces"}, "faces", []),
            ({"op": "embed_animals", "boxes": [[0, 0, 1, 1]]}, "vectors", []),
            ({"op": "score_aesthetic"}, "scores", {"aesthetic": 3, "technical": 4}),
        )
        for request, key, expected in requests:
            for phase in ("queued", "after read"):
                with self.subTest(operation=request["op"], phase=phase):
                    model = Session()
                    self.ask(request, model, phase)
                    self.assertEqual(model.calls, [])
                    self.assertEqual(self.ask(request, model), protocol.ok(model=model.model, **{key: expected}))
                    self.assertEqual(model.calls, ["options", ("detect", b"synthetic")])
