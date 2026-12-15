"""An optional OCR package must be unavailable without taking down the photo Worker."""

import contextlib
import hashlib
import json
import socket
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from anas_ai import protocol, worker


class Listener:
    """The normal serve loop accepts already-connected sockets in these tests."""

    def __init__(self, connections):
        self.connections = iter(connections)

    def settimeout(self, _seconds):
        pass

    def accept(self):
        connection = next(self.connections, None)
        if connection is None:
            raise TimeoutError
        return connection, None


class OptionalOCRStartupTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        model = b"synthetic model"
        self.good_pin = {"sizeBytes": len(model), "sha256": hashlib.sha256(model).hexdigest()}
        self.good_manifest = {"name": "synthetic", "memoryBytes": 8, **self.good_pin}
        self.arguments = ["--fake", "--ocr-server", str(self.directory / "not-run")]
        for role in ("model", "mmproj"):
            path = self.directory / (role + ".gguf")
            path.write_bytes(model)
            self.arguments.extend(("--ocr-" + role, str(path), "--ocr-" + role + "-manifest",
                                   str(self.directory / (role + ".json"))))
        self.arguments.extend(("--ocr-runtime-manifest", str(self.directory / "runtime.json"), "--threads", "1"))

    def start_worker(self, *, model=None, mmproj=None, runtime=None, unavailable=True):
        for role, manifest in (("model", model), ("mmproj", mmproj), ("runtime", runtime)):
            (self.directory / (role + ".json")).write_text(json.dumps(manifest), encoding="utf-8")
        requests = [({"op": protocol.OP_INFO}, 0)]
        if unavailable:
            requests.extend((({"op": protocol.OP_READ_TEXT, "kind": "text"}, 1),
                             ({"op": protocol.OP_DESCRIBE_FRAMES, "offsets": [0, 1, 2], "groups": [1, 2, 3],
                               "duration": 2}, 3)))
        requests.extend((({"op": protocol.OP_EMBED_QUERY, "text": "test search"}, 0),
                         ({"op": protocol.OP_RELEASE, "what": "all"}, 0)))
        clients, connections = [], []
        for request, count in requests:
            client, server = socket.socketpair()
            self.addCleanup(client.close)
            self.addCleanup(server.close)
            client.settimeout(2)
            clients.append(client)
            connections.append(server)
            data = json.dumps(request).encode()
            frame = struct.pack(">I", len(data)) + data
            if count:
                with contextlib.ExitStack() as inputs:
                    descriptors = []
                    for _ in range(count):
                        image = inputs.enter_context(tempfile.TemporaryFile())
                        image.write(b"synthetic input")
                        image.seek(0)
                        descriptors.append(image.fileno())
                    socket.send_fds(client, [frame], descriptors)
            else:
                client.sendall(frame)
        listener = contextlib.nullcontext(Listener(connections))
        with (mock.patch.object(worker, "listening_socket", return_value=listener),
              mock.patch.object(worker.signal, "signal"), mock.patch.object(worker.logging, "shutdown"),
              mock.patch.object(worker.os, "_exit") as exit_worker,
              mock.patch.object(worker.providers.subprocess, "Popen") as start_child):
            worker.main(self.arguments)
            exit_worker.assert_called_once_with(0)
            start_child.assert_not_called()
        replies = []
        for client in clients:
            with client.makefile("rb") as stream:
                (length,) = struct.unpack(">I", stream.read(4))
                replies.append(json.loads(stream.read(length)))
        self.assertTrue(replies[0]["ok"])
        self.assertEqual(replies[0]["model"], "fake-sha256-768")
        self.assertTrue(replies[-2]["ok"])
        self.assertEqual(replies[-2]["model"], "fake-sha256-768")
        self.assertEqual(replies[-1], {"ok": True})
        if unavailable:
            self.assertNotIn("ocrModel", replies[0])
            self.assertNotIn("ocrMemoryBytes", replies[0])
            self.assertEqual(replies[1]["error"]["code"], protocol.CODE_UNAVAILABLE)
            self.assertEqual(replies[2], replies[1])
            return replies[1]["error"]["message"]
        return replies[0]["ocrModel"]

    def test_bad_runtime_version_disables_only_the_reader(self):
        for runtime in (None, [], "b11655", {}, {"version": None}, {"version": 11655}, {"version": ""}, {"version": " "}):
            with self.subTest(runtime=runtime):
                reason = self.start_worker(model=self.good_manifest, mmproj=self.good_manifest, runtime=runtime)
                self.assertIn("llama.cpp manifest", reason)
                self.assertIn("version", reason)

    def test_incomplete_model_metadata_disables_only_the_reader(self):
        missing = object()
        for role in ("model", "mmproj"):
            for key, bad in (("name", missing), ("name", ""), ("sha256", missing), ("sha256", None),
                             ("sha256", "0" * 63), ("sizeBytes", missing), ("sizeBytes", True), ("sizeBytes", -1)):
                with self.subTest(role=role, key=key, bad=bad):
                    manifests = {"model": self.good_manifest, "mmproj": self.good_manifest}
                    invalid = dict(self.good_manifest)
                    if bad is missing:
                        del invalid[key]
                    else:
                        invalid[key] = bad
                    manifests[role] = invalid
                    reason = self.start_worker(**manifests, runtime={"version": "b11655"})
                    self.assertIn(role + ".json", reason)
                    self.assertIn(key, reason)

    def test_incomplete_split_pin_disables_only_the_reader(self):
        for parts, key in (([None], "file"), (1, "parts"), ([{"file": "one.gguf"}], "sizeBytes"),
                           ([{"file": "one.gguf", **self.good_pin, "sha256": None}], "sha256")):
            with self.subTest(parts=parts):
                reason = self.start_worker(model={**self.good_manifest, "parts": parts}, mmproj=self.good_manifest,
                                           runtime={"version": "b11655"})
                self.assertIn(key, reason)

    def test_valid_single_and_split_manifests_keep_the_existing_identity(self):
        split = {"name": self.good_manifest["name"], "memoryBytes": self.good_manifest["memoryBytes"],
                 "sha256": self.good_pin["sha256"], "parts": [{"file": "one.gguf", **self.good_pin}]}
        for manifest in (self.good_manifest, {**self.good_manifest, "parts": None},
                         {**self.good_manifest, "parts": []}, split):
            with self.subTest(manifest=manifest):
                identity = self.start_worker(model=manifest, mmproj=self.good_manifest,
                                             runtime={"version": "b11655"}, unavailable=False)
                digest = self.good_pin["sha256"][:12]
                self.assertEqual(identity, f"synthetic@{digest}+synthetic@{digest}+llama.cpp-b11655+img1024")
