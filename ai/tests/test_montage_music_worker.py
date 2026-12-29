"""The music analysis Worker (ai/anas_montage_music): it reads the two streams
the montage center decodes, answers the eighth version's loudness, and
refuses what is not a song. allin1 itself runs only in the music runtime
(scripts/build-montage-music-runtime.sh); here a stand-in answers for it, and
ai/eval/montage_music_allin1.py compares the real one with the development
machine's structure files.

NumPy is in the AI runtime only: make ai-test skips these, and the runtime's
image runs them (docs/development/ai-development.md). librosa, which computes
the loudness, is in the music runtime only: elsewhere a stand-in answers for
it too, and the test of the loudness itself is skipped."""

import base64
import importlib.util
import io
import json
import os
import socket
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch

RUNTIME = bool(importlib.util.find_spec("numpy"))
LIBROSA = RUNTIME and bool(importlib.util.find_spec("librosa"))

if RUNTIME:
    import numpy as np

    from anas_montage_music import worker


class StandIn:
    identity = "stand-in"

    def load(self):
        return None


def tone(seconds, rate, channels):
    t = np.arange(int(seconds * rate)) / rate
    y = (0.5 * np.sin(2 * np.pi * 440 * t) * np.minimum(1.0, t / 2)).astype(np.float32)
    return np.repeat(y[:, None], channels, axis=1)


