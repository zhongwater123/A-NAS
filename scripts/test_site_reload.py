"""Run the site wrapper's Bash control flow with disposable command fixtures."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SITE = Path(__file__).resolve().parents[1] / "deploy/site/a-nas-site.sh"
BASH = shutil.which("bash") or "bash"

SYSTEMCTL = """#!/bin/bash
printf '%s\n' "$*" >> "$FIXTURE_TRACE"
if [[ "$1" == is-active ]]; then exit 3; fi
if [[ "$*" == "$FIXTURE_FAILURE" ]]; then exit 7; fi
"""
HEALTH = """#!/bin/bash
echo 'check healthy units' >> "$FIXTURE_TRACE"
[[ "$FIXTURE_FAILURE" != health ]]
"""
PREFIX = [
    "daemon-reload",
    "restart anas-site.service",
    "restart anas-host-agent.service anas-api.service",
    "try-restart anas-kiosk@*.service",
]
FIREWALL = "anas-internet-firewall.service"
TUNNEL = "wg-quick@wg-anas.service"


class SiteReloadTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="anas-site-fixture-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.checker = self.bin / "a-nas-check"
        for path, source in ((self.bin / "systemctl", SYSTEMCTL), (self.checker, HEALTH)):
            path.write_text(source, encoding="utf-8")
            path.chmod(0o755)
        self.wants = self.root / "generated-wants"
        self.wants.mkdir()
        self.trace = self.root / "trace"
        script = SITE.read_text(encoding="utf-8")
        # Route only the privilege check and the two system paths. The commands
        # and status handling remain the production Bash, with a fake-only PATH.
        for old, new in (
            ("if [[ $EUID -ne 0 ]]; then", 'if [[ "$FIXTURE_UID" -ne 0 ]]; then'),
            ("/run/systemd/generator/multi-user.target.wants/$unit", "$FIXTURE_WANTS/$unit"),
            ("/usr/sbin/a-nas-check || status=1", '"$FIXTURE_CHECKER" || status=1'),
        ):
            self.assertEqual(script.count(old), 1, f"site test anchor changed: {old}")
            script = script.replace(old, new, 1)
        commands = "\n".join(line for line in script.splitlines() if not line.lstrip().startswith("#"))
        self.assertNotRegex(commands, r"""(?:^|[\s"'=(])/[A-Za-z]""")
        self.script = self.root / "fixture-site.sh"
        self.script.write_text(script, encoding="utf-8")

    def apply_site(self, failure="", internet=False, uid=0):
        self.trace.unlink(missing_ok=True)
        if internet:
            for unit in (FIREWALL, TUNNEL):
                (self.wants / unit).touch()
        result = subprocess.run(
            [BASH, "--noprofile", "--norc", self.script],
            env={
                "HOME": str(self.root),
                "PATH": str(self.bin),
                "FIXTURE_UID": str(uid),
                "FIXTURE_WANTS": str(self.wants),
                "FIXTURE_CHECKER": str(self.checker),
                "FIXTURE_FAILURE": failure,
                "FIXTURE_TRACE": str(self.trace),
            },
            cwd=self.root, capture_output=True, text=True, timeout=5,
        )
        commands = self.trace.read_text(encoding="utf-8").splitlines() if self.trace.exists() else []
        return result, commands

    def test_non_root_guard_still_stops_before_service_commands(self):
        result, commands = self.apply_site(uid=1000)
        self.assertEqual(result.returncode, 1)
        self.assertIn("run as root", result.stderr)
        self.assertEqual(commands, [])

    def test_failed_reload_does_not_restart_services_or_check_old_live_state(self):
        result, commands = self.apply_site("daemon-reload")
        self.assertEqual(result.returncode, 1)
        self.assertIn("no services were restarted", result.stderr)
        self.assertEqual(commands, ["daemon-reload"])

    def test_success_still_applies_site_and_checks_health(self):
        result, commands = self.apply_site()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(commands, [*PREFIX, f"is-active --quiet {FIREWALL}", f"is-active --quiet {TUNNEL}",
                                    "check healthy units"])

    def test_restart_failure_still_runs_other_services_and_health(self):
        for command in PREFIX[1:]:
            with self.subTest(command=command):
                result, commands = self.apply_site(command)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(commands[:4], PREFIX)
                self.assertEqual(commands[-1], "check healthy units")

    def test_tunnel_failure_stays_advisory_after_reload(self):
        result, commands = self.apply_site(f"start {TUNNEL}", internet=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn(f"{TUNNEL} did not start", result.stderr)
        self.assertEqual(commands, [*PREFIX, f"start {FIREWALL}", f"start {TUNNEL}", "check healthy units"])

    def test_firewall_failure_still_fails_but_checks_health(self):
        result, commands = self.apply_site(f"start {FIREWALL}", internet=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(commands, [*PREFIX, f"start {FIREWALL}", f"start {TUNNEL}", "check healthy units"])

    def test_health_failure_still_fails_after_successful_reload(self):
        result, commands = self.apply_site("health")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(commands[-1], "check healthy units")
