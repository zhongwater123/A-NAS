"""Exercise the device image's default-file service in disposable trees."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "deploy/image/mkosi.extra/usr/lib/a-nas-image/etc-defaults"


class ImageDefaultsTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.factory = self.root / "factory"
        self.live = self.root / "live"
        self.offered = self.root / "state" / "etc-offered"
        self.bin = self.root / "bin"
        for directory in self.factory, self.live, self.bin:
            directory.mkdir()
        # Rebase the three device paths, not the comparison or copy logic.
        source = SCRIPT.read_text().replace("/usr/share/factory/etc", "$FACTORY")
        source = source.replace("/var/lib/a-nas-image/etc-offered", "$OFFERED").replace("/etc", "$LIVE")
        self.script = self.root / "etc-defaults"
        self.script.write_text(source)

    def run_service(self, fail=""):
        result = subprocess.run(
            ["bash", self.script],
            env={"PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}", "FACTORY": str(self.factory),
                 "LIVE": str(self.live), "OFFERED": str(self.offered), "FAIL": fail},
            text=True, capture_output=True, timeout=10,
        )
        self.assertEqual(list(self.root.rglob(".a-nas-stage")), [])
        if not fail:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def stub(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/bash\nset -eu\n" + body + "\n")
        path.chmod(0o755)

    def assert_failed_inventory(self, fault):
        (self.factory / "removed").write_text("old")
        self.run_service()
        (self.live / "removed").unlink()
        for name in ("added", "second"):
            (self.factory / name).write_text("new")
        result = self.run_service(fault)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.offered.read_bytes(), b"removed\n")
        self.assertEqual(list(self.live.iterdir()), [])
        self.run_service()
        self.assertFalse((self.live / "removed").exists())
        self.assertEqual((self.live / "added").read_text(), "new")
        self.assertEqual((self.live / "second").read_text(), "new")

    def test_history_read_failure_does_not_reinstate_removed_defaults(self):
        self.stub("sort", r'''
if [[ "$FAIL" == history && $# == 2 && $2 == "$OFFERED" ]]; then exit 41; fi
command -p sort "$@"
''')
        self.assert_failed_inventory("history")

    def test_partial_comparison_does_not_lose_later_defaults(self):
        self.stub("comm", r'''
if [[ "$FAIL" == compare ]]; then
    command -p comm "$@" | head -n 1
    exit 42
fi
command -p comm "$@"
''')
        self.assert_failed_inventory("compare")

    def test_failed_ledger_preparation_precedes_any_copy(self):
        self.stub("sort", r'''
command -p sort "$@"
if [[ "$FAIL" == union && $# == 3 ]]; then exit 45; fi
''')
        self.assert_failed_inventory("union")

    def test_file_appearing_during_copy_is_not_replaced(self):
        (self.factory / "example").write_text("default")
        self.stub("cp", r'''
if [[ "$FAIL" == late ]]; then echo custom >"$LIVE/example"; fi
command -p cp "$@"
''')
        result = self.run_service("late")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.live / "example").read_text(), "custom\n")
        self.run_service()
        self.assertEqual(self.offered.read_bytes(), b"example\n")
        self.assertEqual((self.live / "example").read_text(), "custom\n")

    def test_failed_copy_is_not_a_live_default_on_retry(self):
        self.run_service()
        (self.factory / "first").write_text("first")
        folder = self.factory / "new group"
        folder.mkdir()
        (folder / "last.conf").write_text("complete")
        self.stub("cp", r'''
command -p cp "$@"
if [[ $FAIL == copy && ${@: -2:1} == *last.conf ]]; then
    echo partial >"${!#}/${@: -2:1}"
    exit 43
fi
''')
        result = self.run_service("copy")
        self.assertEqual(result.returncode, 43, result.stderr)
        self.assertEqual(self.offered.read_bytes(), b"")
        self.assertEqual((self.live / "first").read_text(), "first")
        self.assertFalse((self.live / "new group").exists())
        (self.live / "first").write_text("custom")
        self.run_service()
        self.assertEqual((self.live / "first").read_text(), "custom")
        self.assertEqual((self.live / "new group/last.conf").read_text(), "complete")
        self.assertEqual(self.offered.read_bytes(), b"first\nnew group/last.conf\n")

    def test_stages_of_an_interrupted_run_are_removed(self):
        (self.factory / "settings").mkdir()
        (self.factory / "settings/default").write_text("from image")
        kept = self.live / "settings/.a-nas-etc.backup/note"
        for stage in self.live / "settings/.a-nas-etc.AbCd12", self.offered.parent / ".a-nas-etc.Ef3456":
            stage.mkdir(parents=True)
            (stage / ".a-nas-stage").touch()
            (stage / "default").write_text("half copied")
        kept.parent.mkdir()
        kept.write_text("custom")
        self.run_service()
        self.assertEqual((self.live / "settings/default").read_text(), "from image")
        self.assertEqual(kept.read_text(), "custom")

    def test_a_file_in_place_of_a_directory_does_not_hold_back_later_defaults(self):
        for name in ("a/blocked/one", "a/dangling/two", "later"):
            (self.factory / name).parent.mkdir(parents=True, exist_ok=True)
            (self.factory / name).write_text("from image")
        (self.live / "a").mkdir()
        (self.live / "a/blocked").write_text("custom")
        (self.live / "a/dangling").symlink_to("nowhere")
        result = self.run_service()
        self.assertIn("a/blocked/one left out: ", result.stdout)
        self.assertIn("/a/dangling is not a directory", result.stdout)
        self.assertEqual((self.live / "a/blocked").read_text(), "custom")
        self.assertEqual((self.live / "a/dangling").readlink(), Path("nowhere"))
        self.assertEqual((self.live / "later").read_text(), "from image")
        self.assertEqual(self.offered.read_bytes(), b"a/blocked/one\na/dangling/two\nlater\n")
        self.assertEqual(self.run_service().stdout, "")

    def test_file_link_and_directory_choices_survive_the_next_image(self):
        config = self.live / "settings"
        config.mkdir()
        config.chmod(0o700)
        (config / "mine").write_text("custom")
        (config / "link").symlink_to("my missing file")
        folder = self.factory / "settings"
        folder.mkdir()
        folder.chmod(0o755)
        for name in ("mine", "link", "default"):
            (folder / name).write_text("from image")
        (folder / "default").chmod(0o640)
        (folder / "nested").mkdir()
        (folder / "nested").chmod(0o750)
        (folder / "nested/shortcut").symlink_to("../missing")
        self.run_service()
        self.assertEqual((config / "mine").read_text(), "custom")
        self.assertEqual((config / "link").readlink(), Path("my missing file"))
        self.assertEqual((config / "nested/shortcut").readlink(), Path("../missing"))
        self.assertEqual((config / "default").stat().st_mode & 0o777, 0o640)
        self.assertEqual((config / "nested").stat().st_mode & 0o777, 0o750)
        self.assertEqual(config.stat().st_mode & 0o777, 0o700)
        (config / "default").unlink()
        (folder / "default").unlink()
        self.run_service()
        (folder / "default").write_text("returned in another image")
        self.run_service()
        self.assertFalse((config / "default").exists())

    def test_a_local_directory_link_is_not_followed_to_install_defaults(self):
        outside = self.root / "other"
        outside.mkdir()
        (self.live / "folder").symlink_to(outside)
        (self.factory / "folder").mkdir()
        (self.factory / "folder/new").write_text("new")
        (self.factory / "later").write_text("ordinary default")
        self.run_service()
        self.assertFalse((outside / "new").exists())
        self.assertTrue((self.live / "folder").is_symlink())
        self.assertEqual((self.live / "later").read_text(), "ordinary default")

    def test_failed_ledger_publication_preserves_history_and_completed_files(self):
        self.offered.parent.mkdir()
        history = b"retired\nremoved\nretired\n"
        self.offered.write_bytes(history)
        (self.factory / "removed").write_text("old")
        (self.factory / "-new file").write_text("new")
        (self.factory / "another").write_text("new")
        self.stub("mv", r'''
if [[ $FAIL == ledger && ${!#} == "$OFFERED" ]]; then exit 46; fi
command -p mv "$@"
''')
        result = self.run_service("ledger")
        self.assertEqual(result.returncode, 46, result.stderr)
        self.assertEqual(self.offered.read_bytes(), history)
        self.assertFalse((self.live / "removed").exists())
        self.assertEqual((self.live / "-new file").read_text(), "new")
        (self.live / "another").unlink()
        (self.live / "-new file").write_text("edited after copy")
        self.run_service()
        self.assertEqual((self.live / "-new file").read_text(), "edited after copy")
        self.assertFalse((self.live / "another").exists())
        self.assertEqual(self.offered.read_bytes(), b"-new file\nanother\nremoved\nretired\n")
