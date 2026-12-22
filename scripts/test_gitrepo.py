"""Keep the script tests' repositories separate from their Git caller."""

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from gitrepo import Repository


class GitRepositoryTest(unittest.TestCase):
    def test_git_and_shell_use_the_disposable_work_tree(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            # Both repositories are disposable, even if the isolation fails.
            clean = {"HOME": str(root), "XDG_CONFIG_HOME": str(root), "PATH": os.environ.get("PATH", os.defpath)}
            with patch.dict(os.environ, clean, clear=True):
                (root / "caller").mkdir()
                caller = Repository(root / "caller")
                caller.put({"outer.txt": "the caller's file\n"})
                caller.commit("caller")
                head = caller.git("rev-parse", "HEAD")
                index = (caller.path / ".git/index").read_bytes()
                script = root / "report.sh"
                script.write_text(
                    'git rev-parse --show-toplevel || exit\nprintf "%s\\n" "$GITHUB_EVENT_NAME"\n',
                    encoding="utf-8",
                )

                hook_environment = {
                    "GIT_DIR": str(caller.path / ".git"),
                    "GIT_WORK_TREE": str(caller.path),
                    "GIT_INDEX_FILE": str(caller.path / ".git/index"),
                    "GIT_CONFIG_COUNT": "1",
                    "GIT_CONFIG_KEY_0": "fixture.scope",
                    "GIT_CONFIG_VALUE_0": "caller",
                    "GITHUB_EVENT_NAME": "pull_request",
                }
                with patch.dict(os.environ, hook_environment):
                    fixture = Repository(root)
                    top = fixture.git("rev-parse", "--show-toplevel").strip()
                    self.assertEqual(Path(top).resolve(), fixture.path)
                    self.assertNotIn("fixture.scope=caller", fixture.git("config", "--list").splitlines())
                    for event, environment in (
                        ("pull_request", None),
                        ("push", {**fixture.environment, "GITHUB_EVENT_NAME": "push"}),
                    ):
                        with self.subTest(event=event):
                            result = fixture.run(script, environment=environment)
                            self.assertEqual(result.returncode, 0, result.stderr)
                            directory, reported_event = result.stdout.splitlines()
                            self.assertEqual(Path(directory).resolve(), fixture.path)
                            self.assertEqual(reported_event, event)

                    fixture.put({"inner.txt": "the fixture's file\n"})
                    fixture.commit("fixture")
                    self.assertEqual(fixture.git("ls-files").splitlines(), ["inner.txt"])

                self.assertEqual(caller.git("rev-parse", "HEAD"), head)
                self.assertEqual(caller.git("--no-optional-locks", "status", "--porcelain"), "")
                self.assertEqual((caller.path / ".git/index").read_bytes(), index)


if __name__ == "__main__":
    unittest.main()
