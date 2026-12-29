"""Model setup failures must not stop the Worker that serves photo searches."""

import hashlib
import json
import socket
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from anas_ai import providers, worker


class WorkerModelsTest(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.model = directory / "model.onnx"
        self.model.write_bytes(b"weights")
        self.pin = {"name": "synthetic", "sizeBytes": 7, "memoryBytes": 123,
                    "sha256": hashlib.sha256(b"weights").hexdigest()}
        self.manifest = directory / "model.json"
        self.manifest.write_text(json.dumps(self.pin), encoding="utf-8")

    def serve(self, *args):
        # Queue three real requests, substituting only the listener and the
        # process-wide setup/exit of main. No named socket or runtime needed.
        peers, connections = [], []
        for request in ({"op": "info"}, {"op": "detect_objects"}, {"op": "embed_query", "text": "猫"}):
            peer, conn = socket.socketpair()
            peers.append(self.enterContext(peer))
            connections.append((self.enterContext(conn), None))
            peer.settimeout(2)
            payload = json.dumps(request).encode()
            with tempfile.TemporaryFile() as image:
                image.write(b"thumbnail")
                image.seek(0)
                fds = [image.fileno()] if request["op"] == "detect_objects" else []
                socket.send_fds(peer, [struct.pack(">I", len(payload)), payload], fds)
        with (mock.patch.object(worker, "listening_socket") as listen, mock.patch.object(worker, "logging"),
              mock.patch.object(worker, "signal"), mock.patch.object(worker.os, "_exit") as exit_process):
            listen.return_value.__enter__.return_value.accept.side_effect = [*connections, TimeoutError()]
            worker.main(list(args))
            exit_process.assert_called_once_with(0)
        answers = []
        for peer in peers:
            with peer.makefile("rb") as reply:
                (size,) = struct.unpack(">I", reply.read(4))
                answers.append(json.loads(reply.read(size)))
        return answers

    def test_incomplete_detector_pin_leaves_search_available(self):
        for field in ("sizeBytes", "sha256"):
            with self.subTest(field=field), self.assertLogs(worker.log, "ERROR"):
                pin = self.pin.copy()
                del pin[field]
                self.manifest.write_text(json.dumps(pin), encoding="utf-8")
                info, detection, query = self.serve("--fake", "--detector", str(self.model),
                                                    "--detector-manifest", str(self.manifest))
                self.assertNotIn("detector", info)
                self.assertEqual(detection["error"]["code"], "unavailable")
                self.assertTrue(query["ok"])

    def test_unavailable_worker_waits_only_the_remaining_time_after_a_late_request(self):
        listener = mock.Mock()
        listener.accept.side_effect = [(mock.MagicMock(), None), TimeoutError()]
        with mock.patch.object(worker, "time") as clock, mock.patch.object(worker, "handle", return_value=False):
            clock.monotonic.side_effect = [0, 0, 599]
            worker.serve(listener, None, "model unreadable", idle_seconds=600)
        listener.settimeout.assert_called_with(1)

    def test_unreadable_detector_does_not_disable_search(self):
        # Stat succeeds, but opening a directory for reading does not.
        self.model.unlink()
        self.model.mkdir()
        self.pin["sizeBytes"] = self.model.stat().st_size
        self.manifest.write_text(json.dumps(self.pin), encoding="utf-8")
        with self.assertLogs(worker.log, "ERROR"):
            info, detection, query = self.serve("--fake", "--detector", str(self.model),
                                                "--detector-manifest", str(self.manifest))
        self.assertTrue(info["ok"])
        self.assertNotIn("detector", info)
        self.assertEqual(detection["error"]["code"], "unavailable")
        self.assertIn("model.onnx", detection["error"]["message"])
        self.assertTrue(query["ok"])

    def test_primary_model_read_failure_keeps_the_worker_answering_unavailable(self):
        # Inject a read error after open succeeds and the size matches.
        with self.model.open("ab") as unreadable:
            def open_file(path, *args, **kwargs):
                return unreadable if path == str(self.model) else open(path, *args, **kwargs)

            with mock.patch.object(providers, "open", open_file, create=True), self.assertLogs(worker.log, "ERROR"):
                answers = self.serve("--model", str(self.model), "--manifest", str(self.manifest))
        for answer in answers:
            self.assertEqual(answer["error"]["code"], "unavailable")
            self.assertIn("model.onnx", answer["error"]["message"])

    def test_missing_lazy_runtime_does_not_disable_search(self):
        # Package metadata exists but the native runtime cannot load.
        broken = mock.Mock()
        broken.RunOptions.side_effect = OSError("runtime cannot load its library")
        for runtime, error in ((None, "ModuleNotFoundError"), (broken, "OSError")):
            with (self.subTest(error=error), mock.patch.dict(sys.modules, {"onnxruntime": runtime}),
                  mock.patch.object(providers.importlib.metadata, "version", return_value="synthetic"),
                  self.assertLogs(worker.log, "ERROR")):
                info, detection, query = self.serve("--fake", "--detector", str(self.model),
                                                    "--detector-manifest", str(self.manifest))
                self.assertIn("detector", info)
                self.assertEqual(detection["error"]["code"], "unavailable")
                self.assertIn(error, detection["error"]["message"])
                self.assertTrue(query["ok"])

    def test_io_error_after_inference_starts_still_spends_an_attempt(self):
        detector = providers.FakeDetector()
        with mock.patch.object(detector, "detect", side_effect=OSError("inference")), self.assertLogs(worker.log, "ERROR"):
            response = worker.watched(detector, b"thumbnail", None, "boxes")
        self.assertEqual(response["error"]["code"], "internal")

    def test_obvious_size_mismatch_is_rejected_before_open(self):
        self.pin["sizeBytes"] += 1
        with (mock.patch.object(providers, "open", create=True) as opened,
              self.assertRaisesRegex(providers.Unavailable, "has 7 bytes")):
            providers.verify_file(self.model, self.pin)
        opened.assert_not_called()

    def test_size_is_checked_on_the_same_file_as_the_digest(self):
        # A replacement between looking up the path and opening it.
        replacement = self.model.with_name("replacement")
        replacement.write_bytes(b"longer weights")
        self.pin["sha256"] = hashlib.sha256(replacement.read_bytes()).hexdigest()
        with (mock.patch.object(providers, "open", lambda _path, mode: replacement.open(mode), create=True),
              self.assertRaisesRegex(providers.Unavailable, "has 14 bytes")):
            providers.verify_file(self.model, self.pin)
