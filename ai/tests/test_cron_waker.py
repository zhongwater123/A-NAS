"""The root scheduler must survive member-controlled job files."""

import contextlib
import importlib.util
import io
import json
import os
import signal
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "cron-waker.py"
SPEC = importlib.util.spec_from_file_location("cron_waker", SOURCE)
waker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(waker)


class JobFileTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.previous_data = waker.DATA
        self.addCleanup(setattr, waker, "DATA", self.previous_data)
        waker.DATA = self.temporary.name
        self.path = Path(waker.DATA) / "alice/hermes/cron/jobs.json"
        self.path.parent.mkdir(parents=True)
        self.now = datetime(2026, 10, 27, tzinfo=UTC)

    def test_fifo_does_not_block(self):
        os.mkfifo(self.path)
        script = (
            "import importlib.util, sys; from datetime import UTC, datetime; "
            "s=importlib.util.spec_from_file_location('waker', sys.argv[1]); "
            "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
            "m.DATA=sys.argv[2]; assert m.due('alice', datetime.now(UTC)) == []"
        )
        try:
            result = subprocess.run(
                [sys.executable, "-c", script, str(SOURCE), waker.DATA],
                capture_output=True, text=True, timeout=2, check=False,
            )
        except subprocess.TimeoutExpired:
            self.fail("a member's FIFO blocked the account loop")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_directory_is_rejected(self):
        self.path.mkdir()
        self.assertFalse(waker.due("alice", self.now))

    def test_oversized_and_malformed_documents_are_rejected(self):
        for document in (b" " * (waker.LIMIT + 1), b"{", b"[]", b"[" * 100000 + b"0" + b"]" * 100000):
            with self.subTest(size=len(document)):
                self.path.write_bytes(document)
                self.assertFalse(waker.due("alice", self.now))

    def test_symlink_is_rejected(self):
        target = self.path.with_name("other.json")
        target.write_text('{"jobs":[{"next_run_at":"2026-10-26T00:00:00Z"}]}')
        self.path.symlink_to(target)
        self.assertFalse(waker.due("alice", self.now))

    def test_only_enabled_due_jobs_trigger_a_wake(self):
        for fields, expected in (
            ('"next_run_at":"2026-10-26T00:00:00Z"', True),
            ('"next_run_at":"2026-10-28T00:00:00Z"', False),
            ('"next_run_at":"2026-10-26T00:00:00Z","enabled":false', False),
            ('"next_run_at":"2026-10-26T00:00:00Z","state":"paused"', False),
        ):
            with self.subTest(fields=fields):
                self.path.write_text('{"jobs":[{' + fields + '}]}')
                self.assertEqual(bool(waker.due("alice", self.now)), expected)

    def test_a_due_job_is_marked_by_the_instant_it_is_due_for(self):
        def marks(*jobs):
            self.path.write_text(json.dumps({"jobs": list(jobs)}))
            return waker.due("alice", self.now)

        first = {"id": "a1", "next_run_at": "2026-10-26T00:00:00Z"}
        other = {"id": "b2", "next_run_at": "2026-10-26T00:00:00Z"}
        self.assertEqual(marks(first), marks(dict(first, last_status="error")))
        self.assertNotEqual(marks(first), marks(dict(first, next_run_at="2026-10-26T00:01:00Z")))
        self.assertNotEqual(marks(first), marks(other))
        self.assertEqual(len(marks(first, other)), 2)
        many = [{"id": f"job{n}", "next_run_at": "2026-10-26T00:00:00Z"} for n in range(waker.MARKS + 50)]
        self.assertEqual(len(marks(*many)), waker.MARKS)


