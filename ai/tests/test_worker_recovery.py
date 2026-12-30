"""One Worker goes on after every way a background request can end badly, in any order (standard library only).

The single failures have their own tests; here they meet in one Worker whose
text reader runs a real child process, the stand-in llama-server.
"""

import contextlib
import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

from anas_ai import protocol, providers, worker
from tests import fake_llama_server
from tests.test_worker import call

READ = {"op": protocol.OP_READ_TEXT, "kind": "text"}
DETECT = {"op": protocol.OP_DETECT_OBJECTS}


class Detector(providers.FakeDetector):
    """The fake detector, whose runtime does not load while broken is set."""

    broken = False

    def run_options(self):
        if self.broken:
            raise OSError("the runtime's library does not load")
        return super().run_options()


class WorkerRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.record = os.path.join(self.directory, "request.json")
        self.enterContext(mock.patch.dict(os.environ, FAKE_LLAMA_RECORD=self.record))
        # The reader's private directories land here, where leftovers show.
        self.private = os.path.join(self.directory, "t")
        os.mkdir(self.private)
        self.enterContext(mock.patch.object(tempfile, "tempdir", self.private))
        self.children = []
        popen = subprocess.Popen

        def start_child(*args, **kwargs):
            child = popen(*args, **kwargs)
            self.children.append(child)
            return child

        self.enterContext(mock.patch.object(providers.subprocess, "Popen", start_child))
        self.detector, self.reader = Detector(), self.llama_reader()
        self.addCleanup(self.reader.release)
        self.path = os.path.join(self.directory, "ai.sock")
        self.listener = self.enterContext(worker.listening_socket(self.path))
        self.serving = threading.Thread(
            target=worker.serve, args=(self.listener, providers.FakeProvider(8)),
            kwargs={"detector": worker.Detector(self.detector), "reader": worker.Detector(self.reader)}, daemon=True)
        self.serving.start()

    def llama_reader(self):
        files = []
        for name in ("model", "mmproj"):
            path, content = os.path.join(self.directory, name + ".gguf"), name.encode()
            with open(path, "wb") as file:
                file.write(content)
            with open(path + ".json", "w", encoding="utf-8") as file:
                json.dump({"name": name, "sizeBytes": len(content), "memoryBytes": 1,
                           "sha256": hashlib.sha256(content).hexdigest()}, file)
            files += [path, path + ".json"]
        runtime = os.path.join(self.directory, "llama.json")
        with open(runtime, "w", encoding="utf-8") as file:
            json.dump({"version": "b11655"}, file)
        return providers.LlamaReader([sys.executable, fake_llama_server.__file__], *files, runtime, threads=1)

    @contextlib.contextmanager
    def image(self, content):
        with tempfile.TemporaryFile() as file:
            file.write(content)
            file.seek(0)
            yield file

    def ask(self, request, content=b"jpeg"):
        with self.image(content) as image:
            return call(self.path, request, image, timeout=20)

    def hang_up(self, content, when=lambda: None):
        """Sends a reading and closes the connection once when returns."""
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn, self.image(content) as image:
            conn.connect(self.path)
            payload = json.dumps(READ).encode()
            socket.send_fds(conn, [struct.pack(">I", len(payload)) + payload], [image.fileno()])
            when()

    def assert_error(self, response, code, message):
        self.assertEqual(response["error"]["code"], code, response)
        self.assertIn(message, response["error"]["message"])

    # The failures, each of which leaves the Worker's children as they should be.

    def answer_breaks_off(self):
        self.assert_error(self.ask(READ, fake_llama_server.CUT), protocol.CODE_INTERNAL, "JSONDecodeError")
        self.assertEqual(self.alive(), [])

    def server_dies_mid_answer(self):
        self.assert_error(self.ask(READ, fake_llama_server.DIE), protocol.CODE_INTERNAL, "JSONDecodeError")
        self.assertEqual(self.alive(), [])

    def server_does_not_start(self):
        # As when the model does not load; a running server is let go first.
        self.assertEqual(call(self.path, {"op": "release", "what": "detector"}), {"ok": True})
        with mock.patch.dict(os.environ, FAKE_LLAMA_EXIT="1"):
            self.assert_error(self.ask(READ), protocol.CODE_UNAVAILABLE, "failed to load the model")
        self.assertEqual(self.alive(), [])

    def cancelled_while_reading(self):
        with open(self.record, "w", encoding="utf-8"):
            pass

        def server_has_it():
            deadline = time.monotonic() + 20
            while not os.path.getsize(self.record):
                self.assertLess(time.monotonic(), deadline, "the reading did not reach the server")
                time.sleep(0.01)

        self.hang_up(fake_llama_server.STALL, when=server_has_it)
        self.assertTrue(call(self.path, {"op": "info"})["ok"])  # waits for the Worker to be done with it
        self.assertEqual(self.alive(), [])

    def cancelled_before_its_turn(self):
        before = len(self.children), self.alive()
        # Another request holds the Worker until the caller has gone.
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as first:
            first.connect(self.path)
            self.hang_up(b"jpeg")
        self.assertTrue(call(self.path, {"op": "info"})["ok"])
        self.assertEqual((len(self.children), self.alive()), before)

    def input_cannot_be_read(self):
        before = self.alive()
        # A directory opens, but reading it fails.
        directory = os.open(self.directory, os.O_RDONLY)
        try:
            for request in (READ, DETECT):
                unreadable = mock.Mock(fileno=lambda: directory)
                self.assert_error(call(self.path, request, unreadable), protocol.CODE_INTERNAL, "IsADirectoryError")
        finally:
            os.close(directory)
        self.assertEqual(self.alive(), before)

    def runtime_does_not_load(self):
        before = self.alive()
        self.detector.broken = True
        self.assert_error(self.ask(DETECT), protocol.CODE_UNAVAILABLE, "OSError")
        self.detector.broken = False
        self.assertEqual(self.alive(), before)

    FAILURES = (answer_breaks_off, server_dies_mid_answer, server_does_not_start, cancelled_while_reading,
                cancelled_before_its_turn, input_cannot_be_read, runtime_does_not_load)

    def alive(self):
        return [child.pid for child in self.children if child.poll() is None]

    def assert_everything_works(self):
        self.assertTrue(self.serving.is_alive())
        self.assertEqual(call(self.path, {"op": "info"})["ocrModel"], self.reader.model)
        self.assertTrue(call(self.path, {"op": "embed_query", "text": "海边的猫"})["ok"])
        self.assertTrue(self.ask(DETECT)["ok"])
        self.assertEqual(self.ask(READ)["reading"]["text"], "第一行\n第二行")
        # One server, with one private directory.
        self.assertEqual(self.alive(), [self.reader._process.pid])
        self.assertEqual(os.listdir(self.private), [os.path.basename(self.reader._directory)])

    def test_each_failure_is_followed_by_ordinary_work(self):
        self.assert_everything_works()
        descriptors = len(os.listdir("/proc/self/fd"))
        for failure in self.FAILURES:
            with self.subTest(failure.__name__):
                failure(self)
                self.assert_everything_works()
        self.assertEqual(len(os.listdir("/proc/self/fd")), descriptors)

    def test_failures_follow_each_other_in_either_order(self):
        for order in (self.FAILURES, self.FAILURES[::-1]):
            with self.subTest(first=order[0].__name__):
                for failure in order:
                    failure(self)
                self.assert_everything_works()
        self.assertEqual(call(self.path, {"op": "release", "what": "all"}), {"ok": True})
        self.serving.join(10)
        self.assertFalse(self.serving.is_alive())
        self.assertEqual((self.alive(), os.listdir(self.private)), ([], []))
