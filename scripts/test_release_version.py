"""Check the release-version entry point against disposable Git history."""

import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("release-version.sh")
GIT = shutil.which("git")


class ReleaseVersionTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(scratch)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.env = {
            **os.environ,
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "Fixture",
            "GIT_AUTHOR_EMAIL": "fixture@invalid",
            "GIT_COMMITTER_NAME": "Fixture",
            "GIT_COMMITTER_EMAIL": "fixture@invalid",
            "GIT_AUTHOR_DATE": "2026-11-20T10:00:00Z",
            "GIT_COMMITTER_DATE": "2026-11-20T10:00:00Z",
            "LC_ALL": "C",
        }

    def git(self, *args):
        return subprocess.run(
            [GIT, "-C", self.repo, *args],
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()

    def version(self, failed_command="", partial=""):
        env = self.env
        if failed_command:
            bin_dir = self.root / "bin"
            bin_dir.mkdir(exist_ok=True)
            shim = bin_dir / "git"
            shim.write_text(
                f"""#!/bin/bash
if [[ "$3" == "$FAILED_COMMAND" ]]; then
  printf '%s' "$PARTIAL"
  echo "fixture Git read error: $3" >&2
  exit 71
fi
exec {shlex.quote(GIT)} "$@"
""",
                encoding="utf-8",
            )
            shim.chmod(0o755)
            env = {
                **env,
                "PATH": f"{bin_dir}:{env['PATH']}",
                "FAILED_COMMAND": failed_command,
                "PARTIAL": partial,
            }
        return subprocess.run(
            ["bash", SCRIPT, self.repo],
            env=env,
            capture_output=True,
            text=True,
            timeout=5,
        )

    def commit(self, message):
        self.git("commit", "--allow-empty", "-m", message)

    def assert_version(self, expected):
        result = self.version()
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, expected + "\n", ""))

    def test_without_git_unborn_and_untagged_are_not_errors(self):
        self.assert_version("0~dev")
        self.git("init", "-b", "main")
        self.assert_version("0~dev")
        self.commit("untagged")
        sha = self.git("rev-parse", "--short=12", "HEAD")
        self.assert_version(f"0~dev20261120.1+g{sha}")
        self.git("tag", "v1.1")  # matching pattern, but not a release
        self.assert_version(f"0~dev20261120.1+g{sha}")

    def test_annotated_release_wins_and_side_branch_tag_is_ignored(self):
        self.git("init", "-b", "main")
        self.commit("start")
        self.git("tag", "-a", "v1.0.2", "-m", "release")
        self.git("tag", "v1.0.2-rc.1")
        self.assert_version("1.0.2")
        self.git("checkout", "-b", "side")
        self.commit("not on first parent")
        self.git("tag", "-a", "v5.0.0", "-m", "side only")
        self.git("checkout", "main")
        self.git("merge", "--no-ff", "side", "-m", "merge")
        self.git("tag", "v5.1")
        sha = self.git("rev-parse", "--short=12", "HEAD")
        self.assert_version(f"1.0.3~dev20261120.1+g{sha}")

    def test_git_failure_never_prints_a_fallback_or_partial_version(self):
        self.git("init", "-b", "main")
        self.commit("start")
        self.git("tag", "v2.0.0")
        for partial in ("", "v1.0.0\n"):
            with self.subTest(command="tag", partial=partial):
                result = self.version("tag", partial)
                self.assertEqual((result.returncode, result.stdout), (71, ""))
                self.assertIn("fixture Git read error: tag", result.stderr)

        self.git("tag", "-d", "v2.0.0")
        for command, partial in (("describe", ""), ("describe", "deadbeef\n"), ("rev-list", ""), ("rev-list", "7\n")):
            with self.subTest(command=command, partial=partial):
                result = self.version(command, partial)
                self.assertEqual((result.returncode, result.stdout), (71, ""))
                self.assertIn(f"fixture Git read error: {command}", result.stderr)


if __name__ == "__main__":
    unittest.main()
