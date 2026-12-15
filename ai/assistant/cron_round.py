"""One round of a member's scheduled tasks, inside their sandbox (anas-assistant-cron@.service).

Hermes runs agent jobs only inside its gateway, and `hermes cron tick` never starts one: without
a gateway it skips the jobs. So a round is: start the gateway, wait until it serves this Hermes
home, hand it the jobs that are due (`hermes cron tick`, which returns before they finish), wait
until they were taken up and none is running, and stop the gateway with Hermes's own `hermes
gateway stop`. Stopped while a job runs, the gateway would leave that run recorded as failed.

A gateway that already serves the home (the API Server channel runs one in the instance) is
used as it is and left running: the round stops only the gateway it started.

A task the member asked to run now is run by a round too, never by `hermes serve`, which would
start a gateway of its own inside the instance and leave it there (#469). The round finds the
jobs asked for in its own directory (run-requests.sh) and queues each with Hermes's
trigger_job before anything else: due now, the occurrence it was waiting for kept, a paused
job resumed. From there they are jobs that are due.

The execution ledger says whether a run is live and whether a due job has a handover receipt.
The gateway's own discovery says whether it is ready. These are internal to Hermes: an upgrade
that renames a query fails the round; changed job fields can delay or shorten the wait (docs/research/hermes-agent-runtime.md, "以后怎么升级").
"""

import os
import re
import subprocess
import sys
import time
from datetime import UTC, datetime

from cron.executions import latest_executions, live_executions
from cron.jobs import load_jobs, trigger_job
from cron.occurrences import scheduled_instant
from hermes_cli.gateway_runtime import discover_gateway_endpoint
from hermes_constants import get_hermes_home

HERMES = os.path.join(os.path.dirname(sys.executable), "hermes")
READY = 180  # seconds for the gateway to serve the home; about 8 on the development machine
HANDOVER = 90  # seconds for a job that was due to be taken up once the tick handed it over
QUIET = 5  # seconds without a live run before the round ends
ROUND = 55 * 60  # the unit's own limit is an hour; Hermes's watchdog ends a job that stalls
TICK = 120  # seconds for `hermes cron tick`, which hands the jobs over in about 2
STOP = 120  # seconds for one `hermes gateway stop`, and for the gateway to end after it
GONE = 20  # seconds for the gateway to end after a stop that said it stopped it
RUNS = os.environ.get("ANAS_ASSISTANT_RUNS", "")  # the jobs asked to run now, a file each
JOB = re.compile(r"[0-9a-f]{12}")


def say(text):
    print(f"cron round: {text}", flush=True)


def hermes(*command, timeout):
    """The exit status of one Hermes command, or None when it did not return in time: it is
    ended then, and the round goes on to stop the gateway instead of hanging with it."""
    try:
        return subprocess.run([HERMES, *command], check=False, timeout=timeout).returncode
    except subprocess.TimeoutExpired:
        say(f"hermes {' '.join(command)} did not return within {timeout} s")
        return None


def requested():
    """The jobs the member asked to run now: the names in the round's directory that are job ids."""
    try:
        return sorted(name for name in os.listdir(RUNS) if JOB.fullmatch(name)) if RUNS else []
    except OSError:
        return []


def queue(jobs):
    """Queues each job for the next tick. Only the job store changes, so no gateway is needed yet."""
    queued = []
    for job in jobs:
        try:
            found = trigger_job(job)
        except ValueError as error:
            # A one-off that already ran: Hermes wants a new occurrence made for it.
            say(f"{job} cannot run now: {error}")
            continue
        say(f"{job} queued to run now" if found else f"{job} is not a job of this member")
        if found:
            # A running gateway may restore next_run_at before the next store read.
            queued.append(found)
    return due(queued)


def live():
    return len(live_executions([str(job["id"]) for job in load_jobs()]))


def active(job):
    return job is not None and job.get("enabled", True) and job.get("state") != "paused"


def due(jobs):
    """Remember the instant before Hermes advances it, including any still pending dispatch."""
    now, marks = datetime.now(UTC), {}
    for job in jobs:
        if not active(job):
            continue
        value = job.get("next_run_at")
        manual = value is not None and job.get("manual_run_at") == value
        pending = job.get("pending_slot")
        schedule = job.get("schedule")
        recurring = isinstance(schedule, dict) and schedule.get("kind") in {"cron", "interval"}
        if recurring and not manual and isinstance(pending, dict):
            value = pending.get("scheduled_at") or value
        try:
            when = datetime.fromisoformat(str(value))
        except ValueError:
            continue
        # An unzoned legacy date has no exact identity in the Hermes ledger.
        # Bound the wait rather than crediting an unrelated manual execution.
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
            mark = (None, None)
        elif manual:
            mark = (None, when)
        else:
            mark = (scheduled_instant(value), None)
        if when <= now:
            marks[str(job["id"])] = mark
    return marks


def ready(home):
    return discover_gateway_endpoint(home, timeout=2.0)


def wait_ready(gateway, home):
    deadline = time.monotonic() + READY
    while True:
        found = ready(home)
        if found.state == "ready":
            return
        if gateway.poll() is not None:
            sys.exit(f"cron round: the gateway ended with {gateway.returncode} before it was ready")
        if time.monotonic() > deadline:
            sys.exit(f"cron round: the gateway is {found.state} ({found.reason_code}) after {READY} s")
        time.sleep(0.5)


