"""The music analysis Worker (ai/anas_montage_music): it reads the two streams the montage center decodes, answers the
eighth version's loudness, and refuses what is not a song. allin1 itself runs only in the music runtime
(scripts/build-montage-music-runtime.sh); here a stand-in answers for it, and ai/eval/montage_music_allin1.py compares
the real one with the development machine's structure files.

NumPy is in the AI runtime. librosa, which computes the loudness, is in the music runtime only: the test of the loudness
itself is skipped elsewhere, and a stand-in answers for it in the others."""

import base64
import contextlib
import importlib.util
import json
import os
import socket
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_montage_worker import received, send

RUNTIME = bool(importlib.util.find_spec("numpy"))
LIBROSA = RUNTIME and bool(importlib.util.find_spec("librosa"))

if RUNTIME:
    import numpy as np

    from anas_montage_music import worker

MODELS = SimpleNamespace(identity="stand-in", load=lambda: None)
STREAMS = [{"name": "stereo", "channels": 2, "rate": 44100}, {"name": "mono", "channels": 1, "rate": 22050}]
FOUND = {"bpm": 120, "beats": [0.5, 1.0], "downbeats": [0.5], "segments": [{"start": 0, "end": 3, "label": "intro"}]}


def samples(seconds, rate, channels):
    return np.random.default_rng(1).uniform(-1, 1, (int(seconds * rate), channels)).astype("<f4")


@unittest.skipUnless(RUNTIME, "NumPy is in the AI runtime")
class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.stereo, self.mono = samples(2, 44100, 2), samples(2, 22050, 1)
        self.heard, self.found = [], FOUND

        def structure(_models, stereo):
            self.heard.append(stereo)
            if isinstance(self.found, Exception):
                raise self.found
            return self.found

        def rms_curve(mono):
            self.heard.append(mono)
            return np.array([0.25, 0.5])

        self.enterContext(patch.multiple(worker, structure=structure, rms_curve=rms_curve))

    def call(self, request, streams=(), confirm=None):
        """The answer to a request whose streams are written one after the other while the Worker reads, as the montage
        center does. Then confirm says that they are whole (True) or hangs up (False)."""
        ours, theirs = socket.socketpair()
        pipes = [os.pipe() for _ in streams]

        def write():
            for (_, w), data in zip(pipes, streams, strict=True):
                with contextlib.suppress(BrokenPipeError), os.fdopen(w, "wb") as out:
                    out.write(data.tobytes())
            if confirm:
                send(ours, {"streams": "complete"})
            elif confirm is False:
                ours.shutdown(socket.SHUT_WR)

        with ours, theirs:
            send(ours, request, [r for r, _ in pipes])
            writer = threading.Thread(target=write)
            writer.start()
            worker.handle(MODELS, theirs)
            writer.join()
            theirs.close()
            return received(ours)

    def test_a_song_is_analysed_once_its_streams_are_confirmed_whole(self):
        request = {"op": "analyze", "confirm": True, "streams": STREAMS}
        answer = self.call(request, [self.stereo, self.mono], confirm=True)
        self.assertGreaterEqual(answer.pop("seconds"), 0)
        loudness = base64.b64encode(struct.pack("<2f", 0.25, 0.5)).decode()
        self.assertEqual(answer, {"ok": True, "model": "stand-in", **FOUND, "loudness": loudness})
        for heard, sent in zip(self.heard, (self.mono[:, 0], self.stereo), strict=True):
            np.testing.assert_array_equal(heard, sent, strict=True)
            self.assertTrue(heard.flags.writeable)
        # The decoding broke off: the pipes end as they would after a whole song, and the caller hangs up.
        self.heard.clear()
        with self.assertLogs(worker.log):
            self.assertIsNone(self.call(request, [self.stereo, self.mono[:30000]], confirm=False))
        self.assertEqual(self.heard, [])

    def test_what_cannot_be_analysed_is_told_apart_from_a_failure(self):
        analyze = {"op": "analyze", "streams": STREAMS}
        whole = [self.stereo, self.mono]
        for name, request, streams, found, error in (
            # Refused without waiting for the streams to be confirmed.
            ("no samples", {**analyze, "confirm": True}, [self.stereo[:0], self.mono], FOUND, "invalid_input"),
            ("other rates", {**analyze, "streams": [{**s, "rate": 48000} for s in STREAMS]}, whole, FOUND, "invalid_input"),
            ("one stream", analyze, whole[:1], FOUND, "invalid_input"),
            ("no beat in it", analyze, whole, {**FOUND, "beats": []}, "invalid_input"),
            ("an unknown operation", {"op": "sing"}, [], FOUND, "invalid_input"),
            ("a failure", analyze, whole, RuntimeError("broken"), "internal"),
        ):
            with self.subTest(name), self.assertLogs(worker.log) if error == "internal" else contextlib.nullcontext():
                self.found = found
                answer = self.call(request, streams)
                self.assertEqual((answer["ok"], answer["error"]["code"]), (False, error))

    def test_a_stream_is_a_song_of_whole_finite_samples(self):
        def read(data, rate=100):
            with tempfile.TemporaryFile() as f:
                f.write(data)
                f.seek(0)
                return worker.read_stream(f.fileno(), 2, seconds=2, rate=rate)

        song = samples(3, 100, 2).tobytes()
        for seconds in (1, 2):
            self.assertEqual(read(song[:800 * seconds]).tobytes(), song[:800 * seconds])
        infinite = samples(2, 100_000, 2)
        infinite[-1, 1] = np.inf  # past the first megabyte
        for name, data, rate in (("longer than the limit", song[:1608], 100), ("shorter than a second", song[:792], 100),
                                 ("a broken frame", song[:1596], 100), ("not numbers", infinite.tobytes(), 100_000)):
            with self.subTest(name), self.assertRaises(worker.Refused):
                read(data, rate)

    def test_the_worker_leaves_when_no_song_comes(self):
        path = os.path.join(self.enterContext(tempfile.TemporaryDirectory()), "music.sock")
        Path(path).touch()  # what a Worker that was killed leaves
        with worker.listening_socket(path) as listener, socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.connect(path)
            send(conn, {"op": "info"})
            worker.serve(listener, MODELS, idle_seconds=0.01)
            self.assertEqual(received(conn), {"ok": True, "model": "stand-in"})


