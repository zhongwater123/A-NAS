"""Run the real AI builder's container shell up to the dependency verification gate.

Docker, uv and Python are stand-ins. The stand-in pip uninstall stops the
script after the gate; no runtime is installed, archived or published.
"""

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from test_runtime_manifest import TARGET_PYTHON

REPO = Path(__file__).resolve().parents[1]
CLEAN = "No broken requirements found."
OPENCV = "mediapipe 0.10.35 requires opencv-contrib-python, which is not installed."
SOUND = "mediapipe 0.10.35 requires sounddevice, which is not installed."
MISSING = "mediapipe 0.10.35 requires numpy, which is not installed."
CONFLICT = "mediapipe 0.10.35 has requirement numpy<3, but you have numpy 3.0."
UNSUPPORTED = "mediapipe 0.10.35 is not supported on this platform"
PARSE_ERROR = "WARNING: Error parsing dependencies of broken"
NEXT_STEP = "fixture reached pip uninstall"


class BuildAiRuntimeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for path in ("scripts/lib", "ai", "bin"):
            (self.root / path).mkdir(parents=True)
        for path in (
            "scripts/build-ai-runtime.sh",
            "scripts/lib/python-runtime.sh",
            "scripts/lib/content.sh",
            "ai/requirements-dev.txt",
            "ai/requirements.excludes",
            "ai/requirements.txt",
        ):
            (self.root / path).write_bytes((REPO / path).read_bytes())
        uv = re.search(r"^uv==([0-9.]+)", (self.root / "ai/requirements-dev.txt").read_text(), re.M).group(1)
        self.stub("uv", f'if [[ "$1" == "--version" ]]; then echo "uv {uv}"; fi')
        self.stub(
            "docker",
            f"TARGET_PYTHON={TARGET_PYTHON}\n" + r'''
if [[ "$3" != "-v" ]]; then
  echo "$TARGET_PYTHON"
else
  # Rebase the runtime's container-only absolute path into the fixture.
  script=${!#}
  script=${script//\/opt\/a-nas\/ai-runtimes\//\$FIXTURE\/runtime\/}
  for arg; do
    case $arg in EXCLUDED=*) export "$arg" ;; esac
  done
  exec bash -c "$script"
fi
''',
        )
        self.stub(
            "python3",
            r'''
[[ "$1" == "-m" && "$2" == venv ]] || exit 91
mkdir -p "$3/bin"
ln -sf "$FIXTURE/bin/check-python" "$3/bin/python"
ln -sf "$FIXTURE/bin/stop-at-uninstall" "$3/bin/pip"
''',
        )
        self.stub(
            "check-python",
            r'''
[[ "$*" == "-m pip check" ]] || exit 92
[[ -z "$CHECK_STDOUT" ]] || printf '%s\n' "$CHECK_STDOUT"
[[ -z "$CHECK_STDERR" ]] || printf '%s\n' "$CHECK_STDERR" >&2
exit "$CHECK_STATUS"
''',
        )
        self.stub("stop-at-uninstall", f"printf '%s\\n' '{NEXT_STEP}'; exit 86")

    def stub(self, name, body):
        path = self.root / "bin" / name
        path.write_text(f"#!/usr/bin/env bash\nset -eu\n{body}\n")
        path.chmod(0o755)

    def build(self, status, stdout="", stderr=""):
        env = {
            **os.environ,
            "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "FIXTURE": str(self.root),
            "CHECK_STATUS": str(status),
            "CHECK_STDOUT": stdout,
            "CHECK_STDERR": stderr,
        }
        return subprocess.run(
            ["bash", str(self.root / "scripts/build-ai-runtime.sh")],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )

    def assert_gate_passes(self, ran):
        self.assertEqual(ran.returncode, 86, ran.stderr)
        self.assertIn(NEXT_STEP, ran.stdout)

    def assert_gate_fails(self, ran, detail):
        self.assertEqual(ran.returncode, 1, ran.stderr)
        self.assertNotIn(NEXT_STEP, ran.stdout)
        self.assertIn(detail, ran.stderr)

    def test_clean_check_and_only_excluded_missing_dependencies_can_build(self):
        for status, report in ((0, CLEAN), (1, OPENCV), (1, SOUND), (1, f"{OPENCV}\n{SOUND}")):
            with self.subTest(status=status, report=report):
                self.assert_gate_passes(self.build(status, stdout=report))

    def test_real_dependency_problems_are_not_excluded(self):
        for problem in (MISSING, CONFLICT, UNSUPPORTED):
            with self.subTest(problem=problem):
                self.assert_gate_fails(self.build(1, stdout=f"{OPENCV}\n{problem}"), problem)

    def test_checker_exit_status_is_not_hidden_by_filter(self):
        for status, report in ((1, ""), (1, CLEAN), (2, OPENCV), (127, ""), (137, OPENCV)):
            with self.subTest(status=status, report=report):
                self.assert_gate_fails(self.build(status, stdout=report), f"status {status}")

    def test_status_zero_still_needs_the_success_report(self):
        for report in ("", OPENCV):
            with self.subTest(report=report):
                self.assert_gate_fails(self.build(0, stdout=report), "status 0")

    def test_metadata_warnings_fail_even_with_only_excluded_dependencies_on_stdout(self):
        for report in ("", OPENCV):
            with self.subTest(report=report):
                self.assert_gate_fails(self.build(1, stdout=report, stderr=PARSE_ERROR), PARSE_ERROR)

    def test_stderr_from_a_successful_check_is_still_visible(self):
        ran = self.build(0, stdout=CLEAN, stderr="a nonfatal diagnostic")
        self.assert_gate_passes(ran)
        self.assertIn("a nonfatal diagnostic", ran.stderr)

    def test_filter_error_is_not_an_all_excluded_result(self):
        self.stub("grep", "exit 2")
        self.assert_gate_fails(self.build(1, stdout=OPENCV), "status 1")
