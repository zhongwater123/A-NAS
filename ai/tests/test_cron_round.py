"""A round of scheduled tasks stops the gateway it started, and only once the due jobs have run.

cron_round.py runs inside the assistant's sandbox with Hermes's own modules; here they, the
clock and the processes are stand-ins, so the round's decisions can be driven: a hand-over that
shows late, a stop Hermes refuses, a gateway that is somebody else's, a task asked to run now.
"""

import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.test_companion_mcp import ASSISTANT, execute

JOB, SECOND, THIRD = "a1b2c3d4e5f6", "1a2b3c4d5e6f", "0123456789ab"
PAST, FUTURE = "2020-01-01T00:00:00+00:00", "2999-01-01T00:00:00+00:00"
CLOCK = datetime(2026, 12, 11, tzinfo=UTC)
WHOLE_ROUND = ["gateway run --quiet", "cron tick", "gateway stop"]


def at(seconds):
    return CLOCK + timedelta(seconds=seconds)


class World:
    """Hermes as the round sees it, on a clock that moves only when the round sleeps or waits.

    runs are the rows of its ledger, each (job, begin, end, slot) in seconds after the tick: the slot
    is the instant the run was scheduled for, None for one asked for by hand, and a row without an end
    is the summary of a slot that was missed. As the pinned gateway does, this one writes a due job's
    next slot into the store before the job's row. It also plays the gateway's process.
    """

    def __init__(self, jobs, *runs, foreign=False):
        self.now, self.ticked, self.returncode = 0.0, None, None
        self.jobs = [{"id": job, "next_run_at": PAST, **fields} for job, fields in jobs.items()]
        self.runs, self.foreign, self.ready_at = runs, foreign, 3.0
        self.calls, self.triggered, self.stopping = [], [], False
        # How the next calls of a Hermes command go: refused, ignored (a success that did nothing) or hung.
        self.fails = {}
        # What the member does to the store 2 s after the tick.
        self.edit = lambda jobs: None

    def since(self):
        return self.now - self.ticked if self.ticked is not None else -1

    def advance(self):
        for job in self.jobs:
            if job["next_run_at"] and datetime.fromisoformat(job["next_run_at"]).replace(tzinfo=UTC) <= at(self.now):
                job["next_run_at"] = FUTURE

    # --- what cron_round imports from Hermes
    def load_jobs(self):
        if self.since() >= 1:
            self.advance()
        jobs = [dict(job) for job in self.jobs]
        if self.since() >= 2:
            self.edit(jobs)
        return jobs

    def latest_executions(self, ids):
        since, rows = self.since(), {}
        for job, begin, end, slot in self.runs:
            if self.ticked is not None and job in ids and begin <= since:
                status = "missed" if end is None else "running" if since < end else "completed"
                claimed = at(self.ticked + begin).isoformat()
                rows[job] = {"scheduled_instant": slot, "claimed_at": claimed, "status": status}
        return rows

    def live_executions(self, ids):
        return {job: row for job, row in self.latest_executions(ids).items() if row["status"] == "running"}

    def trigger_job(self, name):
        """Hermes's "run on the next tick": the job is due now, whatever it was waiting for."""
        self.triggered.append(name)
        if name == THIRD:
            raise ValueError("Cannot run: the job is completed (terminal).")
        for job in self.jobs:
            if job["id"] == name:
                job["next_run_at"] = job["manual_run_at"] = at(self.now).isoformat()
                queued = dict(job)
                if self.foreign:
                    self.advance()  # A gateway that already runs writes the next slot before the round looks again.
                return queued
        return None

    def discover(self, _home, timeout):
        ready = self.foreign or ("gateway run --quiet" in self.calls and self.now >= self.ready_at)
        return SimpleNamespace(state="ready" if ready else "absent", reason_code=None)

    # --- processes and the clock
    def popen(self, command):
        self.calls.append(" ".join(command[1:]))
        self.advance()
        return self

    def run(self, command, check, timeout):
        name = " ".join(command[1:])
        self.calls.append(name)
        fails = self.fails.get(name)
        how = fails.pop(0) if fails else "works"
        if how == "hung":
            self.now += timeout
            raise subprocess.TimeoutExpired(command, timeout)
        if how == "works" and name == "cron tick":
            self.ticked = self.now
        elif how == "works":
            self.stopping, self.stopped_at = True, self.now
        return SimpleNamespace(returncode=1 if how == "refused" else 0)

    def sleep(self, seconds):
        self.now += seconds

    def poll(self):
        return self.returncode

    def wait(self, timeout):
        if not self.stopping:
            self.now += timeout
            raise subprocess.TimeoutExpired("hermes", timeout)
        self.returncode = 0

    def terminate(self):
        self.calls.append("SIGTERM")
        self.stopping = True


