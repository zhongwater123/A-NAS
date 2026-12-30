"""Run the actual WSL skill recipes against disposable checkout/build fixtures."""

import os
import re
import shutil
import signal
import subprocess
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

SKILLS = Path(__file__).resolve().parents[1] / ".agents" / "skills"
TIMEOUT = shutil.which("timeout", path=os.defpath)
STAND_IN = r"""#!/usr/bin/env bash
set -euo pipefail
case ${0##*/} in
  wslpath) printf '%s\n' "$2" ;;
  rsync)
    dst=${@: -1}
    cat -- "${@: -2:1}revision" > "${dst}revision"
    mkdir -p -- "${dst}scripts"
    printf 'exit 0\n' > "${dst}scripts/fetch-qdrant.sh"
    touch "$FIXTURE/$RUN.copied" ;;
  # GNU timeout normally opens a separate process group. Keep fixture
  # commands in the recipe's group so cleanup can stop them on a failure.
  timeout) exec "$FIXTURE_TIMEOUT" --foreground "$@" ;;
  make)
    # Read the checkout before and after another invocation has reached its
    # sync or its copy-lock wait; never build code or pull a dependency.
    cp -- revision "$FIXTURE/$RUN.before.tmp"
    mv -- "$FIXTURE/$RUN.before.tmp" "$FIXTURE/$RUN.before"
    deadline=$((SECONDS + 10))
    while [[ ! -f "$FIXTURE/$RUN.continue" ]]; do
      (( SECONDS < deadline )) || exit 124
      sleep 0.01
    done
    cp -- revision "$FIXTURE/$RUN.after.tmp"
    mv -- "$FIXTURE/$RUN.after.tmp" "$FIXTURE/$RUN.after"
    exit "$RESULT" ;;
  go) cp -- "$0" "$3" ;;
  # The recipe only asks which modules it can import.
  python3) [[ -z $MISSING || $* != *"$MISSING"* ]] || { echo "No module named $MISSING" >&2; exit 1; } ;;
  anas-api) touch "$FIXTURE/$RUN.serving"; exec sleep 30 ;;
  *) exit 2 ;;
esac
"""