def acknowledges(receipt, mark, started_at, job):
    instant, manual_at = mark
    if not receipt or (instant is None and manual_at is None) or receipt.get("scheduled_instant") != instant:
        return False
    # A previous unbound execution can start after this round, but before its new Run now.
    cutoff = max(started_at, manual_at) if manual_at is not None else started_at
    try:
        if datetime.fromisoformat(str(receipt.get("claimed_at"))) < cutoff:
            return False
    except (TypeError, ValueError):
        return False
    if receipt.get("status") != "missed":
        return True

    return missed_is_final(instant, job)


def missed_is_final(instant, job):
    # Hermes writes a missed summary for both a deliberate skip and a
    # collapsed backlog. In the latter case it saves a pending slot BEFORE
    # writing the summary, and persists the actual receipt before clearing it.
    schedule = job.get("schedule")
    if instant is None or not isinstance(schedule, dict) or schedule.get("kind") not in {"cron", "interval"}:
        return False
    next_instant = scheduled_instant(job.get("next_run_at"))
    if next_instant is None or datetime.fromisoformat(next_instant) <= datetime.fromisoformat(instant):
        return False
    pending = job.get("pending_slot")
    if pending is None:
        return True
    if not isinstance(pending, dict):
        return False
    pending_instant = scheduled_instant(pending.get("scheduled_at"))
    return pending_instant is not None and pending_instant != instant


def wait_handover(before, started_at, deadline):
    """Wait for a ledger receipt for each still-enabled due job, within the same time budget.

    Hermes advances recurring jobs' next_run_at before dispatch, so neither a new next_run_at
    nor a different job's live execution means this job was taken up. The latest attempt can
    already be terminal by the time we see it; its outcome is still Hermes's to report.
    A missed summary is not a receipt when Hermes saved the same slot for dispatch.
    """
    waiting = dict(before)
    limit = min(deadline, time.monotonic() + HANDOVER)
    while waiting and time.monotonic() < limit:
        receipts = latest_executions(list(waiting))
        # A missed row is written only after the job store was saved.
        # Read that store after the ledger so we can see its pending slot.
        jobs = {str(job["id"]): job for job in load_jobs()}
        for job_id, mark in list(waiting.items()):
            job = jobs.get(job_id)
            if not active(job) or acknowledges(receipts.get(job_id), mark, started_at, job):
                del waiting[job_id]
        if waiting:
            time.sleep(1)
    if waiting:
        say(f"{len(waiting)} due job(s) were not taken up before the handover deadline")


def wait_idle(deadline):
    """Until no run has been live for QUIET seconds; False when the round's time is up."""
    quiet_since = time.monotonic()
    while time.monotonic() < deadline:
        if live():
            quiet_since = time.monotonic()
        elif time.monotonic() - quiet_since >= QUIET:
            return True
        time.sleep(1)
    return False


def ended(gateway, seconds):
    try:
        gateway.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        return False
    return True


def stop(gateway, deadline):
    """Stops the gateway once nothing runs. Returns whether it stopped that way, and otherwise
    whether Hermes took the stop over running jobs that follows: a gateway nobody got to stop
    is the caller's to end. Hermes refuses to stop over live work, so a job that came due
    meanwhile runs first; a stop that claims success while the gateway goes on, or that does
    not return, is taken for a refusal."""
    idle = wait_idle(deadline)
    for _ in range(3):
        if not idle:
            break
        said = hermes("gateway", "stop", timeout=STOP)
        if said == 0 and ended(gateway, GONE):
            return True, False
        if gateway.poll() is not None:
            return True, False
        idle = wait_idle(deadline)
    say(
        "the round's time is up with jobs still running; stopping them"
        if not idle
        else "hermes gateway stop did not stop the gateway; stopping over what runs"
    )
    return False, hermes("gateway", "stop", "--yes", timeout=STOP) == 0


def hand_over(before, started_at, deadline):
    # Include jobs which came due during gateway startup, without losing a
    # slot that the gateway already advanced before signalling readiness.
    marks = due(load_jobs()) | before
    tick = hermes("cron", "tick", timeout=TICK)
    wait_handover(marks, started_at, deadline)
    return tick


def main():
    home = get_hermes_home().resolve()
    started = time.monotonic()
    started_at = datetime.now(UTC)
    deadline = started + ROUND
    queued = queue(requested())
    before = due(load_jobs()) | queued
    if ready(home).state == "ready":
        # Somebody else's gateway serves the home: its jobs run there, and it is not this round's to stop.
        say("a gateway already serves this home; handing it the jobs that are due")
        tick = hand_over(before, started_at, deadline)
        idle = wait_idle(deadline)
        say(f"ended after {time.monotonic() - started:.0f} s")
        return 0 if tick == 0 and idle else 1
    gateway = subprocess.Popen([HERMES, "gateway", "run", "--quiet"])
    status, stopping = 1, False
    try:
        wait_ready(gateway, home)
        say(f"the gateway is ready after {time.monotonic() - started:.0f} s")
        tick = hand_over(before, started_at, deadline)
        stopped, stopping = stop(gateway, deadline)
        status = 0 if tick == 0 and stopped else 1
    finally:
        # Still there: Hermes is stopping it, or nobody got it to stop (the round failed
        # before, or no stop was taken) and it is ended as systemd would end it.
        if gateway.poll() is None and not (stopping and ended(gateway, STOP)):
            gateway.terminate()
            if not ended(gateway, STOP):
                gateway.kill()
                gateway.wait()
    say(f"ended after {time.monotonic() - started:.0f} s, the gateway with {gateway.returncode}")
    return status


if __name__ == "__main__":
    sys.exit(main())
