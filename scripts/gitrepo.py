"""A Git repository of its own, for the tests of scripts that read Git history.

The developer's own Git configuration (signing, hooks, templates) stays out,
and so does any repository around the temporary directory the repository is
made in: Git looks no further up than that directory.
"""

import os
import shutil
import subprocess
from pathlib import Path

GIT = shutil.which("git")
BASH = shutil.which("bash")


class Repository:
    """An empty repository on branch main at <parent>/repository."""

    def __init__(self, parent):
        self.parent = Path(parent)
        self.path = self.parent / "repository"
        self.path.mkdir()
        self.environment = {
            # A caller such as a Git hook can export its work tree, index, and config.
            **{name: value for name, value in os.environ.items() if not name.startswith("GIT_")},
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": os.devnull,
            "GIT_CEILING_DIRECTORIES": str(self.parent),
            "GIT_AUTHOR_NAME": "test",
            "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "test",
            "GIT_COMMITTER_EMAIL": "test@example.invalid",
        }
        self.git("init", "--quiet", "--initial-branch=main")

    def git(self, *arguments):
        """Runs Git in the repository and returns what it printed."""
        return subprocess.run(
            [GIT, *arguments], cwd=self.path, env=self.environment, check=True, capture_output=True, text=True
        ).stdout

    def put(self, files):
        """Writes files, each path with its content; a content of None removes the file."""
        for name, content in files.items():
            path = self.path / name
            if content is None:
                path.unlink()
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")

    def commit(self, message):
        """Commits every change in the work tree, or none."""
        self.git("add", "--all")
        self.git("commit", "--quiet", "--allow-empty", f"--message={message}")

    def run(self, script, *arguments, directory=None, environment=None):
        """Runs a Bash script in the repository, or in directory."""
        return subprocess.run(
            [BASH, str(script), *arguments],
            cwd=directory or self.path,
            env=environment or self.environment,
            capture_output=True,
            text=True,
            check=False,
        )
