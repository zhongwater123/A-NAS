"""Exercise the scoring installer's readiness check against a local Unix socket."""

import http.server
import shutil
import socketserver
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("modules") / "scoring" / "install.sh"


class Reply(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(self.path)
        status, code = self.server.answers[0]
        if len(self.server.answers) > 1:
            self.server.answers.pop(0)
        self.send_response(status)
        if code == "truncated":
            self.send_header("Content-Length", "500")
            code = "authentication_required"
        self.end_headers()
        self.wfile.write(b'{"error":{"code":"' + code.encode() + b'"}}')

    def log_message(self, *args):
        pass


READY = (401, "authentication_required")


class ScoringInstallReadinessTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.endpoint = self.root / "scoring.sock"
        self.bash = shutil.which("bash")
        for command in ("python3", "timeout"):
            (self.root / command).symlink_to(shutil.which(command))

    def serve(self, *answers, silent=False):
        server = self.enterContext(socketserver.UnixStreamServer(str(self.endpoint), Reply))
        server.requests = []
        server.answers = list(answers)
        if not silent:
            thread = threading.Thread(target=server.serve_forever, args=(0.05,))
            thread.start()
            self.addCleanup(thread.join)
            self.addCleanup(server.shutdown)
        return server.requests

    def check_install(self, *, active=True, ready=False):
        # Run only the post-restart check. The PATH contains no service or
        # installation commands. Shorten the outer deadline for negative cases.
        _, marker, check = SCRIPT.read_text().partition("systemctl restart anas-module-scoring.service\n")
        self.assertTrue(marker)
        self.assertIn("/run/a-nas-modules/scoring.sock", check)
        check = check.replace("/run/a-nas-modules/scoring.sock", str(self.endpoint))
        check = check.replace("timeout 30s", "timeout 4s" if ready else "timeout 0.8s")
        fixture = """set -euo pipefail
systemctl() { [[ "$1" == is-active && "$ACTIVE" == yes ]]; }
journalctl() { echo "fixture journal"; return 1; }
"""
        result = subprocess.run(
            [self.bash, "--noprofile", "--norc", "-c", fixture + check],
            cwd=self.root, env={"PATH": str(self.root), "ACTIVE": "yes" if active else "no"},
            text=True, capture_output=True, timeout=6,
        )
        self.assertEqual(result.returncode, 0 if ready else 4, result.stderr)
        self.assertEqual("installed and running" in result.stdout, ready)
        if not ready:
            self.assertIn("fixture journal", result.stderr)

    def test_missing_or_non_socket(self):
        self.check_install()
        self.endpoint.touch()
        self.check_install()

    def test_listening_without_answers(self):
        self.serve(silent=True)
        self.check_install()

    def test_wrong_unauthorized_response(self):
        requests = self.serve((401, "unexpected"))
        self.check_install()
        self.assertTrue(requests)

    def test_recovery_requires_a_real_response(self):
        requests = self.serve((503, "unavailable"), (401, "truncated"), READY)
        self.check_install(ready=True)
        self.assertEqual(requests, ["/api/v1/modules/scoring/me"] * 3)

    def test_service_must_still_be_active(self):
        self.serve(READY)
        self.check_install(active=False)
