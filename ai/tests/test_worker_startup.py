"""The Worker from its command line to its exit: which models it offers, and what it leaves behind (#427)."""

import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from anas_ai import worker
from tests import fake_llama_server
from tests.test_worker import BACKGROUND, PHOTO, READ, answer, call, pinned, send

AI = Path(__file__).parents[1]
QUERY = {"op": "embed_query", "text": "猫"}


class WorkerStartupTest(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def start(self, *args):
        """Starts python3 -m anas_ai.worker with the fake image model; returns it and its socket's path."""
        path = str(self.directory / "ai.sock")
        with socket.socket(socket.AF_UNIX) as left_behind:  # by a Worker that was killed
            left_behind.bind(path)
        process = subprocess.Popen([sys.executable, "-m", "anas_ai.worker", "--fake", "--socket", path, *args],
                                   cwd=AI, stderr=subprocess.DEVNULL)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        deadline = time.monotonic() + 60
        while True:
            with socket.socket(socket.AF_UNIX) as probe:
                try:
                    probe.connect(path)
                    return process, path
                except (FileNotFoundError, ConnectionRefusedError):
                    self.assertIsNone(process.poll(), "the Worker ended")
                    self.assertLess(time.monotonic(), deadline, "the Worker does not listen")
            time.sleep(0.01)

    def ocr(self, *manifests):
        """The arguments of a text reader with these manifests of its model, its vision encoder and llama.cpp."""
        server, args = self.directory / "llama-server", []
        server.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fake_llama_server.__file__}" "$@"\n')
        server.chmod(0o700)
        for role, (path, manifest) in zip(("model", "mmproj"), manifests, strict=True):
            args += [f"--ocr-{role}", path, f"--ocr-{role}-manifest", manifest]
        runtime = self.directory / "llama.json"
        runtime.write_text('{"version": "b11655"}')
        return ["--ocr-server", str(server), "--ocr-runtime-manifest", str(runtime), *args]

    def test_serves_and_exits_after_release(self):
        process, path = self.start()
        info = call(path, {"op": "info"})
        self.assertGreater(info.pop("memoryBytes"), 0)  # its own, before any model
        self.assertEqual(info, {"ok": True, "model": "fake-sha256-768", "dimensions": 768})
        self.assertEqual(call(path, {"op": "release", "what": "all"}), {"ok": True})
        self.assertEqual(process.wait(30), 0)

    def test_a_stopped_worker_stops_its_server(self):
        # Outside systemd nothing else would end llama-server, which held 3 GiB on the NAS.
        process, path = self.start(*self.ocr(pinned(self.directory, "model"), pinned(self.directory, "mmproj")))
        server = int(call(path, READ, PHOTO)["reading"]["text"].removeprefix("server "))
        process.terminate()
        self.assertEqual(process.wait(30), 0)
        with self.assertRaises(ProcessLookupError):
            os.kill(server, 0)

    def main(self, args, *requests):
        """What a Worker run in this process with args answers to requests, which wait for it as its socket opens."""
        pairs = [socket.socketpair() for _ in requests]
        for (client, _), request in zip(pairs, requests, strict=True):
            self.enterContext(client).settimeout(30)
            send(client, *request)
        listener = mock.MagicMock()
        listener.__enter__.return_value.accept.side_effect = [*((server, None) for _, server in pairs), TimeoutError()]
        with (mock.patch.object(worker, "listening_socket", return_value=listener), mock.patch.object(worker, "signal"),
              mock.patch.object(worker, "logging"), mock.patch.object(worker.log, "disabled", True),
              mock.patch.object(worker.os, "_exit") as left):
            worker.main(args)
            left.assert_called_once_with(0)
        return [answer(client) for client, _ in pairs]

    def test_an_optional_model_that_cannot_serve_leaves_the_rest_available(self):
        broken = pinned(self.directory, "broken", memoryBytes=None)
        error = {"code": "unavailable", "message": f"the manifest {broken[1]} gives no memoryBytes"}

        def given(*flags):
            return [arg for flag in flags for arg in (flag, broken[0], flag + "-manifest", broken[1])]

        for role, args in (("detector", given("--detector")), ("faces", given("--face-detector", "--face-embedder")),
                           ("animals", given("--animal-embedder")), ("reader", self.ocr(broken, broken)),
                           ("scorer", given("--aesthetic-scorer"))):
            asked = [(request, *[PHOTO] * count) for request, served_by, _, count, _ in BACKGROUND if served_by == role]
            with self.subTest(role):
                info, query, *refused = self.main(["--fake", *args], ({"op": "info"},), (QUERY,), *asked)
                self.assertEqual(sorted(info), ["dimensions", "memoryBytes", "model", "ok"])
                self.assertTrue(query["ok"])
                self.assertEqual([reply["error"] for reply in refused], [error] * len(asked))

    def test_without_the_image_model_everything_is_unavailable(self):
        model, manifest = pinned(self.directory, "gemma", sha256="0" * 64)
        for reply in self.main(["--model", model, "--manifest", manifest], ({"op": "info"},), (QUERY,)):
            self.assertEqual(reply["error"], {
                "code": "unavailable", "message": f"model file {model} does not match the manifest's SHA-256"})


if __name__ == "__main__":
    unittest.main()