@unittest.skipUnless(RUNTIME, "NumPy is in the AI runtime")
class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.found = {"bpm": 120, "beats": [0.5, 1.0], "downbeats": [0.5], "segments": [{"start": 0, "end": 3, "label": "intro"}]}
        original = worker.structure
        self.analysed = 0

        def structure(models, stereo):
            self.analysed += 1
            return {**self.found, "frames": len(stereo)}

        worker.structure = structure
        self.addCleanup(setattr, worker, "structure", original)
        if not LIBROSA:
            self.addCleanup(setattr, worker, "rms_curve", worker.rms_curve)
            worker.rms_curve = lambda y: np.zeros(1 + len(y) // worker.HOP, np.float32)

    def call(self, request, streams, confirm=None):
        """Sends request with a pipe per stream, written while the Worker reads, as the montage center does.

        confirm: True sends the frame that says the streams are whole once they are written, False hangs up instead;
        the answer is then None."""
        ours, theirs = socket.socketpair()
        pipes = [os.pipe() for _ in streams]
        writers = [threading.Thread(target=self.write, args=(w, data), daemon=True) for (_, w), data in zip(pipes, streams, strict=True)]
        body = json.dumps(request).encode()
        socket.send_fds(ours, [struct.pack(">I", len(body)) + body], [r for r, _ in pipes])
        for r, _ in pipes:
            os.close(r)
        for w in writers:
            w.start()
        server = threading.Thread(target=worker.handle, args=(StandIn(), theirs), daemon=True)
        server.start()
        if confirm is not None:
            for w in writers:
                w.join()
            if confirm:
                frame = json.dumps({"streams": "complete"}).encode()
                ours.sendall(struct.pack(">I", len(frame)) + frame)
            else:
                ours.shutdown(socket.SHUT_WR)
                server.join()
                theirs.close()
                left = ours.recv(4)
                ours.close()
                self.assertEqual(left, b"")
                return None
        (length,) = struct.unpack(">I", ours.recv(4))
        data = b""
        while len(data) < length:
            data += ours.recv(length - len(data))
        server.join()
        ours.close()
        theirs.close()
        return json.loads(data)

    @staticmethod
    def write(fd, data):
        try:
            os.write(fd, data) if len(data) < 65536 else [os.write(fd, data[i:i + 65536]) for i in range(0, len(data), 65536)]
        except BrokenPipeError:
            pass
        finally:
            os.close(fd)

    def streams(self):
        return [{"name": "stereo", "channels": 2, "rate": 44100}, {"name": "mono", "channels": 1, "rate": 22050}]

    def test_streams_are_analysed_once_they_are_confirmed_whole(self):
        stereo, mono = tone(3, 44100, 2), tone(3, 22050, 1)
        request = {"op": "analyze", "confirm": True, "streams": self.streams()}
        answer = self.call(request, [stereo.tobytes(), mono.tobytes()], confirm=True)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(self.analysed, 1)
        # The decoding broke off: the pipes end as they would after a whole
        # song, the caller hangs up, and nothing is analysed or answered.
        self.assertIsNone(self.call(request, [stereo.tobytes(), mono.tobytes()[:22050 * 4 * 2]], confirm=False))
        self.assertEqual(self.analysed, 1)
        # What is no song is refused without waiting to be confirmed.
        answer = self.call(request, [b"", mono.tobytes()])
        self.assertEqual(answer["error"]["code"], "invalid_input")

    def test_assembling_pcm_preserves_exact_writable_channels_and_checks_bounded_blocks(self):
        stereo = tone(7, worker.STEREO_RATE, 2).astype("<f4")
        stereo[:, 1] *= -0.25
        stereo[-1, 1] = -0.0
        mono = tone(7, worker.MONO_RATE, 1).astype("<f4")
        request = {"op": "analyze", "confirm": True, "streams": self.streams()}

        def loudness(samples):
            self.assertTrue(samples.flags.writeable)
            np.testing.assert_array_equal(samples.view("<u4"), mono[:, 0].view("<u4"))
            return np.array([0.25], "<f4")

        original_structure, original_read = worker.structure, worker.read_stream
        checked = []

        def read_stream(*args, **kwargs):
            # NumPy's isfinite is every library's: count it only while a stream is read.
            with patch.object(worker.np, "isfinite", wraps=np.isfinite) as finite:
                samples = original_read(*args, **kwargs)
            checked.extend(call.args[0].nbytes for call in finite.call_args_list)
            return samples

        def structure(models, samples):
            self.assertTrue(samples.flags.writeable)
            np.testing.assert_array_equal(samples.view("<u4"), stereo.view("<u4"))
            return original_structure(models, samples)

        with (
            patch.object(worker, "rms_curve", loudness),
            patch.object(worker, "structure", structure),
            patch.object(worker, "read_stream", read_stream),
        ):
            answer = self.call(request, [stereo.tobytes(), mono.tobytes()], confirm=True)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(answer["frames"], len(stereo))
        self.assertEqual(base64.b64decode(answer["loudness"]), struct.pack("<f", 0.25))
        # Every sample is checked, and no check makes a mask of a whole stream: the
        # stereo alone is over 2 MiB.
        self.assertEqual(sum(checked), stereo.nbytes + mono.nbytes)
        self.assertLessEqual(max(checked), 1 << 20)

    def test_read_stream_keeps_boundaries_and_checks_the_tail(self):
        exact = tone(2, 100, 2).astype("<f4").tobytes()

        class Fragments(io.FileIO):
            def read(self, size):
                return super().read(min(7, size))

        def open_fragments(fd, mode, *, buffering):
            return Fragments(fd, mode, closefd=True)

        def read(data, seconds=2, rate=100, fragmented=False):
            with tempfile.TemporaryFile("w+b") as f:
                f.write(data)
                f.seek(0)
                if fragmented:
                    with patch.object(worker.os, "fdopen", open_fragments):
                        return worker.read_stream(f.fileno(), 2, seconds=seconds, rate=rate)
                return worker.read_stream(f.fileno(), 2, seconds=seconds, rate=rate)

        # Short reads may break floats and stereo frames. The writable backing
        # survives the duplicated stream and original tempfile both closing.
        samples = read(exact, fragmented=True)
        self.assertEqual(samples.tobytes(), exact)
        samples[-1, -1] = -0.0
        self.assertEqual(samples.tobytes()[-4:], struct.pack("<f", -0.0))

        nonfinite = struct.pack("<f", float("nan"))
        # Keep error precedence: too long, then malformed frame, then
        # too short; only a well-framed stream of legal duration is scanned.
        with self.assertRaisesRegex(worker.Refused, "longer than"):
            read(nonfinite + exact[4:] + b"x")
        with self.assertRaisesRegex(worker.Refused, "not whole float32 frames"):
            read(nonfinite + exact[4:-4])
        with self.assertRaisesRegex(worker.Refused, "holds no song"):
            read(nonfinite + exact[4: 99 * 2 * 4])
        self.assertEqual(len(read(exact[: 100 * 2 * 4])), 100)

        with self.assertRaisesRegex(worker.Refused, "samples that are not numbers"):
            # The nonfinite sample is after the first megabyte.
            read(bytes(2 << 20) + struct.pack("<ff", 0.0, float("inf")), seconds=8, rate=44100)

    @unittest.skipUnless(LIBROSA, "librosa is in the music runtime")
    def test_a_song_is_analysed_with_the_eighth_versions_loudness(self):
        stereo, mono = tone(3, 44100, 2), tone(3, 22050, 1)
        answer = self.call({"op": "analyze", "streams": self.streams()}, [stereo.tobytes(), mono.tobytes()])
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(answer["frames"], len(stereo))
        self.assertEqual(answer["model"], "stand-in")
        loudness = np.frombuffer(base64.b64decode(answer["loudness"]), "<f4")
        # The eighth version's own formula (adapters/music.py, rms_curve).
        y = mono[:, 0]
        padded = np.pad(y, 1024)
        n = 1 + (len(padded) - 2048) // 512
        expected = np.array([np.sqrt(np.mean(padded[k * 512:k * 512 + 2048] ** 2)) for k in range(n)], np.float32)
        np.testing.assert_allclose(loudness, expected, rtol=1e-5)
        self.assertEqual(len(loudness), 1 + len(y) // 512)

    def test_what_is_not_a_song_is_invalid_input(self):
        stereo, mono = tone(3, 44100, 2), tone(3, 22050, 1)
        cases = {
            "nothing": ([b"", mono.tobytes()], self.streams()),
            "a broken frame": ([stereo.tobytes()[:-4], mono.tobytes()], self.streams()),
            "other rates": ([stereo.tobytes(), mono.tobytes()], [{**s, "rate": 48000} for s in self.streams()]),
            "not numbers": ([np.full_like(stereo, np.nan).tobytes(), mono.tobytes()], self.streams()),
        }
        for name, (data, streams) in cases.items():
            with self.subTest(name):
                answer = self.call({"op": "analyze", "streams": streams}, data)
                self.assertFalse(answer["ok"])
                self.assertEqual(answer["error"]["code"], "invalid_input")

    def test_a_song_longer_than_the_montage_center_takes_is_refused(self):
        with self.assertRaises(worker.Refused):
            r, w = os.pipe()
            threading.Thread(target=self.write, args=(w, tone(3, 100, 2).tobytes()), daemon=True).start()
            try:
                worker.read_stream(r, 2, seconds=2, rate=100)
            finally:
                os.close(r)

    def test_the_manifest_digests_are_checked(self):
        folder = tempfile.mkdtemp()
        with open(os.path.join(folder, "a.pth"), "wb") as f:
            f.write(b"weights")
        manifest = os.path.join(folder, "m.json")
        with open(manifest, "w") as f:
            json.dump({"parts": [{"file": "a.pth", "sha256": "0" * 64}]}, f)
        with self.assertRaises(RuntimeError):
            worker.checked_files(manifest, folder)
        with open(manifest, "w") as f:
            json.dump({"file": "a.pth", "sha256": worker.digest(os.path.join(folder, "a.pth"))}, f)
        self.assertEqual(list(worker.checked_files(manifest, folder)[1]), ["a.pth"])


if __name__ == "__main__":
    unittest.main()
