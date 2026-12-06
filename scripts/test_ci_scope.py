"""What scripts/ci-scope.sh answers for a change.

docs-only=true makes CI skip the builds, the tests and the system test, and
GitHub counts a skipped required check as passed. Each case here commits a
change on top of a base commit, as actions/checkout leaves a pull request's
merge commit on top of the base branch, and runs the script there.
"""

import tempfile
import unittest
from pathlib import Path

from gitrepo import Repository

SCRIPT = Path(__file__).with_name("ci-scope.sh")

# The base commit. A case writes, removes or moves some of these, or adds others.
BASE = (
    ".agents/skills/gate/SKILL.md",
    ".agents/skills/gate/run.sh",
    ".claude/settings.json",
    ".claude/skills/gate/SKILL.md",
    ".github/workflows/ci.yml",
    ".gitleaksignore",
    "AGENTS.md",
    "Makefile",
    "README.md",
    "ai/assistant/skills/note.md",
    "docs/media/screen.webp",
    "docs/specs/a.md",
    "docs/status/CURRENT.md",
    "go.mod",
    "internal/x/AGENTS.md",
    "internal/x/x.go",
    "tools/doccheck/main.go",
    "web/src/a.ts",
)


def write(path):
    return ("write", path)


def remove(path):
    return ("remove", path)


def move(source, target):
    return ("move", source, target)


# name: (the change, whether it is documentation only)
PULL_REQUESTS = {
    # Documentation.
    "a document under docs/": ([write("docs/specs/a.md")], True),
    "a new document in a new folder": ([write("docs/decisions/2026-12-01-new.md")], True),
    "a document with a Chinese name": ([write("docs/说明.md")], True),
    "the status page": ([write("docs/status/CURRENT.md")], True),
    "a picture under docs/": ([write("docs/media/new.png")], True),
    "a replaced picture": ([write("docs/media/screen.webp")], True),
    "the README": ([write("README.md")], True),
    "the agent guide at the root": ([write("AGENTS.md")], True),
    "a new Markdown file at the root": ([write("SECURITY.md")], True),
    "a skill and its copy": ([write(".agents/skills/gate/SKILL.md"), write(".claude/skills/gate/SKILL.md")], True),
    "a removed document": ([remove("docs/specs/a.md")], True),
    "a document moved within docs/": ([move("docs/specs/a.md", "docs/adr/a.md")], True),
    "several documents": ([write("docs/specs/a.md"), write("README.md"), remove("docs/status/CURRENT.md")], True),
    # Files under docs/ that a check of the whole repository reads.
    "a shell script under docs/": ([write("docs/runbooks/restore.sh")], False),
    "a Go file under docs/": ([write("docs/examples/main.go")], False),
    "a Python file under docs/": ([write("docs/examples/probe.py")], False),
    "data under docs/": ([write("docs/samples/job.json")], False),
    "a file without an extension under docs/": ([write("docs/Makefile")], False),
    "a document beside a script under docs/": ([write("docs/specs/a.md"), write("docs/specs/a.sh")], False),
    # Markdown that is not the project's documentation.
    "a directory's agent guide": ([write("internal/x/AGENTS.md")], False),
    "Markdown that ships with the product": ([write("ai/assistant/skills/note.md")], False),
    "a folder that only starts with docs": ([write("docs-old/a.md")], False),
    "a Markdown file in a new top-level folder": ([write("notes/a.md")], False),
    # Code and configuration.
    "a skill's script": ([write(".agents/skills/gate/run.sh")], False),
    "a script in the skills' copy": ([write(".claude/skills/gate/run.sh")], False),
    "a coding tool's settings": ([write(".claude/settings.json")], False),
    "the Makefile": ([write("Makefile")], False),
    "the Go module": ([write("go.mod")], False),
    "a dotfile at the root": ([write(".gitleaksignore")], False),
    "a workflow": ([write(".github/workflows/ci.yml")], False),
    "the document checker": ([write("tools/doccheck/main.go")], False),
    "Go code": ([write("internal/x/x.go")], False),
    "Web code": ([write("web/src/a.ts")], False),
    "a removed source file": ([remove("internal/x/x.go")], False),
    "a document and code": ([write("docs/specs/a.md"), write("internal/x/x.go")], False),
    # A move counts at both ends.
    "a document moved out of docs/": ([move("docs/specs/a.md", "internal/x/a.md")], False),
    "a file moved into docs/": ([move("internal/x/AGENTS.md", "docs/specs/x.md")], False),
    # Git quotes such a name, and a quoted name is nobody's document.
    "a name Git quotes": ([write('docs/say "hello".md')], False),
}


class ScopeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.repository = Repository(directory.name)
        cls.repository.put(dict.fromkeys(BASE, "base\n"))
        cls.repository.commit("base")

    def commit(self, changes):
        """Leaves HEAD at a commit of the changes whose first parent is the base."""
        self.repository.git("checkout", "--quiet", "--detach", "main")
        self.repository.git("clean", "--quiet", "--force", "-d")
        for change in changes:
            if change[0] == "write":
                self.repository.put({change[1]: "changed\n"})
            elif change[0] == "remove":
                self.repository.put({change[1]: None})
            else:
                target = self.repository.path / change[2]
                target.parent.mkdir(parents=True, exist_ok=True)
                (self.repository.path / change[1]).rename(target)
        self.repository.commit("change")

    def scope(self, *arguments, directory=None):
        return self.repository.run(SCRIPT, *arguments, directory=directory)

    def answer(self, event):
        ran = self.scope(event)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        return ran.stdout

    def test_a_pull_request_is_documentation_only_when_every_path_is(self):
        for name, (changes, documentation) in PULL_REQUESTS.items():
            with self.subTest(name):
                self.commit(changes)
                self.assertEqual(self.answer("pull_request"), f"docs-only={str(documentation).lower()}\n")

    def test_every_case_changes_something(self):
        # A case whose change did not reach the commit would get the answer for no change.
        for name, (changes, _) in PULL_REQUESTS.items():
            with self.subTest(name):
                self.commit(changes)
                self.assertTrue(self.repository.git("diff", "--name-only", "HEAD^1", "HEAD").strip())

    def test_a_pull_request_that_changes_nothing_runs_everything(self):
        self.commit([])
        self.assertEqual(self.answer("pull_request"), "docs-only=false\n")

    def test_other_events_run_everything(self):
        self.commit([write("docs/specs/a.md")])
        for event in ("push", "merge_group", "workflow_dispatch", "schedule"):
            with self.subTest(event):
                self.assertEqual(self.answer(event), "docs-only=false\n")

    def test_a_failure_gives_no_answer(self):
        # CI reads an answer that is missing as "run everything" (ci.yml).
        with self.subTest("no event"):
            ran = self.scope()
            self.assertNotEqual(ran.returncode, 0)
            self.assertEqual(ran.stdout, "")
        with self.subTest("no repository"):
            ran = self.scope("pull_request", directory=self.repository.parent)
            self.assertNotEqual(ran.returncode, 0)
            self.assertEqual(ran.stdout, "")
        with self.subTest("no parent commit"):
            self.repository.git("checkout", "--quiet", "--detach", "main")
            ran = self.scope("pull_request")
            self.assertNotEqual(ran.returncode, 0)
            self.assertEqual(ran.stdout, "")


if __name__ == "__main__":
    unittest.main()
