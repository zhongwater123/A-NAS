"""The root scheduler must survive member-controlled job files."""

import contextlib
import io
import json
import os
import signal
import subprocess
import tempfile
import time
import unittest
import warnings
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

from tests.assistant_scripts import ASSISTANT, Service, execute

waker = execute(ASSISTANT / "cron-waker.py")
NOW = datetime(2026, 10, 27, tzinfo=UTC)
DUE = {"id": "a1", "next_run_at": "2026-10-26T00:00:00Z"}
START = ["/usr/bin/systemctl", "start", "--no-block", "anas-assistant-cron@alice.service"]


class JobFileTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(waker, "DATA", self.enterContext(tempfile.TemporaryDirectory())))
        self.path = self.store("alice")

    def store(self, account):
        path = Path(waker.DATA, account, "hermes/cron/jobs.json")
        path.parent.mkdir(parents=True)
        return path

    def marks(self, *jobs):
        self.path.write_text(json.dumps({"jobs": jobs}))
        return waker.due("alice", NOW)

    def test_only_enabled_due_jobs_are_marked(self):
        for fields, expected in (
            ({}, 1),
            ({"next_run_at": "2026-10-27T08:00:00+08:00"}, 1),
            ({"next_run_at": "2026-10-26T00:00:00"}, 1),
            ({"next_run_at": "2026-10-27T00:00:01Z"}, 0),
            ({"next_run_at": None}, 0),
            ({"enabled": False}, 0),
            ({"state": "paused"}, 0),
        ):
            with self.subTest(fields=fields):
                self.assertEqual(len(self.marks({**DUE, **fields})), expected)
        # What is no job, or a job without a date, does not hide the others.
        self.assertEqual(len(self.marks("job", {"id": "b2", "next_run_at": None}, DUE)), 1)

    def test_a_due_job_is_marked_by_the_instant_it_is_due_for(self):
        self.assertEqual(self.marks(DUE), self.marks({**DUE, "last_status": "error"}))
        self.assertNotEqual(self.marks(DUE), self.marks({**DUE, "next_run_at": "2026-10-26T00:01:00Z"}))
        self.assertNotEqual(self.marks(DUE), self.marks({**DUE, "id": "b2"}))
        self.assertEqual(len(self.marks(*({**DUE, "id": n} for n in range(waker.MARKS + 1)))), waker.MARKS)

    def test_a_store_that_is_no_ordinary_file_of_jobs_has_none_due(self):
        jobs = json.dumps({"jobs": [DUE]}).encode()
        self.path.write_bytes(jobs.ljust(waker.LIMIT))
        self.assertEqual(len(waker.due("alice", NOW)), 1)
        for document in (jobs.ljust(waker.LIMIT + 1), b"{", b"[]", b'{"jobs": 1}', b"[" * 100000 + b"]" * 100000):
            with self.subTest(document=document[:20], size=len(document)):
                self.path.write_bytes(document)
                self.assertEqual(waker.due("alice", NOW), [])
        # A FIFO without a writer blocks who opens it, unless asked not to: the alarm would end that.
        before = signal.signal(signal.SIGALRM, lambda *_: self.fail("a member's FIFO blocked the look"))
        self.addCleanup(signal.signal, signal.SIGALRM, before)
        self.addCleanup(signal.alarm, 0)
        signal.alarm(5)
        self.path.write_bytes(jobs)
        for account, make in (("fifo", os.mkfifo), ("folder", os.mkdir),
                              ("link", lambda path: os.symlink(self.path, path))):
            with self.subTest(account=account):
                make(self.store(account))
                self.assertEqual(waker.due(account, NOW), [])


