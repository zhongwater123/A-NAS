"""A round of scheduled tasks stops the gateway it started, and only once the due jobs have run.

cron_round.py runs inside the assistant's sandbox with Hermes's own modules; here they, the
clock and the processes are stand-ins, so the round's decisions can be driven: a hand-over that
shows late, a stop Hermes refuses, a gateway that is somebody else's, a task asked to run now.
"""

import importlib.util
import subprocess
import sys
import tempfile
import types
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "assistant" / "cron_round.py"
PAST = "2020-01-01T00:00:00+00:00"
JOB = "a1b2c3d4e5f6"
SECOND = "ffeeddccbbaa"
FUTURE = "2999-01-01T00:00:00+00:00"
CLOCK = datetime(2026, 12, 11, tzinfo=UTC)


class _Found:
    def __init__(self, state):
        self.state, self.reason_code = state, None


class _Gateway:
    """The gateway process the round starts."""

    def __init__(self, world):
        self.world, self.returncode, self.signals = world, None, []

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        if self.returncode is None:
            if not self.world.ends_when_stopped or not self.world.stop_asked:
                self.world.now += timeout or 0
                raise subprocess.TimeoutExpired("hermes", timeout)
            self.returncode = 0
        return self.returncode

    def terminate(self):
        self.signals.append("terminate")
        self.returncode = -15

    def kill(self):
        self.signals.append("kill")
        self.returncode = -9


class _World:
    """Hermes as the round sees it, on a clock that only moves when the round sleeps or waits."""

    def __init__(self, due=True, live=(), foreign=False, ready_after=3.0):
        self.now = 0.0
        self.jobs = [{"id": JOB, "next_run_at": PAST if due else FUTURE, "last_run_at": None}]
        # live: the spans, in seconds after the tick, in which a run of the job is live.
        self.live, self.foreign, self.ready_after = list(live), foreign, ready_after
        self.ticked, self.calls, self.gateway = None, [], None
        self.stop_answers, self.stop_asked, self.ends_when_stopped = [], False, True
        self.exits_early = False
        # hangs: the Hermes commands that never return; the round ends them after their time.
        self.hangs = set()
        # triggered: the jobs queued to run now; finished: the ones Hermes refuses to queue.
        self.triggered, self.finished = [], set()

    # --- what cron_round imports from Hermes
    def load_jobs(self):
        if self.ticked is not None and self.live and self.now - self.ticked >= self.live[-1][1]:
            self.jobs[0]["last_run_at"] = "ran"
        return [dict(job) for job in self.jobs]

    def live_executions(self, _ids):
        if self.ticked is None:
            return {}
        since = self.now - self.ticked
        return {JOB: {}} if any(begin <= since < end for begin, end in self.live) else {}

    def latest_executions(self, ids):
        if not self.live or self.ticked is None or JOB not in ids:
            return {}
        since = self.now - self.ticked
        started = [(begin, end) for begin, end in self.live if begin <= since]
        if not started:
            return {}
        begin, end = started[-1]
        return {
            JOB: {
                "scheduled_instant": None if self.jobs[0].get("manual_run_at") else PAST,
                "claimed_at": (CLOCK + timedelta(seconds=self.ticked + begin)).isoformat(),
                "status": "running" if since < end else "completed",
            }
        }

    def trigger_job(self, job):
        """Hermes's "run on the next tick": the job is due now, whatever it was waiting for."""
        self.triggered.append(job)
        if job in self.finished:
            raise ValueError(f"Cannot run: job '{job}' is completed (terminal).")
        if job != self.jobs[0]["id"]:
            return None
        self.jobs[0]["next_run_at"] = (CLOCK + timedelta(seconds=self.now)).isoformat()
        self.jobs[0]["manual_run_at"] = self.jobs[0]["next_run_at"]
        return dict(self.jobs[0])

    def discover(self, _home, timeout=2.0):
        if self.foreign:
            return _Found("ready")
        started = self.gateway is not None and not self.exits_early
        return _Found("ready" if started and self.now >= self.ready_after else "absent")

    # --- processes and the clock
    def popen(self, command):
        self.calls.append((" ".join(command[1:]), self.now))
        self.gateway = _Gateway(self)
        if self.exits_early:
            self.gateway.returncode = 1
        return self.gateway

    def run(self, command, check=False, timeout=None):
        name = " ".join(command[1:])
        self.calls.append((name, self.now))
        if name in self.hangs:
            self.now += timeout
            raise subprocess.TimeoutExpired(command, timeout)
        code = 0
        if name == "cron tick":
            self.ticked = self.now
        elif name == "gateway stop":
            code = self.stop_answers.pop(0) if self.stop_answers else 0
            self.stop_asked = code == 0
        elif name == "gateway stop --yes":
            self.stop_asked = self.ends_when_stopped = True
        return types.SimpleNamespace(returncode=code)

    def sleep(self, seconds):
        self.now += seconds

    def said(self, name):
        return [at for call, at in self.calls if call == name]