@unittest.skipUnless(
    shutil.which("flock", path=os.defpath) and TIMEOUT,
    "WSL fixture requires Linux flock and timeout",
)
class WSLCheckoutTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="anas work ")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for name in ("wslpath", "rsync", "timeout", "make", "go", "python3"):
            tool = self.bin / name
            tool.write_text(STAND_IN, encoding="utf-8")
            tool.chmod(0o755)
        self.source = self.checkout("checkout", "before")

    def checkout(self, name, revision):
        source = self.root / name
        (source / "scripts").mkdir(parents=True)
        (source / "scripts" / "check-node-runtime.sh").write_text(
            '[[ $MISSING != node ]] || { echo "  [missing] node"; exit 1; }\n', encoding="utf-8"
        )
        (source / "revision").write_text(revision, encoding="utf-8")
        return source

    def revision(self, revision):
        (self.source / "revision").write_text(revision, encoding="utf-8")

    def run_recipe(self, name, skill="check-in-wsl", source=None, result=0, missing=""):
        contents = (SKILLS / skill / "SKILL.md").read_text(encoding="utf-8")
        block = re.search(r"<<'EOF'\n(.*?)^[ \t]*EOF$", contents, re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(block, f"{skill} is missing its WSL recipe")
        recipe = textwrap.dedent(block[1])
        env = {
            "HOME": str(self.root),
            "PATH": f"{self.bin}:{os.defpath}",
            "FIXTURE": str(self.root),
            "FIXTURE_TIMEOUT": TIMEOUT or "",
            "RUN": name,
            "RESULT": str(result),
            "MISSING": missing,
        }
        subprocess.run(["bash", "-n"], text=True, input=recipe, check=True)
        with (self.root / f"{name}.stdout").open("wb") as log:
            process = subprocess.Popen(
                ["bash", "-c", recipe, "wsl-fixture", str(source or self.source), "preview", "18000"],
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        self.addCleanup(self.stop, process)
        return process

    @staticmethod
    def stop(process):
        if process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=5)

    def wait_for(self, condition):
        deadline = time.monotonic() + 5
        while not condition():
            if time.monotonic() >= deadline:
                self.fail("the WSL fixture did not reach the expected step")
            time.sleep(0.01)

    def marker(self, name, event):
        return self.root / f"{name}.{event}"

    def wait_copy_lock(self, name):
        def waiting():
            return "waiting for checkout copy " in self.marker(name, "stdout").read_text(encoding="utf-8")

        self.wait_for(lambda: waiting() or self.marker(name, "copied").exists())
        self.assertTrue(waiting(), "the second invocation rewrote the copy before waiting")
        self.assertFalse(self.marker(name, "copied").exists())

    def finish_build(self, name, revision):
        self.wait_for(lambda: self.marker(name, "before").exists())
        self.marker(name, "continue").touch()
        self.wait_for(lambda: self.marker(name, "after").exists())
        self.assertEqual(self.marker(name, "after").read_text(encoding="utf-8"), revision)

    def test_second_gate_cannot_update_a_copy_being_checked(self):
        first = self.run_recipe("first")
        self.wait_for(lambda: self.marker("first", "before").exists())
        self.revision("edited")
        second = self.run_recipe("second")
        self.wait_copy_lock("second")
        self.finish_build("first", "before")
        self.assertEqual(first.wait(timeout=5), 0)
        self.finish_build("second", "edited")
        self.assertEqual(second.wait(timeout=5), 0)

    def test_missing_tools_stop_the_gate_before_it_copies_or_waits(self):
        first = self.run_recipe("first")
        self.wait_for(lambda: self.marker("first", "before").exists())
        for missing in ("node", "packaging"):
            with self.subTest(missing=missing):
                # The first gate holds the locks: a gate that queued would not end here.
                gate = self.run_recipe(missing, missing=missing)
                self.assertEqual(gate.wait(timeout=5), 1)
                output = self.marker(missing, "stdout").read_text(encoding="utf-8")
                self.assertIn(missing, output)
                self.assertNotIn("waiting for", output)
                self.assertFalse(self.marker(missing, "copied").exists())
        self.finish_build("first", "before")
        self.assertEqual(first.wait(timeout=5), 0)

    def test_missing_numpy_is_reported_but_does_not_stop_the_gate(self):
        gate = self.run_recipe("gate", missing="numpy")
        self.finish_build("gate", "before")
        self.assertEqual(gate.wait(timeout=5), 0)
        self.assertIn("no NumPy or Pillow", self.marker("gate", "stdout").read_text(encoding="utf-8"))

    def test_preview_build_holds_copy_but_running_preview_does_not(self):
        preview = self.run_recipe("preview", "fake-preview")
        self.wait_for(lambda: self.marker("preview", "before").exists())
        self.revision("edited")
        gate = self.run_recipe("gate")
        self.wait_copy_lock("gate")
        self.finish_build("preview", "before")
        self.wait_for(lambda: self.marker("preview", "serving").exists())
        self.finish_build("gate", "edited")
        self.assertEqual(gate.wait(timeout=5), 0)
        self.assertIsNone(preview.poll())

    def test_different_copy_syncs_but_waits_for_active_gate(self):
        first = self.run_recipe("first")
        self.wait_for(lambda: self.marker("first", "before").exists())
        source = self.checkout("other checkout", "other")
        second = self.run_recipe("second", source=source)
        self.wait_for(lambda: self.marker("second", "copied").exists())
        self.assertFalse(self.marker("second", "before").exists())
        self.finish_build("first", "before")
        self.assertEqual(first.wait(timeout=5), 0)
        self.finish_build("second", "other")
        self.assertEqual(second.wait(timeout=5), 0)

    def test_gate_releases_copy_after_preview_build_failure(self):
        preview = self.run_recipe("preview", "fake-preview", result=19)
        self.wait_for(lambda: self.marker("preview", "before").exists())
        self.revision("edited")
        gate = self.run_recipe("gate")
        self.wait_copy_lock("gate")
        self.finish_build("preview", "before")
        self.assertEqual(preview.wait(timeout=5), 19)
        self.assertFalse(self.marker("preview", "serving").exists())
        self.finish_build("gate", "edited")
        self.assertEqual(gate.wait(timeout=5), 0)

    def test_preview_waits_for_copy_from_failed_gate(self):
        gate = self.run_recipe("gate", result=19)
        self.wait_for(lambda: self.marker("gate", "before").exists())
        self.revision("edited")
        preview = self.run_recipe("preview", "fake-preview")
        self.wait_copy_lock("preview")
        self.finish_build("gate", "before")
        self.assertEqual(gate.wait(timeout=5), 1)
        self.finish_build("preview", "edited")
        self.wait_for(lambda: self.marker("preview", "serving").exists())
