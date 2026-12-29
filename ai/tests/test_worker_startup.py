"""The Worker from its command line to its exit: which models it offers, and what it leaves behind (#427)."""

import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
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

    @staticmethod
    def given(flag, files):
        """The arguments that name a model's file and its manifest."""
        return [flag, files[0], flag + "-manifest", files[1]]

    def ocr(self, *manifests):
        """The arguments of a text reader with these manifests of its model, its vision encoder and llama.cpp."""
        server, args = self.directory / "llama-server", []
        server.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fake_llama_server.__file__}" "$@"\n')
        server.chmod(0o700)
        for role, files in zip(("model", "mmproj"), manifests, strict=True):
            args += self.given(f"--ocr-{role}", files)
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
        """What a Worker run in this process with args answers to requests, which wait for it as its socket opens.

        What it logs is left in self.logged.
        """
        pairs = [socket.socketpair() for _ in requests]
        for (client, _), request in zip(pairs, requests, strict=True):
            self.enterContext(client).settimeout(30)
            send(client, *request)
        listener = mock.MagicMock()
        listener.__enter__.return_value.accept.side_effect = [*((server, None) for _, server in pairs), TimeoutError()]
        with (mock.patch.object(worker, "listening_socket", return_value=listener), mock.patch.object(worker, "signal"),
              mock.patch.object(worker, "logging"), self.assertLogs(worker.log) as self.logged,
              mock.patch.object(worker.os, "_exit") as left):
            worker.main(args)
            left.assert_called_once_with(0)
        return [answer(client) for client, _ in pairs]

    def test_each_installed_model_is_offered(self):
        args = ["--fake"]
        for name, fields in (("detector", {}), ("face-detector", {}), ("face-embedder", {"kind": "sface"}),
                             ("animal-embedder", {"kind": "dinov2"})):
            args += self.given("--" + name, pinned(self.directory, name, **fields))
        with (mock.patch("importlib.metadata.version", return_value="1"),
              mock.patch.dict(sys.modules, cv2=SimpleNamespace(__version__="1"))):
            info, = self.main(args, ({"op": "info"},))
        self.assertEqual([info[key].partition("@")[0] for key in ("detector", "faceModel", "animalModel")],
                         ["detector", "face-detector", "animal-embedder"])

    def test_an_optional_model_that_cannot_serve_leaves_the_rest_available(self):
        broken = pinned(self.directory, "broken", memoryBytes=None)
        error = {"code": "unavailable", "message": f"the manifest {broken[1]} gives no memoryBytes"}
        for role, name, args in (
                ("detector", "object detector", self.given("--detector", broken)),
                ("faces", "face models", self.given("--face-detector", broken) + self.given("--face-embedder", broken)),
                ("animals", "animal model", self.given("--animal-embedder", broken)),
                ("reader", "text reader", self.ocr(broken, broken)),
                ("scorer", "aesthetic scorer", self.given("--aesthetic-scorer", broken))):
            asked = [(request, *[PHOTO] * count) for request, served_by, _, count, _ in BACKGROUND if served_by == role]
            with self.subTest(role):
                info, query, *refused = self.main(["--fake", *args], ({"op": "info"},), (QUERY,), *asked)
                self.assertEqual(sorted(info), ["dimensions", "memoryBytes", "model", "ok"])
                self.assertTrue(query["ok"])
                self.assertEqual([reply["error"] for reply in refused], [error] * len(asked))
                # What an operator looks for in the journal (docs/runbooks/enable-photo-objects.md).
                self.assertIn(f"ERROR:anas-ai:{name} unavailable: {error['message']}", self.logged.output)

    def test_without_the_image_model_everything_is_unavailable(self):
        model, manifest = pinned(self.directory, "gemma", sha256="0" * 64)
        reason = f"model file {model} does not match the manifest's SHA-256"
        for reply in self.main(["--model", model, "--manifest", manifest], ({"op": "info"},), (QUERY,),
                               ({"op": "embed_image"}, PHOTO)):
            self.assertEqual(reply["error"], {"code": "unavailable", "message": reason})
        self.assertIn(f"ERROR:anas-ai:model unavailable: {reason}", self.logged.output)


if __name__ == "__main__":
    unittest.main()