class WakeTests(unittest.TestCase):
    def setUp(self):
        # Root's notes on the rounds it started go to a directory of the test's own.
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        state = patch.object(waker, "STATE", temporary.name)
        state.start()
        self.addCleanup(state.stop)
        # And nobody asked to run a task now, unless a test says so.
        self.runs = Path(temporary.name) / "runs"
        runs = patch.object(waker, "RUNS", str(self.runs))
        runs.start()
        self.addCleanup(runs.stop)

    def test_activity_is_verified_over_the_host_agents_unix_socket(self):
        for status, name, expected in ((200, "alice", True), (200, "bob", False), (401, "alice", False), (404, "alice", None), (503, "alice", None)):
            with self.subTest(status=status, name=name), tempfile.TemporaryDirectory() as root:
                requests = []

                class Handler(BaseHTTPRequestHandler):
                    def do_POST(self, request_log=requests, response_status=status, response_name=name):
                        request_log.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                        self.send_response(response_status)
                        self.end_headers()
                        self.wfile.write(json.dumps({"username": response_name}).encode())

                    def log_message(self, *_):
                        pass

                path = str(Path(root) / "host.sock")
                with socketserver.UnixStreamServer(path, Handler) as server:
                    thread = threading.Thread(target=server.serve_forever, daemon=True)
                    thread.start()
                    try:
                        with patch.object(waker, "HOST_SOCKET", path), patch.object(waker.pwd, "getpwnam") as account:
                            account.return_value.pw_uid = 20100
                            if expected is None:
                                with self.assertRaises(RuntimeError):
                                    waker.active_account("alice")
                            else:
                                self.assertEqual(waker.active_account("alice"), expected)
                        self.assertEqual(requests, [("/v1/accounts/resolve-uid", {"uid": 20100})])
                    finally:
                        server.shutdown()
                        thread.join()

    def test_disabled_account_is_never_started(self):
        with patch.object(waker, "due", return_value=["a"]), \
             patch.object(waker, "running", return_value=False), \
             patch.object(waker, "active_account", return_value=False), \
             patch.object(waker.subprocess, "run") as run:
            waker.wake("alice")
        run.assert_not_called()
        self.assertEqual(os.listdir(waker.STATE), [])

    def test_active_check_precedes_start(self):
        order = []
        with patch.object(waker, "due", return_value=["a"]), \
             patch.object(waker, "running", return_value=False), \
             patch.object(waker, "active_account", side_effect=lambda _: order.append("check") or True), \
             patch.object(waker.subprocess, "run", side_effect=lambda *a, **k: order.append("start")) as run:
            waker.wake("alice")
        self.assertEqual(order, ["check", "start"])
        self.assertEqual(run.call_args.args[0], ["/usr/bin/systemctl", "start", "--no-block", "anas-assistant-cron@alice.service"])

    def starts(self, marks, at):
        """Whether a look at the member's store at second `at`, with these jobs due, starts a round."""
        with patch.object(waker, "due", return_value=marks), \
             patch.object(waker, "running", return_value=False), \
             patch.object(waker, "active_account", return_value=True), \
             patch.object(waker.time, "time", return_value=1_000_000.0 + at), \
             patch.object(waker.subprocess, "run") as run:
            waker.wake("alice")
        return run.called

    def test_a_round_that_moved_no_due_job_holds_the_next_one_back_longer_each_time(self):
        self.assertTrue(self.starts(["a"], 0))
        self.assertFalse(self.starts(["a"], waker.HOLD - 1))
        self.assertTrue(self.starts(["a"], waker.HOLD))
        # The second round moved it no more than the first: twice as long now.
        self.assertFalse(self.starts(["a"], waker.HOLD + 2 * waker.HOLD - 1))
        self.assertTrue(self.starts(["a"], waker.HOLD + 2 * waker.HOLD))

    def test_the_hold_never_exceeds_its_limit(self):
        at = 0
        for _ in range(12):
            self.assertTrue(self.starts(["a"], at))
            at += waker.HOLD_MAX
        self.assertFalse(self.starts(["a"], at - 1))
        self.assertTrue(self.starts(["a"], at))

    def test_a_job_that_is_newly_due_or_moved_starts_a_round_at_once(self):
        self.assertTrue(self.starts(["a"], 0))
        # Another job came due beside the one that did not move.
        self.assertTrue(self.starts(["a", "b"], 30))
        # The round ran b; a is still there and is held again.
        self.assertFalse(self.starts(["a"], 60))
        # a ran and is due for its next instant: another mark.
        self.assertTrue(self.starts(["a-next"], 90))
        self.assertTrue(self.starts(["a-next-again"], 120))

    def test_a_clock_that_went_back_or_damaged_notes_hold_nothing(self):
        self.assertTrue(self.starts(["a"], 0))
        self.assertTrue(self.starts(["a"], -3600))
        Path(waker.STATE, "alice").write_text("{")
        self.assertTrue(self.starts(["a"], -3599))

    def test_a_task_asked_to_run_now_starts_a_round_with_nothing_due(self):
        self.assertFalse(self.starts([], 0))
        (self.runs / "alice").mkdir(parents=True)
        self.assertFalse(self.starts([], 1))
        (self.runs / "alice" / "a1b2c3d4e5f6").touch()
        self.assertTrue(self.starts([], 2))
        # Another member's request is not hers.
        (self.runs / "alice" / "a1b2c3d4e5f6").unlink()
        (self.runs / "bob").mkdir()
        (self.runs / "bob" / "a1b2c3d4e5f6").touch()
        self.assertFalse(self.starts([], 3))

    def test_a_task_asked_to_run_now_is_not_held_back_by_jobs_that_did_not_move(self):
        self.assertTrue(self.starts(["a"], 0))
        self.assertFalse(self.starts(["a"], 30))
        (self.runs / "alice").mkdir(parents=True)
        (self.runs / "alice" / "a1b2c3d4e5f6").touch()
        self.assertTrue(self.starts(["a"], 31))

    def test_a_round_under_way_is_seen_as_running(self):
        # A oneshot round is activating for as long as it runs and never active, so the unit's
        # state is read, not the exit status of is-active.
        for state, expected in [
            ("activating", True), ("deactivating", True), ("active", True), ("reloading", True),
            ("inactive", False), ("failed", False), ("", False),
        ]:
            with self.subTest(state=state):
                shown = f"ActiveState={state}\nInvocationID=0123abcd\n" if state else ""
                done = subprocess.CompletedProcess([], 0, stdout=shown, stderr="")
                with patch.object(waker.subprocess, "run", return_value=done) as run:
                    self.assertEqual(waker.running("anas-assistant-cron@alice.service"), expected)
                    self.assertEqual(waker.unit_state("anas-assistant-cron@alice.service"), (expected, "0123abcd" if state else ""))
                self.assertEqual(run.call_args.args[0], ["/usr/bin/systemctl", "show", "-p", "ActiveState", "-p", "InvocationID",
                                                         "anas-assistant-cron@alice.service"])

    def test_nothing_is_started_or_noted_while_a_round_runs(self):
        (self.runs / "alice").mkdir(parents=True)
        (self.runs / "alice" / "a1b2c3d4e5f6").touch()
        with patch.object(waker, "due", return_value=["a"]), \
             patch.object(waker, "running", return_value=True), \
             patch.object(waker, "active_account", return_value=True) as active, \
             patch.object(waker.subprocess, "run") as run:
            waker.wake("alice")
        run.assert_not_called()
        active.assert_not_called()
        # The round's own note stands: the request waits for the next round,
        # and the jobs that are due keep the wait they had.
        self.assertEqual(os.listdir(waker.STATE), ["runs"])

    def test_a_round_starts_even_when_it_cannot_be_noted(self):
        blocked = Path(waker.STATE) / "a-file"
        blocked.write_text("")
        with patch.object(waker, "STATE", str(blocked)):
            self.assertTrue(self.starts(["a"], 0))
            self.assertTrue(self.starts(["a"], 1))

    def test_failed_fork_does_not_skip_the_next_member(self):
        with patch.object(waker, "accounts", return_value=["alice", "bob"]), patch.object(
            waker.multiprocessing, "get_context"
        ) as context, contextlib.redirect_stderr(io.StringIO()) as said:
            worker = context.return_value.Process.return_value
            worker.start.side_effect = [BlockingIOError(), None]
            worker.is_alive.return_value = False
            worker.exitcode = 0
            waker.run_cycle()
        self.assertIn("skipped alice: BlockingIOError", said.getvalue())
        self.assertEqual(context.return_value.Process.call_args.kwargs["args"], ("bob",))
        worker.join.assert_called_once_with(waker.ACCOUNT_TIMEOUT)
        self.assertEqual(worker.close.call_count, 2)

    def test_one_members_failure_hang_or_death_does_not_skip_the_next(self):
        looked = Path(waker.STATE) / "looked"

        def wake(account):
            if account == "fails":
                raise RuntimeError("bad job")
            if account == "hangs":
                time.sleep(60)
            if account == "dies":
                os.kill(os.getpid(), signal.SIGKILL)
            looked.write_text(f"{account} {os.getpid()}")

        said = io.StringIO()
        with patch.object(waker, "accounts", return_value=["fails", "hangs", "dies", "bob"]), \
             patch.object(waker, "wake", wake), patch.object(waker, "ACCOUNT_TIMEOUT", 0.5), \
             contextlib.redirect_stderr(said):
            waker.run_cycle()
        account, process = looked.read_text().split()
        self.assertEqual(account, "bob")
        self.assertNotEqual(int(process), os.getpid(), "a member was looked at in the waker's own process")
        self.assertEqual([line for line in said.getvalue().splitlines() if "bob" in line], [])
        for skipped in ("hangs", "dies"):
            self.assertIn(f"skipped {skipped}: exit code -9", said.getvalue())


if __name__ == "__main__":
    unittest.main()
