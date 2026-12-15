"""Offline coverage of the memory evaluator's actual CLI and worker-exit paths."""

import contextlib
import errno
import io
import json
import struct
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from eval import worker_memory


class Peak(io.StringIO):
    """Models a peak reset applying only on the descriptor that reset it."""

    def __init__(self, timeline, fail_reset=False):
        super().__init__("12582912\n")
        self.timeline = timeline
        self.fail_reset = fail_reset
        self.reset = False

    def write(self, value):
        self.timeline.append("reset")
        if self.fail_reset:
            raise OSError(errno.EINVAL, "reset unavailable")
        super().seek(0)
        super().truncate()
        super().write("9437184\n")
        self.reset = True
        return len(value)


class WorkerMemoryTest(unittest.TestCase):
    def run_cli(self, *, startup=True, worker_exit=None, failure=None, text=False,
                readonly=False, missing_peak=False, fail_reset=False, fail_sample=False, spawn_failure=False, wire=None, eof=None):
        worker = MagicMock(pid=123)
        worker.__enter__.return_value = worker
        worker.poll.return_value = worker_exit
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory()))
        timeline = []
        peak = Peak(timeline, fail_reset)
        output = io.StringIO()
        opened = []
        called = []
        sampled = threading.Event()
        anon_calls = 0
        clock_calls = 0
        real_call = worker_memory.call
        conn = MagicMock()
        conn.__enter__.return_value = conn
        if wire is not None:
            conn.recv.side_effect = wire

        class SampleStop(threading.Event):
            def wait(self, timeout=None):
                # Bound the clock-interrupt test even if a future regression
                # forgets to signal the sampler before waiting for it.
                return super().wait(timeout) or failure == "clock"

        class Sampler(ThreadPoolExecutor):
            def submit(self, fn, *args, **kwargs):
                timeline.append("submit")
                return super().submit(fn, *args, **kwargs)

        stop = SampleStop()

        def monotonic():
            nonlocal clock_calls
            clock_calls += 1
            if failure == "clock" and clock_calls == 2:
                raise KeyboardInterrupt
            return time.monotonic()

        def popen(args, **_):
            path = Path(args[args.index("--socket") + 1])
            self.assertTrue(path.is_relative_to(scratch))
            if spawn_failure:
                raise FileNotFoundError("fake Worker launch failed")
            if startup:
                path.touch()
            return worker

        def call(_path, request, image):
            op = request["op"]
            called.append((op, image))
            if op == failure:
                if op == "read_text":
                    raise KeyboardInterrupt
                return {"ok": False, "error": "test input failed"}
            if op == "read_text" and wire is not None:
                with patch.object(worker_memory.socket, "socket", return_value=conn):
                    return real_call(_path, request)
            if op == "read_text" and fail_sample:
                self.assertTrue(sampled.wait(3), "waiting for the synthetic memory read")
            return {"ok": True, "boxes": [], "reading": {"text": "hello", "finish": "stop"}}

        def anonymous(directory):
            self.assertEqual(directory, "/synthetic/cgroup")
            nonlocal anon_calls
            anon_calls += 1
            if fail_sample and anon_calls > 2:
                sampled.set()
                raise PermissionError("memory.stat became unavailable")
            return 2 << 20

        def peak_open(path, mode="r", **_):
            self.assertEqual(path, "/synthetic/cgroup/memory.peak")
            timeline.append("open")
            opened.append(mode)
            if missing_peak:
                raise FileNotFoundError("memory.peak unavailable")
            if readonly and "+" in mode:
                raise OSError(errno.EROFS, "read-only cgroup")
            return peak

        argv = ["worker_memory", "--photo", "pet.jpg", "--faces-photo", "group.jpg"]
        if text:
            argv.extend(["--text-photo", "text.jpg"])
        argv.extend(["--", "--fake"])
        expected = (
            SystemExit if not startup or failure == "embed_image" else
            KeyboardInterrupt if failure in {"read_text", "clock"} else
            FileNotFoundError if missing_peak or spawn_failure else
            EOFError if eof is not None else
            OSError if readonly or fail_sample else None
        )
        with (
            patch.object(sys, "argv", argv),
            patch.object(tempfile, "tempdir", str(scratch)),
            patch.object(worker_memory.subprocess, "Popen", side_effect=popen),
            patch.object(worker_memory, "call", side_effect=call),
            patch.object(worker_memory, "resident", return_value=(1 << 20, 3 << 20)),
            patch.object(worker_memory, "own_cgroup", return_value="/synthetic/cgroup"),
            patch.object(worker_memory, "cgroup", side_effect=lambda _, name: (4 if name == "current" else 12) << 20),
            patch.object(worker_memory, "ThreadPoolExecutor", Sampler, create=True),
            patch.object(worker_memory, "anonymous", side_effect=anonymous),
            patch.object(worker_memory, "threading", SimpleNamespace(Event=lambda: stop, Thread=threading.Thread)),
            patch.object(worker_memory, "time", SimpleNamespace(monotonic=monotonic, sleep=time.sleep)),
            patch.object(worker_memory, "open", side_effect=peak_open, create=True),
            contextlib.redirect_stdout(output),
        ):
            if expected is None:
                worker_memory.main()
            else:
                with self.assertRaises(expected) as raised:
                    worker_memory.main()
                if failure == "embed_image":
                    self.assertIn("test input failed", str(raised.exception))
                if spawn_failure:
                    self.assertEqual(str(raised.exception), "fake Worker launch failed")
                if eof is not None:
                    self.assertIn(eof, str(raised.exception))
                if readonly:
                    self.assertEqual(raised.exception.errno, errno.EROFS)
                if fail_sample:
                    self.assertEqual(str(raised.exception), "memory.stat became unavailable")
        if not spawn_failure and worker_exit is None:
            worker.terminate.assert_called_once()
        else:
            worker.terminate.assert_not_called()
        if spawn_failure:
            worker.wait.assert_not_called()
        else:
            worker.wait.assert_called_once()
        self.assertEqual(list(scratch.iterdir()), [])
        if failure in {"read_text", "clock"} or wire is not None:
            self.assertTrue(stop.is_set(), "sampler was not told to stop")
        if text:
            self.assertEqual(timeline, ["open"] if readonly or missing_peak else ["open", "submit", "reset"])
        return output.getvalue(), opened, called, peak

    def test_readonly_cgroup_reports_the_error_without_starting_ocr(self):
        out, opened, calls, _ = self.run_cli(text=True, readonly=True)
        self.assertEqual(opened, ["r+"])
        self.assertEqual(calls[-1], ("release", None))
        self.assertNotIn("anonymous peak", out)

    def test_descriptor_local_reset_and_old_kernel_fallback(self):
        for fail_reset, label, increment in [(False, "the release", 5),
                                             (True, "the start (this kernel cannot reset the peak)", 8)]:
            with self.subTest(fail_reset=fail_reset):
                out, opened, _, peak = self.run_cli(text=True, fail_reset=fail_reset)
                self.assertEqual(opened, ["r+"])
                self.assertEqual(peak.reset, not fail_reset)
                self.assertTrue(peak.closed)
                self.assertIn(f"peak since {label}: {increment} MiB", out)

    def test_ordinary_run_without_ocr_does_not_reset_peak(self):
        out, opened, calls, _ = self.run_cli()
        self.assertEqual(opened, [])
        self.assertNotIn("anonymous peak", out)
        self.assertEqual(calls[-1], ("embed_animals", "pet.jpg"))

    def test_failure_before_ocr_terminates_and_reaps_worker(self):
        _, _, calls, _ = self.run_cli(failure="embed_image")
        self.assertEqual(calls, [("info", None), ("embed_image", "pet.jpg")])

    def test_already_exited_worker_is_reaped(self):
        out, _, calls, _ = self.run_cli(startup=False, worker_exit=3)
        self.assertEqual(calls, [])
        self.assertEqual(out, "")

    def test_failed_spawn_removes_its_temporary_directory(self):
        out, opened, calls, _ = self.run_cli(spawn_failure=True)
        self.assertEqual((out, opened, calls), ("", [], []))

    def test_unreadable_peak_never_starts_ocr(self):
        out, opened, calls, _ = self.run_cli(text=True, missing_peak=True)
        self.assertEqual(opened, ["r+"])
        self.assertEqual(calls[-1], ("release", None))
        self.assertNotIn("anonymous peak", out)

    def test_interrupted_ocr_releases_sampler_and_worker(self):
        out, _, calls, peak = self.run_cli(text=True, failure="read_text")
        self.assertEqual(calls[-1], ("read_text", "text.jpg"))
        self.assertTrue(peak.closed)
        self.assertNotIn("anonymous peak", out)

    def test_interrupt_between_submission_and_reading_also_stops_sampler(self):
        out, _, calls, peak = self.run_cli(text=True, failure="clock")
        self.assertEqual(calls[-1], ("release", None))
        self.assertTrue(peak.closed)
        self.assertNotIn("anonymous peak", out)

    def test_anonymous_sampler_failure_cannot_report_a_low_peak_as_success(self):
        out, _, _, peak = self.run_cli(text=True, fail_sample=True)
        self.assertTrue(peak.closed)
        self.assertNotIn("anonymous peak", out)

    def test_worker_disconnect_before_complete_ocr_response_releases_sampler(self):
        for wire, expected in (
            ([b""], "response header"),
            ([b"\x00\x00", b""], "response header"),
            ([struct.pack(">I", 5), b"{", b""], "response body"),
        ):
            with self.subTest(wire=wire):
                out, _, calls, peak = self.run_cli(text=True, wire=wire, eof=expected)
                self.assertEqual(calls[-1], ("read_text", "text.jpg"))
                self.assertTrue(peak.closed)
                self.assertNotIn("anonymous peak", out)

    def test_complete_split_ocr_response_still_reports_memory(self):
        body = json.dumps({"ok": True, "reading": {"text": "hello", "finish": "stop"}}).encode()
        head = struct.pack(">I", len(body))
        out, _, _, peak = self.run_cli(text=True, wire=[head[:2], head[2:], body[:3], body[3:]])
        self.assertTrue(peak.closed)
        self.assertIn("5 characters", out)
        self.assertIn("anonymous peak", out)