class WakeTests(unittest.TestCase):
    def setUp(self):
        # Root's notes on the rounds it started, and the tasks members asked to run now.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(waker, "STATE", str(root / "state")))
        self.enterContext(patch.object(waker, "RUNS", str(root / "runs")))
        self.request = root / "runs/alice/a1b2c3d4e5f6"

    def starts(self, marks, at=0, running=False, active=True):
        """Whether a look at alice's store at second at, with these jobs due, starts a round."""
        with patch.object(waker, "due", return_value=marks), \
             patch.object(waker, "running", return_value=running), \
             patch.object(waker, "active_account", return_value=active), \
             patch.object(waker.time, "time", return_value=1_000_000.0 + at), \
             patch.object(waker.subprocess, "run") as run, contextlib.redirect_stdout(io.StringIO()):
            waker.wake("alice")
        self.assertIn([call.args[0] for call in run.call_args_list], ([], [START]))
        return run.called

    def test_no_round_starts_for_a_disabled_account_or_while_one_runs(self):
        self.request.parent.mkdir(parents=True)
        self.request.touch()
        self.assertFalse(self.starts(["a"], active=False))
        self.assertFalse(self.starts(["a"], running=True))
        # Nor is one noted: the jobs keep the wait they had, and the request waits for the next round.
        self.assertFalse(os.path.exists(waker.STATE))
        self.assertTrue(self.request.exists())

    def test_a_round_that_moved_no_due_job_holds_the_next_one_back(self):
        hold, most = waker.HOLD, waker.HOLD_MAX
        for name, looks in (
            ("longer each time", [(0, ["a"], True), (hold - 1, ["a"], False), (hold, ["a"], True),
                                  (3 * hold - 1, ["a"], False), (3 * hold, ["a"], True)]),
            ("up to a limit", [*((n * most, ["a"], True) for n in range(12)),
                               (12 * most - 1, ["a"], False), (12 * most, ["a"], True)]),
            # b comes due beside a and runs; a, still there, is held again until it is due for another instant.
            ("but not a job newly due or moved", [(0, ["a"], True), (30, ["a", "b"], True), (60, ["a"], False),
                                                  (90, ["a-next"], True), (120, ["a-next-again"], True)]),
            ("nor after the clock went back", [(0, ["a"], True), (-3600, ["a"], True)]),
        ):
            with self.subTest(name):
                Path(waker.STATE, "alice").unlink(missing_ok=True)
                self.assertEqual([(at, marks, self.starts(marks, at)) for at, marks, _ in looks], looks)

    def test_notes_that_cannot_be_read_or_written_hold_nothing(self):
        self.assertTrue(self.starts(["a"]))
        Path(waker.STATE, "alice").write_text("{")
        self.assertTrue(self.starts(["a"], 1))
        blocked = Path(waker.STATE, "a-file")
        blocked.touch()
        with patch.object(waker, "STATE", str(blocked)), contextlib.redirect_stderr(io.StringIO()):
            self.assertTrue(self.starts(["a"], 2))
            self.assertTrue(self.starts(["a"], 3))

    def test_a_task_asked_to_run_now_starts_a_round_at_once(self):
        # Another member's request is not hers.
        (self.request.parents[1] / "bob").mkdir(parents=True)
        (self.request.parents[1] / "bob" / self.request.name).touch()
        self.request.parent.mkdir()
        self.assertFalse(self.starts([]))
        self.assertTrue(self.starts(["a"]))
        self.assertFalse(self.starts(["a"], 1))
        self.request.touch()
        self.assertTrue(self.starts([], 2))
        # Nor do the jobs that did not move hold it back.
        self.assertTrue(self.starts(["a"], 3))

    def test_a_round_under_way_is_seen_as_running(self):
        # A oneshot round is activating for as long as it runs and never active, so the unit's
        # state is read, not the exit status of is-active.
        for state, expected in (("activating", True), ("deactivating", True), ("active", True), ("reloading", True),
                                ("inactive", False), ("failed", False)):
            done = subprocess.CompletedProcess([], 0, stdout=f"ActiveState={state}\nInvocationID=0123abcd\n", stderr="")
            with self.subTest(state=state), patch.object(waker.subprocess, "run", return_value=done) as run:
                self.assertEqual(waker.unit_state(START[-1]), (expected, "0123abcd"))
                self.assertEqual(waker.running(START[-1]), expected)
                self.assertEqual(run.call_args.args[0], [
                    "/usr/bin/systemctl", "show", "-p", "ActiveState", "-p", "InvocationID", START[-1]])

    def test_activity_is_verified_over_the_host_agents_unix_socket(self):
        for uid, status, name, expected in (
            (20100, 200, "alice", True), (29999, 200, "alice", True), (20100, 200, "bob", False),
            (20100, 401, "alice", False), (20100, 404, "alice", None), (20100, 503, "alice", None),
            # No member's: not even asked about.
            (20099, 200, "alice", False), (30000, 200, "alice", False),
        ):
            with self.subTest(uid=uid, status=status, name=name), patch.object(waker.pwd, "getpwnam") as account:
                account.return_value.pw_uid = uid
                host_agent = Service(self, waker, "HOST_SOCKET")
                host_agent.serve(status, {"username": name})
                if expected is None:
                    with self.assertRaises(RuntimeError):
                        waker.active_account("alice")
                else:
                    self.assertEqual(waker.active_account("alice"), expected)
                asked = [("/v1/accounts/resolve-uid", {"uid": uid})] if 20100 <= uid <= 29999 else []
                self.assertEqual(host_agent.received, asked)

    def test_one_members_failure_hang_or_death_does_not_skip_the_next(self):
        tokens = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("a-fails.env", "b-hangs.env", "c-dies.env", "d-no-process.env", "zoe.env",
                     "zoe.txt", "No Account.env"):
            (tokens / name).touch()
        looked, process = tokens / "looked", waker.multiprocessing.get_context("fork").Process
        start = process.start

        def wake(account):
            if account == "a-fails":
                raise RuntimeError("bad job")
            if account == "b-hangs":
                time.sleep(60)
            if account == "c-dies":
                os.kill(os.getpid(), signal.SIGKILL)
            looked.write_text(f"{account} {os.getpid()}")

        def start_unless_full(worker):
            if worker._args == ("d-no-process",):
                raise BlockingIOError
            start(worker)

        with patch.object(waker, "TOKENS", str(tokens)), patch.object(waker, "wake", wake), \
             patch.object(process, "start", start_unless_full), patch.object(waker, "ACCOUNT_TIMEOUT", 0.5), \
             contextlib.redirect_stderr(io.StringIO()) as said, warnings.catch_warnings():
            # Python warns of a fork beside threads, which other tests may have left; the waker itself has none.
            warnings.simplefilter("ignore", DeprecationWarning)
            waker.run_cycle()
        account, pid = looked.read_text().split()
        self.assertEqual(account, "zoe")
        self.assertNotEqual(int(pid), os.getpid(), "a member was looked at in the waker's own process")
        self.assertEqual(said.getvalue().splitlines(), [
            "skipped b-hangs: exit code -9", "skipped c-dies: exit code -9", "skipped d-no-process: BlockingIOError"])


if __name__ == "__main__":
    unittest.main()