def load(world):
    """cron_round with stand-ins for Hermes's modules, the clock and the processes."""
    stand_ins = {
        "cron": types.ModuleType("cron"),
        "cron.executions": types.ModuleType("cron.executions"),
        "cron.jobs": types.ModuleType("cron.jobs"),
        "cron.occurrences": types.ModuleType("cron.occurrences"),
        "hermes_cli": types.ModuleType("hermes_cli"),
        "hermes_cli.gateway_runtime": types.ModuleType("hermes_cli.gateway_runtime"),
        "hermes_constants": types.ModuleType("hermes_constants"),
    }
    stand_ins["cron.executions"].live_executions = world.live_executions
    stand_ins["cron.executions"].latest_executions = world.latest_executions
    stand_ins["cron.jobs"].load_jobs = world.load_jobs
    stand_ins["cron.jobs"].trigger_job = world.trigger_job

    def scheduled_instant(value):
        instant = datetime.fromisoformat(value)
        return instant.astimezone(UTC).isoformat() if instant.tzinfo is not None else None

    stand_ins["cron.occurrences"].scheduled_instant = scheduled_instant
    stand_ins["hermes_cli.gateway_runtime"].discover_gateway_endpoint = world.discover
    stand_ins["hermes_constants"].get_hermes_home = lambda: Path("/var/lib/hermes-home")
    saved = {name: sys.modules.get(name) for name in stand_ins}
    sys.modules.update(stand_ins)
    try:
        spec = importlib.util.spec_from_file_location("cron_round_under_test", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        for name, old in saved.items():
            if old is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = old
    module.datetime = types.SimpleNamespace(
        now=lambda _tz: CLOCK + timedelta(seconds=world.now),
        fromisoformat=datetime.fromisoformat,
    )
    module.time = types.SimpleNamespace(monotonic=lambda: world.now, sleep=world.sleep)
    module.subprocess = types.SimpleNamespace(
        run=world.run, Popen=world.popen, TimeoutExpired=subprocess.TimeoutExpired
    )
    module.say = lambda _text: None
    return module


class _StaggeredWorld(_World):
    """Model the pinned gateway writing future slots before creating execution receipts.

    The schedule and ledger are separate, as in Hermes. Each entry is (job, start,
    finish, scheduled slot); a job can also have a receipt for a different slot.
    """
    def __init__(self, executions, foreign=False):
        super().__init__(foreign=foreign)
        self.jobs.append({"id": SECOND, "next_run_at": PAST, "last_run_at": None})
        self.executions = executions

    def load_jobs(self):
        if self.ticked is not None:
            since = self.now - self.ticked
            for job in self.jobs:
                if since >= 1:
                    job["next_run_at"] = FUTURE
                if any(end <= since for key, _, end, _ in self.executions if key == job["id"]):
                    job["last_run_at"] = "ran"
        return [dict(job) for job in self.jobs]

    def latest_executions(self, ids):
        if self.ticked is None:
            return {}
        since = self.now - self.ticked
        receipts = {}
        for key, begin, end, slot in self.executions:
            if key in ids and begin <= since:
                receipts[key] = {
                    "scheduled_instant": slot,
                    "claimed_at": (CLOCK + timedelta(seconds=self.ticked + begin)).isoformat(),
                    "status": "running" if since < end else "completed",
                }
        return receipts

    def live_executions(self, ids):
        return {
            key: receipt for key, receipt in self.latest_executions(ids).items()
            if receipt["status"] == "running"
        }


class _MissedWorld(_StaggeredWorld):
    def __init__(self, catches_up, foreign):
        second = [(SECOND, 12, 16, PAST)] if catches_up else []
        super().__init__([(JOB, 1, 2, PAST), *second], foreign)
        self.jobs[1]["schedule"] = {"kind": "interval"}
        self.catches_up = catches_up

    def load_jobs(self):
        jobs = super().load_jobs()
        if self.ticked is not None and 1 <= self.now - self.ticked < 12 and self.catches_up:
            # The pinned scheduler saves this before writing the missed summary.
            jobs[1]["pending_slot"] = {"scheduled_at": "2020-01-01T08:00:00+08:00"}
        return jobs

    def latest_executions(self, ids):
        receipts = super().latest_executions(ids)
        if self.ticked is not None and self.now - self.ticked >= 1 and SECOND in ids and SECOND not in receipts:
            receipts[SECOND] = {
                "scheduled_instant": PAST,
                "claimed_at": (CLOCK + timedelta(seconds=self.ticked + 1)).isoformat(),
                "status": "missed",
            }
        return receipts


class CronRoundTests(unittest.TestCase):
    def round(self, **world):
        self.world = _World(**world)
        self.module = load(self.world)
        return self.world

    def test_a_round_starts_the_gateway_hands_over_and_stops_it_after_the_run(self):
        world = self.round(live=[(1, 12)])
        self.assertEqual(self.module.main(), 0)
        self.assertEqual([call for call, _ in world.calls], ["gateway run --quiet", "cron tick", "gateway stop"])
        # Not before the run ended and nothing had been live for QUIET seconds; the last look
        # that found it live was a second before its end.
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 11 + self.module.QUIET)
        self.assertEqual(world.gateway.signals, [])

    def test_a_hand_over_that_shows_late_is_waited_for(self):
        world = self.round(live=[(40, 50)])
        self.assertEqual(self.module.main(), 0)
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 50)

    def test_all_due_jobs_get_handed_over_even_if_next_slots_were_already_written(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 12, 14, PAST)])
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 14)
        self.assertEqual(world.jobs[1]["last_run_at"], "ran")

    def test_a_different_occurrence_of_the_same_job_does_not_acknowledge_handover(self):
        old_slot = "2019-12-31T00:00:00+00:00"
        world = _StaggeredWorld([
            (JOB, 1, 2, PAST), (SECOND, 1, 2, old_slot), (SECOND, 15, 17, PAST),
        ])
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 17)

    def test_a_run_that_finishes_between_polls_is_acknowledged_from_its_receipt(self):
        world = _StaggeredWorld([(JOB, 1.1, 1.2, PAST), (SECOND, 2.1, 2.2, PAST)])
        module = load(world)
        self.assertEqual(module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, 3 + module.QUIET)
        self.assertLess(waited, module.HANDOVER)

    def test_a_borrowed_gateway_is_not_stopped_while_waiting_for_both_receipts(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 12, 14, PAST)], foreign=True)
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertEqual([call for call, _ in world.calls], ["cron tick"])
        self.assertGreaterEqual(world.now - world.ticked, 14)

    def test_an_older_receipt_does_not_acknowledge_the_current_round(self):
        world = _StaggeredWorld([
            (SECOND, -7, -6, PAST), (JOB, 1, 2, PAST), (SECOND, 15, 17, PAST),
        ])
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 17)

    def test_pausing_or_deleting_a_due_job_during_handover_does_not_extend_the_round(self):
        for action in ("pause", "delete"):
            with self.subTest(action=action):
                world = _StaggeredWorld([(JOB, 1, 2, PAST)])
                mod = load(world)

                def load_jobs(world=world, action=action):
                    jobs = world.load_jobs()
                    if world.ticked is not None and world.now - world.ticked >= 2:
                        if action == "delete":
                            jobs.pop()
                        else:
                            jobs[1]["state"] = "paused"
                    return jobs

                mod.load_jobs = load_jobs
                self.assertEqual(mod.main(), 0)
                waited = world.said("gateway stop")[0] - world.ticked
                self.assertGreaterEqual(waited, 2 + mod.QUIET)
                self.assertLess(waited, mod.HANDOVER)

    def test_gateway_advances_a_job_before_becoming_ready(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 12, 15, PAST)])
        module = load(world)

        def start(command):
            world.jobs[1]["next_run_at"] = FUTURE
            return world.popen(command)

        module.subprocess.Popen = start
        self.assertEqual(module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, 15)
        self.assertLess(waited, module.HANDOVER)

    def test_pending_slot_already_advanced_at_round_start(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 12, 15, PAST)])
        world.jobs[1].update(next_run_at=FUTURE, schedule={"kind": "interval"}, pending_slot={"scheduled_at": PAST})
        module = load(world)
        self.assertEqual(module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, 15)
        self.assertLess(waited, module.HANDOVER)

    def test_a_gateway_can_restore_the_schedule_before_the_first_read(self):
        world = self.round(due=False, live=[(12, 15)])
        self.asked(JOB)

        def trigger(job):
            queued = world.trigger_job(job)
            world.jobs[0]["next_run_at"] = FUTURE
            return queued

        self.module.trigger_job = trigger
        self.assertEqual(self.module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, 15)
        self.assertLess(waited, self.module.HANDOVER)

    def test_an_unbound_receipt_does_not_acknowledge_a_naive_scheduled_date(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 1, 2, None)])
        world.jobs[1]["next_run_at"] = "2020-01-01T00:00:00"
        module = load(world)
        self.assertEqual(module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, module.HANDOVER)
        self.assertLess(waited, module.HANDOVER + 30)

    def test_a_previous_manual_receipt_in_this_round_does_not_acknowledge_run_now(self):
        # The old unbound row at wall +1 s postdates main(), but predates the
        # new explicit marker at +2 s while requests were being queued.
        world = _StaggeredWorld([
            (SECOND, -2, -1, None), (JOB, 1, 2, PAST), (SECOND, 15, 17, None),
        ])
        manual_at = (CLOCK + timedelta(seconds=2)).isoformat()
        world.jobs[1].update(next_run_at=manual_at, manual_run_at=manual_at)
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 17)

    def test_scheduled_receipt_matches_the_same_instant_in_another_timezone(self):
        world = _StaggeredWorld([(JOB, 1, 2, PAST), (SECOND, 12, 14, PAST)])
        world.jobs[1]["next_run_at"] = "2020-01-01T05:30:00+05:30"
        module = load(world)
        self.assertEqual(module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, 14)
        self.assertLess(waited, module.HANDOVER)

    def test_missed_summary_does_not_acknowledge_a_pending_catchup(self):
        for foreign in (False, True):
            with self.subTest(foreign=foreign):
                world = _MissedWorld(catches_up=True, foreign=foreign)
                module = load(world)
                self.assertEqual(module.main(), 0)
                self.assertGreaterEqual(world.now - world.ticked, 16)
                self.assertLess(world.now - world.ticked, module.HANDOVER)
                self.assertEqual(bool(world.said("gateway stop")), not foreign)
                self.assertEqual(world.jobs[1]["last_run_at"], "ran")

    def test_intentional_skip_of_missed_slot_does_not_wait_for_a_nonexistent_claim(self):
        world = _MissedWorld(catches_up=False, foreign=False)
        module = load(world)
        self.assertEqual(module.main(), 0)
        self.assertLess(world.said("gateway stop")[0] - world.ticked, 12)
        self.assertIsNone(world.jobs[1]["last_run_at"])

    def test_a_job_that_is_never_taken_up_holds_the_round_for_the_hand_over_only(self):
        world = self.round(live=[])
        self.assertEqual(self.module.main(), 0)
        waited = world.said("gateway stop")[0] - world.ticked
        self.assertGreaterEqual(waited, self.module.HANDOVER)
        self.assertLess(waited, self.module.HANDOVER + 30)

    def test_with_nothing_due_the_round_ends_at_once(self):
        world = self.round(due=False)
        self.assertEqual(self.module.main(), 0)
        self.assertLess(world.said("gateway stop")[0] - world.ticked, 10)

    def test_a_stop_hermes_refuses_is_asked_again_once_nothing_runs(self):
        world = self.round(live=[(1, 5), (11, 30)])
        world.stop_answers = [1, 0]
        self.assertEqual(self.module.main(), 0)
        first, second = world.said("gateway stop")
        self.assertLess(first - world.ticked, 30)
        self.assertGreaterEqual(second - world.ticked, 29 + self.module.QUIET)
        self.assertEqual(world.said("gateway stop --yes"), [])

    def test_a_stop_that_leaves_the_gateway_running_ends_in_a_stop_over_what_runs(self):
        world = self.round(live=[(1, 5)])
        world.ends_when_stopped = False
        self.assertEqual(self.module.main(), 1)
        self.assertEqual(len(world.said("gateway stop")), 3)
        self.assertEqual(len(world.said("gateway stop --yes")), 1)
        self.assertEqual(world.gateway.signals, [])

    def test_a_stop_that_does_not_return_is_taken_for_a_refusal(self):
        world = self.round(live=[(1, 5)])
        world.hangs = {"gateway stop"}
        self.assertEqual(self.module.main(), 1)
        self.assertEqual(len(world.said("gateway stop")), 3)
        self.assertEqual(len(world.said("gateway stop --yes")), 1)
        # Hermes took the stop over what runs, so the gateway ended by itself.
        self.assertEqual(world.gateway.signals, [])

    def test_a_gateway_no_stop_reached_is_ended_by_the_round(self):
        world = self.round(live=[(1, 5)])
        world.hangs = {"gateway stop", "gateway stop --yes"}
        self.assertEqual(self.module.main(), 1)
        self.assertEqual(len(world.said("gateway stop --yes")), 1)
        # Not left running for the unit's hour, and not killed without a chance to end.
        self.assertEqual(world.gateway.signals, ["terminate"])

    def test_a_tick_that_does_not_return_fails_the_round_and_the_gateway_still_stops(self):
        world = self.round(live=[])
        world.hangs = {"cron tick"}
        self.assertEqual(self.module.main(), 1)
        self.assertEqual([call for call, _ in world.calls], ["gateway run --quiet", "cron tick", "gateway stop"])
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.said("cron tick")[0], self.module.TICK)
        self.assertEqual(world.gateway.signals, [])

    def asked(self, *names):
        """The round's directory of tasks asked to run now, a file each."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        for name in names:
            (Path(directory.name) / name).touch()
        self.module.RUNS = directory.name

    def test_a_task_asked_to_run_now_is_queued_and_run_like_one_that_is_due(self):
        world = self.round(due=False, live=[(1, 12)])
        self.asked(JOB)
        self.assertEqual(self.module.main(), 0)
        self.assertEqual(world.triggered, [JOB])
        self.assertEqual([call for call, _ in world.calls], ["gateway run --quiet", "cron tick", "gateway stop"])
        # Run to its end, as a due job is: not stopped while it is live.
        self.assertGreaterEqual(world.said("gateway stop")[0] - world.ticked, 11 + self.module.QUIET)

    def test_only_job_ids_are_asked_for_and_what_hermes_refuses_stops_nothing(self):
        world = self.round(live=[(1, 5)])
        world.finished = {"0123456789ab"}
        self.asked("0123456789ab", "ffffffffffff", "not-a-job", "A1B2C3D4E5F6", "a1b2c3d4e5f6.bak")
        self.assertEqual(self.module.main(), 0)
        # A one-off that already ran, and a job that is not the member's: neither runs.
        self.assertEqual(world.triggered, ["0123456789ab", "ffffffffffff"])
        self.assertEqual(len(world.said("gateway stop")), 1)

    def test_without_its_directory_a_round_asks_for_nothing(self):
        world = self.round(live=[(1, 5)])
        self.module.RUNS = str(Path(tempfile.gettempdir()) / "no-such-directory-of-runs")
        self.assertEqual(self.module.main(), 0)
        self.assertEqual(world.triggered, [])

    def test_a_task_asked_to_run_now_is_handed_to_a_gateway_that_is_not_the_rounds(self):
        world = self.round(due=False, live=[(1, 8)], foreign=True)
        self.asked(JOB)
        self.assertEqual(self.module.main(), 0)
        self.assertEqual(world.triggered, [JOB])
        self.assertEqual([call for call, _ in world.calls], ["cron tick"])

    def test_a_gateway_that_is_not_the_rounds_is_used_and_left_running(self):
        world = self.round(live=[(1, 8)], foreign=True)
        self.assertEqual(self.module.main(), 0)
        self.assertEqual([call for call, _ in world.calls], ["cron tick"])
        self.assertIsNone(world.gateway)

    def test_a_gateway_that_ends_before_it_is_ready_fails_the_round(self):
        world = self.round()
        world.exits_early = True
        with self.assertRaises(SystemExit) as raised:
            self.module.main()
        self.assertIn("before it was ready", str(raised.exception))
        self.assertEqual([call for call, _ in world.calls], ["gateway run --quiet"])

    def test_a_gateway_that_never_serves_the_home_is_ended(self):
        world = self.round(ready_after=float("inf"))
        with self.assertRaises(SystemExit):
            self.module.main()
        self.assertEqual(world.gateway.signals, ["terminate"])


if __name__ == "__main__":
    unittest.main()