@unittest.skipUnless(RUNTIME, "NumPy is in the AI runtime")
class ModelsTest(unittest.TestCase):
    @unittest.skipUnless(LIBROSA, "librosa is in the music runtime")
    def test_the_loudness_is_the_eighth_versions(self):
        y = samples(3, 22050, 1)[:, 0]
        # Its own formula (adapters/music.py, rms_curve).
        padded = np.pad(y, 1024)
        expected = np.array([np.sqrt(np.mean(padded[k:k + 2048] ** 2)) for k in range(0, len(y) + 1, 512)], np.float32)
        np.testing.assert_allclose(worker.rms_curve(y), expected, rtol=1e-5)

    def test_the_models_files_are_the_manifests(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (folder / "a.pth").write_bytes(b"weights")
        digest = "9a129038d9a00aed0cf6a7ea059ca50a813449061ab87848cf1a13eafdf33b2c"
        for manifest in ({"file": "a.pth", "sha256": digest}, {"sha256": "all", "parts": [{"file": "a.pth", "sha256": digest}]}):
            with self.subTest(manifest):
                (folder / "m.json").write_text(json.dumps(manifest))
                self.assertEqual(worker.checked_files(folder / "m.json", folder), (manifest, {"a.pth": folder / "a.pth"}))
                (folder / "m.json").write_text(json.dumps(manifest).replace(digest, "0" * 64))
                with self.assertRaises(RuntimeError):
                    worker.checked_files(folder / "m.json", folder)


if __name__ == "__main__":
    unittest.main()
