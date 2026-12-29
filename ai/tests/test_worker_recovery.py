"""One Worker goes on after every way its text reader's child process can end badly (standard library only).

The child is real, the stand-in llama-server; what the reader makes of each
answer is in test_llama_reader.
"""

import os
import select
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from anas_ai import providers, worker
from tests import fake_llama_server
from tests.test_worker import READ, call, pinned, send


class WorkerRecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        files = [*pinned(directory, "model"), *pinned(directory, "mmproj"), directory / "llama.json"]
        files[-1].write_text('{"version": "b11655"}')
        self.stalled = directory / "stalled"
        os.mkfifo(self.stalled)
        self.enterContext(mock.patch.dict(os.environ, FAKE_LLAMA_STALLED=str(self.stalled)))
        # The reader's private directories land here, where leftovers show.
        self.private = directory / "private"
        self.private.mkdir()
        self.enterContext(mock.patch.object(tempfile, "tempdir", str(self.private)))
        self.children, popen = [], subprocess.Popen

        def start(*args, **options):
            self.children.append(popen(*args, **options))
            return self.children[-1]

        self.enterContext(mock.patch.object(providers.subprocess, "Popen", start))
        self.enterContext(mock.patch.object(worker.log, "disabled", True))
        self.reader = providers.LlamaReader([sys.executable, fake_llama_server.__file__], *files, threads=1)
        self.addCleanup(self.reader.release)
        self.path = str(directory / "ai.sock")
        self.serving = threading.Thread(target=worker.serve, daemon=True, args=(
            self.enterContext(worker.listening_socket(self.path)), providers.FakeProvider(8)),
            kwargs={"reader": worker.Detector(self.reader)})
        self.serving.start()

    def alive(self):
        return [child.pid for child in self.children if child.poll() is None]

    def server_dies_mid_answer(self):
        self.assertEqual(call(self.path, READ, fake_llama_server.DIE)["error"],
                         {"code": "internal", "message": "JSONDecodeError"})

    def server_does_not_start(self):
        # As when the model does not load; a running server is let go first.
        self.assertEqual(call(self.path, {"op": "release", "what": "detector"}), {"ok": True})
        with mock.patch.dict(os.environ, FAKE_LLAMA_EXIT="1"):
            error = call(self.path, READ, b"jpeg")["error"]
        self.assertEqual((error["code"], error["message"]),
                         ("unavailable", "llama-server exited (1): failed to load the model\n"))

    def caller_hangs_up_while_the_image_is_encoded(self):
        arrived = os.open(self.stalled, os.O_RDONLY | os.O_NONBLOCK)
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.connect(self.path)
                send(conn, READ, fake_llama_server.STALL)
                self.assertTrue(select.select([arrived], [], [], 30)[0], "the reading did not reach the server")
        finally:
            os.close(arrived)
        self.assertTrue(call(self.path, {"op": "info"})["ok"])  # answered once the Worker is done with the reading

    def test_each_failure_is_followed_by_ordinary_work(self):
        def assert_everything_works():
            self.assertEqual(call(self.path, {"op": "info"})["ocrModel"], self.reader.model)
            for _ in range(2):
                reading = call(self.path, READ, b"jpeg")["reading"]
                # One server, with one private directory.
                self.assertEqual([reading["text"]], [f"server {pid}" for pid in self.alive()])
            self.assertEqual(len(os.listdir(self.private)), 1)

        assert_everything_works()
        descriptors = len(os.listdir("/proc/self/fd"))
        for failure in (self.server_dies_mid_answer, self.server_does_not_start,
                        self.caller_hangs_up_while_the_image_is_encoded):
            with self.subTest(failure.__name__):
                failure()
                self.assertEqual((self.alive(), os.listdir(self.private)), ([], []))
                assert_everything_works()
        self.assertEqual(len(os.listdir("/proc/self/fd")), descriptors)
        self.assertEqual(call(self.path, {"op": "release", "what": "all"}), {"ok": True})
        self.serving.join(30)
        self.assertFalse(self.serving.is_alive())
        self.assertEqual((self.alive(), os.listdir(self.private)), ([], []))


if __name__ == "__main__":
    unittest.main()
