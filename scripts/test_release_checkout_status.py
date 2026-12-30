"""Exercise the release checkout preflight without building or signing anything."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("release.sh")
BASH = shutil.which("bash")
DIRTY = "commit everything first: a release is built from a commit\n"
STATUS_FAILED = "cannot verify whether the checkout is clean: git status failed\n"
GIT_FAILED = "fixture git status error\n"
VERSION_REACHED = "fixture reached version lookup\n"


class ReleaseCheckoutStatusTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(scratch)
        self.scripts = self.root / "scripts"
        library = self.scripts / "lib"
        library.mkdir(parents=True)
        shutil.copyfile(SCRIPT, self.scripts / "release.sh")
        for source in ("content.sh", "signing.sh"):
            (library / source).write_text(":\n", encoding="utf-8")

        # Even a passing preflight cannot reach package checks or a signing
        # command: the first subsequent command is always this stopping stub.
        version = self.scripts / "release-version.sh"
        version.write_text(
            "#!/bin/bash\necho 'fixture reached version lookup' >&2\nexit 73\n",
            encoding="utf-8",
        )
        version.chmod(0o755)

        self.tools = self.root / "fake-bin"
        self.tools.mkdir()
        git = self.tools / "git"
        git.write_text(
            """#!/bin/bash
set -eu
[[ $# -eq 5 && $1 == -C && $3 == status && $4 == --porcelain && $5 == --untracked-files=normal ]] || exit 72
printf '%s' "$FIXTURE_STATUS_OUTPUT"
if [[ "$FIXTURE_STATUS_EXIT" != 0 ]]; then
  echo 'fixture git status error' >&2
fi
exit "$FIXTURE_STATUS_EXIT"
""",
            encoding="utf-8",
        )
        git.chmod(0o755)
        self.content = self.root / "unused content"
        self.content.mkdir()

    def preflight(self, radio_only, *, output="", status=0):
        mode = ["--hotspot-radio-only"] if radio_only else []
        response = subprocess.run(
            [BASH, self.scripts / "release.sh", *mode, self.root / "unused output", self.content],
            env={
                "PATH": str(self.tools) + os.pathsep + os.defpath,
                "LC_ALL": "C",
                "FIXTURE_STATUS_OUTPUT": output,
                "FIXTURE_STATUS_EXIT": str(status),
            },
            capture_output=True,
            text=True,
            timeout=5,
        )
        return response.returncode, response.stdout, response.stderr

    def test_failed_status_stops_both_release_modes_before_version_lookup(self):
        for radio_only in (False, True):
            for output in ("", " M tracked.txt\n"):
                with self.subTest(radio_only=radio_only, partial_output=bool(output)):
                    self.assertEqual(
                        self.preflight(radio_only, output=output, status=71),
                        (2, "", GIT_FAILED + STATUS_FAILED),
                    )

    def test_dirty_checkout_keeps_its_diagnostic(self):
        for radio_only in (False, True):
            with self.subTest(radio_only=radio_only):
                self.assertEqual(self.preflight(radio_only, output=" M tracked.txt\n"), (2, "", DIRTY))

    def test_clean_checkout_reaches_version_lookup_only(self):
        for radio_only in (False, True):
            with self.subTest(radio_only=radio_only):
                self.assertEqual(self.preflight(radio_only), (73, "", VERSION_REACHED))
