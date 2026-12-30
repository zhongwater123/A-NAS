"""Exercise format-changed's named and Git-discovered paths without installing a formatter."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from gitrepo import BASH, Repository

SCRIPT = Path(__file__).with_name("format-changed.sh").resolve()


@unittest.skipUnless(os.name == "posix", "the formatter stand-ins are executable shell scripts")
class FormatChangedTest(unittest.TestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        directory = Path(holder.name).resolve()
        self.repository = Repository(directory)
        self.root = self.repository.path
        self.log = directory / "biome-args"
        self.installs = directory / "npm-ran"
        bin_dir = directory / "bin"
        home = directory / "home"
        bin_dir.mkdir()
        home.mkdir()
        self.repository.put(
            {
                ".gitignore": "web/node_modules/\n",
                "docs/README.md": "# Documentation\n",
                "web/src/component name.ts": "const example=1;\n",
                "web/src/deleted.ts": "const removed=1;\n",
            }
        )
        self.repository.commit("base")
        biome = self.root / "web/node_modules/.bin/biome"
        biome.parent.mkdir(parents=True)
        self.executable(
            biome,
            """
printf '%s\\0' "$PWD" "$@" >"$BIOME_ARGS"
if [ "$BIOME_FAIL" = 1 ]; then
  echo 'biome: fixture formatting failure' >&2
  exit 1
fi
""",
        )
        self.executable(bin_dir / "npm", 'echo unexpected >"$NPM_RAN"\nexit 99\n')
        self.environment = {
            **self.repository.environment,
            "BASH_ENV": os.devnull,
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "HOME": str(home),
            "XDG_CACHE_HOME": str(home),
            "BIOME_ARGS": str(self.log),
            "BIOME_FAIL": "0",
            "NPM_RAN": str(self.installs),
        }

    @staticmethod
    def executable(path, body):
        path.write_text("#!/bin/sh\n" + body, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def run_formatter(self, *arguments, cwd=None, event=None, biome_fail=False):
        self.log.unlink(missing_ok=True)
        result = subprocess.run(
            [BASH, str(SCRIPT), *arguments],
            cwd=cwd or self.root,
            input=json.dumps(event) if event else "",
            env={**self.environment, "BIOME_FAIL": str(int(biome_fail))},
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertFalse(self.installs.exists(), "the fixture must never invoke npm")
        return result

    def assert_web_files(self, *expected):
        arguments = self.log.read_bytes().decode("utf-8").rstrip("\0").split("\0") if self.log.exists() else []
        self.assertEqual(
            arguments,
            [
                str(self.root / "web"),
                "check",
                "--write",
                "--no-errors-on-unmatched",
                "--files-ignore-unknown=true",
                *expected,
            ],
        )

    @staticmethod
    def patch_event(cwd, file):
        return {
            "cwd": str(cwd),
            "hook_event_name": "PostToolUse",
            "tool_name": "apply_patch",
            "tool_input": {"command": f"*** Begin Patch\n*** Update File: {file}\n@@\n-old\n+new\n*** End Patch"},
        }

    def test_a_named_codex_web_edit_uses_the_hooks_working_directory(self):
        self.repository.put({"web/unrelated.ts": "const unrelated=1;\n"})
        for directory, file in (("web", "src/component name.ts"), ("web/src", "./component name.ts")):
            with self.subTest(directory=directory, file=file):
                ran = self.run_formatter("--hook", event=self.patch_event(self.root / directory, file))
                self.assertEqual(ran.returncode, 0, ran.stderr)
                self.assert_web_files("src/component name.ts")

    def test_patch_body_and_deletion_never_select_unrelated_files(self):
        self.repository.put({"web/unrelated.ts": "const untouched=1;\n", "web/src/deleted.ts": None})
        for directory, patch in (
            ("", "*** Delete File: web/src/deleted.ts"),
            ("", "*** Update File: docs/README.md\n@@\n+*** Update File: web/unrelated.ts"),
            ("web", "*** Update File: ../docs/README.md\n@@\n+*** Update File: unrelated.ts"),
        ):
            with self.subTest(directory=directory, patch=patch):
                event = self.patch_event(self.root / directory, "")
                event["tool_input"]["command"] = f"*** Begin Patch\n{patch}\n*** End Patch"
                ran = self.run_formatter("--hook", event=event)
                self.assertEqual(ran.returncode, 0, ran.stderr)
                self.assertFalse(self.log.exists())

    def test_escaped_paths_and_moves_are_decoded_before_selection(self):
        self.repository.put({"web/目标.ts": "const moved=1;\n", "web/unrelated.ts": "const untouched=1;\n"})
        event = self.patch_event(self.root, r"web\src\component name.ts")
        event["tool_input"]["command"] = event["tool_input"]["command"].replace(
            "*** End Patch", "*** Update File: web/old.ts\n*** Move to: web/目标.ts\n*** End Patch"
        )
        ran = self.run_formatter("--hook", event=event)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_web_files("src/component name.ts", "目标.ts")

    def test_explicit_web_paths_are_checkout_relative_after_normalization(self):
        for directory, file in (("", "./web/src/component name.ts"), ("docs", "../web/src/component name.ts")):
            with self.subTest(directory=directory, file=file):
                ran = self.run_formatter(file, cwd=self.root / directory)
                self.assertEqual(ran.returncode, 0, ran.stderr)
                self.assert_web_files("src/component name.ts")

    def test_an_absolute_claude_edit_still_formats_the_named_file(self):
        event = {
            "cwd": str(self.root),
            "hook_event_name": "PostToolUse",
            "tool_name": "Edit",
            "tool_input": {"file_path": str(self.root / "web/src/component name.ts")},
        }
        ran = self.run_formatter("--hook", event=event)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_web_files("src/component name.ts")

    def test_a_named_documentation_edit_does_not_format_all_git_changes(self):
        self.repository.put({"web/unrelated.ts": "const unrelated=1;\n"})
        ran = self.run_formatter("--hook", event=self.patch_event(self.root / "docs", "README.md"))
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertFalse(self.log.exists())

    def test_an_unnamed_hook_still_formats_only_existing_git_changes(self):
        self.repository.put(
            {
                "web/src/component name.ts": "const changed=1;\n",
                "web/src/deleted.ts": None,
                "web/unrelated.ts": "const newFile=1;\n",
            }
        )
        ran = self.run_formatter("--hook", event={"cwd": str(self.root / "docs")})
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assert_web_files("src/component name.ts", "unrelated.ts")

    def test_nested_hook_preserves_the_formatter_diagnostic_and_exit_code(self):
        event = self.patch_event(self.root / "web", "src/component name.ts")
        ran = self.run_formatter("--hook", event=event, biome_fail=True)
        self.assertEqual(ran.returncode, 2, ran.stderr)
        self.assertIn("biome: fixture formatting failure", ran.stderr)
        self.assert_web_files("src/component name.ts")