class CronRoundTests(unittest.TestCase):
    def load(self, world, *asked):
        """cron_round in this world, with these files in its directory of tasks asked to run now."""
        with patch.dict(sys.modules, {
            "cron.executions": SimpleNamespace(
                live_executions=world.live_executions, latest_executions=world.latest_executions),
            "cron.jobs": SimpleNamespace(load_jobs=world.load_jobs, trigger_job=world.trigger_job),
            "cron.occurrences": SimpleNamespace(
                scheduled_instant=lambda value: datetime.fromisoformat(value).astimezone(UTC).isoformat()),
            "hermes_cli.gateway_runtime": SimpleNamespace(discover_gateway_endpoint=world.discover),
            "hermes_constants": SimpleNamespace(get_hermes_home=lambda: Path("/var/lib/hermes-home")),
        }):
            module = execute(ASSISTANT / "cron_round.py")
        module.datetime = SimpleNamespace(now=lambda _tz: at(world.now), fromisoformat=datetime.fromisoformat)
        module.time = SimpleNamespace(monotonic=lambda: world.now, sleep=world.sleep)
        module.subprocess = SimpleNamespace(run=world.run, Popen=world.popen, TimeoutExpired=subprocess.TimeoutExpired)
        module.say = lambda _text: None
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()), "runs")
        module.RUNS = str(directory)
        if asked:  # The directory is there only for a round somebody asked for.
            directory.mkdir()
            for name in asked:
                (directory / name).touch()
        return module

    def assertStoppedAfter(self, world, over, quiet):
        """The gateway was stopped once nothing had been live for the quiet time after over, and soon then."""
        waited = world.stopped_at - world.ticked
        self.assertGreaterEqual(waited, over - 1 + quiet)
        self.assertLessEqual(waited, over + quiet + 2)

    def test_the_gateway_is_stopped_once_every_due_job_was_taken_up_and_ended(self):
        never = 90  # The hand-over's limit, for a job nothing says was taken up.
        soon, recurring = at(2).isoformat(), {"schedule": {"kind": "interval"}}
        for name, fields, runs, over in (
            ("not due", {"next_run_at": FUTURE}, [], 2),
            ("over for good", {"next_run_at": None}, [], 2),
            ("disabled", {"enabled": False}, [], 2),
            ("paused", {"state": "paused"}, [], 2),
            ("taken up late, its date in local time", {"next_run_at": "2020-01-01T08:00:00+08:00"},
             [(40, 50, PAST)], 50),
            ("due while the gateway starts", {"next_run_at": soon}, [(40, 50, soon)], 50),
            ("run for another slot first", {}, [(1, 2, "2019-12-31T00:00:00+00:00"), (15, 17, PAST)], 17),
            ("run before this round", {}, [(-7, -6, PAST), (15, 17, PAST)], 17),
            ("run by hand before it was asked for again", {"next_run_at": soon, "manual_run_at": soon},
             [(-2, -1, None), (15, 17, None)], 17),
            # Hermes writes "missed" for a slot it skips for good, and for one it still has to dispatch.
            ("missed for good", recurring, [(1, None, PAST)], 2),
            ("missed and dispatched after all",
             {**recurring, "next_run_at": FUTURE, "pending_slot": {"scheduled_at": "2020-01-01T08:00:00+08:00"}},
             [(1, None, PAST), (12, 16, PAST)], 16),
            ("never taken up", {}, [], never),
            ("an old date without a zone, which no receipt can name", {"next_run_at": "2020-01-01T00:00:00"},
             [(1, 2, None)], never),
        ):
            with self.subTest(name):
                # The first job's run begins and ends between two looks at the ledger.
                world = World({JOB: {}, SECOND: fields}, (JOB, 1.1, 1.2, PAST), *((SECOND, *run) for run in runs))
                module = self.load(world)
                self.assertEqual(module.main(), 0)
                self.assertEqual(world.calls, WHOLE_ROUND)
                self.assertStoppedAfter(world, over, module.QUIET)

    def test_a_job_paused_or_deleted_meanwhile_is_not_waited_for(self):
        for edit in (lambda jobs: jobs[1].update(state="paused"), lambda jobs: jobs.pop()):
            world = World({JOB: {}, SECOND: {}}, (JOB, 1, 2, PAST))
            world.edit = edit
            module = self.load(world)
            self.assertEqual(module.main(), 0)
            self.assertStoppedAfter(world, 2, module.QUIET)

    def test_a_task_asked_to_run_now_is_queued_and_run_to_its_end(self):
        world = World({JOB: {"next_run_at": FUTURE}}, (JOB, 1, 12, None))
        # A one-off that already ran and a job that is not the member's come first and stop nothing. The rest are no ids.
        module = self.load(world, JOB, THIRD, SECOND, "not-a-job", "A1B2C3D4E5F6", f"{JOB}.bak")
        self.assertEqual(module.main(), 0)
        self.assertEqual(world.triggered, [THIRD, SECOND, JOB])
        self.assertEqual(world.calls, WHOLE_ROUND)
        self.assertStoppedAfter(world, 12, module.QUIET)

    def test_a_gateway_that_is_not_the_rounds_is_used_and_left_running(self):
        for fails, status in (({}, 0), ({"cron tick": ["refused"]}, 1)):
            with self.subTest(fails=fails):
                world = World({JOB: {}, SECOND: {"next_run_at": FUTURE}},
                              (JOB, 1, 2, PAST), (SECOND, 12, 14, None), foreign=True)
                world.fails = fails
                self.assertEqual(self.load(world, SECOND).main(), status)
                self.assertEqual(world.calls, ["cron tick"])
                if status == 0:
                    self.assertGreaterEqual(world.since(), 14)

    def test_a_stop_hermes_refuses_is_asked_again_once_nothing_runs(self):
        world = World({JOB: {}}, (JOB, 1, 5, PAST), (JOB, 11, 30, PAST))
        world.fails = {"gateway stop": ["refused"]}
        module = self.load(world)
        self.assertEqual(module.main(), 0)
        self.assertEqual(world.calls, [*WHOLE_ROUND, "gateway stop"])
        self.assertStoppedAfter(world, 30, module.QUIET)

    def test_a_round_that_goes_wrong_fails_and_leaves_no_gateway(self):
        thrice = ["gateway stop"] * 3
        for name, fails, calls in (
            ("a tick that hangs", {"cron tick": ["hung"]}, WHOLE_ROUND),
            ("a tick Hermes refuses", {"cron tick": ["refused"]}, WHOLE_ROUND),
            ("stops that did nothing", {"gateway stop": ["ignored"] * 3},
             [*WHOLE_ROUND[:2], *thrice, "gateway stop --yes"]),
            ("stops that hang", {"gateway stop": ["hung"] * 3}, [*WHOLE_ROUND[:2], *thrice, "gateway stop --yes"]),
            # Not left running for the unit's hour, and not killed without a chance to end.
            ("no stop that works", {"gateway stop": ["hung"] * 3, "gateway stop --yes": ["hung"]},
             [*WHOLE_ROUND[:2], *thrice, "gateway stop --yes", "SIGTERM"]),
        ):
            with self.subTest(name):
                world = World({JOB: {}}, (JOB, 1, 5, PAST))
                world.fails = fails
                self.assertEqual(self.load(world).main(), 1)
                self.assertEqual(world.calls, calls)
                self.assertEqual(world.returncode, 0)

    def test_a_round_ends_when_its_time_is_up_though_a_task_still_runs(self):
        world = World({JOB: {}}, (JOB, 1, 9999, PAST))
        self.assertEqual(self.load(world).main(), 1)
        self.assertEqual(world.calls, [*WHOLE_ROUND[:2], "gateway stop --yes"])
        # Before the hour after which its unit is ended, with the gateway's stop cut short.
        self.assertAlmostEqual(world.stopped_at, 55 * 60, delta=2)

    def test_a_gateway_that_does_not_come_up_fails_the_round_before_the_tick(self):
        for returncode, calls in ((1, ["gateway run --quiet"]), (None, ["gateway run --quiet", "SIGTERM"])):
            with self.subTest(returncode=returncode):
                world = World({JOB: {}})
                world.returncode, world.ready_at = returncode, float("inf")
                with self.assertRaises(SystemExit) as raised:
                    self.load(world).main()
                self.assertIn("before it was ready" if returncode else "after 180 s", str(raised.exception))
                self.assertEqual(world.calls, calls)


if __name__ == "__main__":
    unittest.main()
