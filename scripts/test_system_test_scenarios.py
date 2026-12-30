"""Run the guest's real dispatch and failure accounting against tiny local scenarios."""

import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
GUEST = (SCRIPTS / "system-test.sh").read_text()
# Readiness is sourced during setup. Only release.sh loads the receipt helper.
HELPERS = {"system-test-health.sh", "system-test-receipt.sh"}
SCENARIOS = {p.name for p in (SCRIPTS / "lib").glob("system-test-*.sh")} - HELPERS


def between(start, end):
    first = GUEST.index(start)
    return GUEST[first:GUEST.index(end, first)]


# Keep conditionals, subshells and the final exit status intact. Never run
# installation, mounts or the lost-volume test. No external commands on PATH.
RUN = "\n".join((
    between("set -", "\n"),
    between("failures=0", "\n"),
    "PATH= hidden=hidden.log",
    "umount() { :; }",
    between("check() {", "\n}") + "\n}",
    between('shared=$(space_of ', "lost_at=$(journal_mark)").split("\n", 1)[1].replace("/src/", "./"),
    GUEST[GUEST.index('echo "failures='):],
))


class ScenarioTests(unittest.TestCase):
    def run_guest(self, action):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            lib = root / "scripts/lib"
            lib.mkdir(parents=True)
            for name in SCENARIOS:
                # Keep nested includes (storage runs recycle-bin and snapshots)
                # but replace all the operations on the NAS with a trace.
                includes = [line.replace("/src/", "./")
                            for line in (SCRIPTS / "lib" / name).read_text().splitlines()
                            if line.startswith(". /src/scripts/lib/system-test-")]
                body = [f"echo {name}", *includes]
                if name == "system-test-web.sh":
                    body.extend(["fixture=ready", action])
                if name == "system-test-storage.sh":
                    body.append('check shared test "${fixture-}" = ready')
                (lib / name).write_text("\n".join(body) + "\n")
            assistant = root / "ai/assistant-spike"
            assistant.mkdir(parents=True)
            for name in ("system-test.sh", "disable-system-test.sh"):
                (assistant / name).write_text(f"echo {name}\n")
            return subprocess.run(["bash", "-c", RUN], cwd=root, timeout=5,
                                  capture_output=True, text=True, check=False)

    def test_visits_each_scenario_once_and_shares_state(self):
        run = self.run_guest("check first true")
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        visits = [line for line in run.stdout.splitlines() if line.endswith(".sh")]
        self.assertCountEqual(visits, [*SCENARIOS, "system-test.sh", "disable-system-test.sh"])
        self.assertIn("PASS shared", run.stdout)
        self.assertEqual(visits[-3:], ["system-test.sh", "disable-system-test.sh", "system-test-upgrade.sh"])

    def test_failed_checks_accumulate_across_scenarios(self):
        run = self.run_guest("check first false\ncheck second false")
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertIn("PASS shared", run.stdout)
        self.assertTrue(run.stdout.endswith("failures=2\n"), run.stdout)

    def test_unexpected_failure_aborts_before_the_next_scenario(self):
        run = self.run_guest("false\necho continued")
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertEqual(run.stdout.splitlines(), ["system-test-web.sh"])
