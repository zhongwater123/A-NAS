"""Exercise real worker lifetimes and synthetic cgroup, sampling and framing errors."""

import contextlib
import errno
import io
import json
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from eval import worker_memory as memory


class Peak(io.BytesIO):
    """Reset affects only the descriptor that wrote to memory.peak."""

    def __init__(self, reset_supported):
        super().__init__(b"12582912\n")
        self.reset_supported = reset_supported

    def write(self, value):
        if not self.reset_supported:
            raise OSError(errno.EINVAL, "reset unavailable")
        self.truncate(0)
        super().write(b"9437184\n")
        return len(value)


class WorkerMemoryTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.scratch = self.root / "work"
        self.scratch.mkdir()
        self.stat = self.root / "memory.stat"
        self.stat.write_text("anon 2097152\n", encoding="ascii")
        (self.root / "memory.current").write_text("4194304\n", encoding="ascii")
        (self.root / "memory.peak").write_text("12582912\n", encoding="ascii")
        image = self.root / "fixture"
        image.write_bytes(b"synthetic")
        args = ["worker_memory", "--photo", str(image), "--faces-photo", str(image),
                "--", "--fake", "--fake-detector", "--fake-faces", "--fake-animals"]
        self.enterContext(patch.object(sys, "argv", args))
        self.enterContext(patch.object(tempfile, "tempdir", str(self.scratch)))
        self.enterContext(patch.object(memory, "own_cgroup", return_value=str(self.root)))
        self.output = self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def tearDown(self):
        self.assertEqual(list(self.scratch.iterdir()), [])

    @unittest.skipUnless(sys.platform.startswith("linux"), "The evaluator reads Linux /proc")
    def test_cli_reaps_its_real_worker_on_success_and_on_error(self):
        start = subprocess.Popen
        workers = []

        def launch(*args, **kwargs):
            worker = start(*args, **kwargs)
            workers.append(worker)
            return worker

        self.stat.write_text("file 4096\n", encoding="ascii")
        with patch.object(subprocess, "Popen", side_effect=launch):
            memory.main()
            self.assertIn("embed_animals", self.output.getvalue())
            self.assertNotIn("anonymous peak", self.output.getvalue())
            self.assertIsNotNone(workers[0].returncode)
            sys.argv[1:1] = ["--text-photo", "text.jpg"]
            with self.assertRaisesRegex(ValueError, "anon"):
                memory.main()
            self.assertIsNotNone(workers[1].returncode)

    def test_failed_spawn_and_early_exit_leave_no_socket_directory(self):
        with (
            patch.object(subprocess, "Popen", side_effect=FileNotFoundError("no executable")),
            self.assertRaisesRegex(FileNotFoundError, "no executable"),
        ):
            memory.main()
        worker = MagicMock()
        worker.__enter__.return_value = worker
        worker.poll.return_value = 3
        with patch.object(subprocess, "Popen", return_value=worker), self.assertRaisesRegex(SystemExit, "did not start"):
            memory.main()
        worker.terminate.assert_not_called()
        worker.__exit__.assert_called_once()

    def read(self, step, peak):
        def open_stat(path, mode="r", **options):
            if mode == "r":
                return open(path, mode, **options)
            self.assertEqual((Path(path), mode, options.get("buffering")), (self.root / "memory.peak", "r+b", 0))
            if isinstance(peak, OSError):
                raise peak
            return peak

        with patch.object(memory, "open", open_stat, create=True):
            memory.measure_reading(str(self.root), 0, 0, step, "text.jpg")

    def test_peak_open_failure_never_starts_ocr(self):
        step = MagicMock()
        for failure in (FileNotFoundError(), OSError(errno.EROFS, "read-only cgroup")):
            with self.subTest(failure=failure), self.assertRaises(type(failure)):
                self.read(step, failure)
        step.assert_not_called()
        self.assertNotIn("anonymous peak", self.output.getvalue())

    def test_reset_and_old_kernel_fallback_use_actual_samples(self):
        for supported, label, increment in ((True, "the release", 5),
                                            (False, "the start (this kernel cannot reset the peak)", 8)):
            with self.subTest(supported=supported):
                peak = Peak(supported)
                sampled = threading.Event()

                def anonymous(_, sampled=sampled):
                    if threading.current_thread() is threading.main_thread():
                        return 2 << 20
                    sampled.set()
                    return 7 << 20

                def step(*_, sampled=sampled):
                    self.assertTrue(sampled.wait(3))
                    return {"reading": {"text": "hello", "finish": "stop"}}

                with patch.object(memory, "anonymous", anonymous):
                    self.read(step, peak)
                self.assertTrue(peak.closed)
                self.assertIn(f"peak since {label}: {increment} MiB", self.output.getvalue())
                self.assertIn("anonymous peak: 5 MiB", self.output.getvalue())

    def test_no_samples_do_not_claim_a_zero_peak(self):
        def fast_read(*_):
            return {"reading": {"text": "hello", "finish": "stop"}}

        done = threading.Event()
        done.set()
        self.assertIsNone(memory.sample_anonymous(self.root, 1, done))
        with patch.object(memory, "sample_anonymous", return_value=None):
            self.read(fast_read, Peak(True))
        self.assertIn("no samples", self.output.getvalue())
        self.assertNotIn("anonymous peak", self.output.getvalue())

    def test_sampler_error_is_not_a_low_peak(self):
        sampled = threading.Event()

        def anonymous(_):
            if threading.current_thread() is threading.main_thread():
                return 2 << 20
            sampled.set()
            raise PermissionError("memory.stat unavailable")

        with patch.object(memory, "anonymous", anonymous), self.assertRaisesRegex(PermissionError, "memory.stat"):
            self.read(lambda *_: sampled.wait(3), Peak(True))
        self.assertNotIn("anonymous peak", self.output.getvalue())

    def test_interrupt_before_or_during_ocr_closes_peak_and_stops_sampling(self):
        for before in (False, True):
            with self.subTest(before=before):
                peak = Peak(True)
                step = MagicMock(side_effect=KeyboardInterrupt)
                clock = MagicMock(side_effect=KeyboardInterrupt if before else None, return_value=0)
                stopped = threading.Event()

                def watch_stop(_directory, _baseline, done, stopped=stopped):
                    if done.wait(3):
                        stopped.set()

                with (
                    patch.object(memory, "sample_anonymous", watch_stop),
                    patch.object(memory.time, "monotonic", clock),
                    self.assertRaises(KeyboardInterrupt),
                ):
                    self.read(step, peak)
                self.assertTrue(stopped.is_set())
                self.assertTrue(peak.closed)
                self.assertEqual(step.call_count, int(not before))
        self.assertNotIn("anonymous peak", self.output.getvalue())

    def test_complete_split_frame_is_read_and_short_or_oversized_frames_fail(self):
        class Fragmented(io.BytesIO):
            def readinto(self, target):
                return super().readinto(memoryview(target)[:2])

        body = json.dumps({"ok": True}).encode()
        header = struct.pack(">I", len(body))
        with io.BufferedReader(Fragmented(header + body)) as stream:
            self.assertEqual(memory.read_response(stream), {"ok": True})
        for wire, part in ((b"", "header"), (header[:2], "header"), (header + body[:3], "body")):
            with self.subTest(part=part), self.assertRaisesRegex(EOFError, part):
                memory.read_response(io.BytesIO(wire))
        with self.assertRaisesRegex(ValueError, "frame limit"):
            memory.read_response(io.BytesIO(struct.pack(">I", memory.MAX_FRAME + 1)))
