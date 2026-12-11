"""How scripts/fetch-models.sh resumes split joins and replaces existing files.

gh is a stand-in on PATH that reports no assets and downloads nothing. Tests supply synthetic parts or whole files
in DIR/.incoming/<sha256>/, as an earlier run would have left them.
"""

import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("fetch-models.sh").resolve()
CONTENT = b"abcxyz"
SHA256 = hashlib.sha256(CONTENT).hexdigest()


class FetchModelsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name, "models")
        self.manifest = Path(directory.name, "manifest.json")
        self.manifest.write_text(
            json.dumps({"name": "dfine-m-obj365", "file": "model.onnx", "sizeBytes": len(CONTENT), "sha256": SHA256}),
            encoding="utf-8",
        )
        self.incoming = self.root / ".incoming" / SHA256
        self.incoming.mkdir(parents=True)
        for number, data in enumerate((CONTENT[:3], CONTENT[3:])):
            (self.incoming / f"model.onnx.part-{number:02}").write_bytes(data)
        self.bin = Path(directory.name, "bin")
        self.bin.mkdir()
        (self.bin / "gh").write_text("#!/bin/sh\n", encoding="utf-8")
        (self.bin / "gh").chmod(0o755)
        self.environment = {**os.environ, "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}"}

    def fetch(self):
        return subprocess.run(
            ["bash", str(SCRIPT), str(self.root), str(self.manifest)],
            env=self.environment,
            capture_output=True,
            text=True,
            check=False,
        )

    def tree(self):
        return sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob("*"))

    def test_a_join_cut_short_is_joined_again_from_the_parts(self):
        # What a join cut short leaves, from this version or an older one.
        (self.incoming / "model.onnx").write_bytes(b"a")
        ran = self.fetch()
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual((self.root / "dfine-obj365/official/model.onnx").read_bytes(), CONTENT)
        self.assertEqual(self.tree(), ["dfine-obj365", "dfine-obj365/official", "dfine-obj365/official/model.onnx"])

    @unittest.skipIf(os.geteuid() == 0, "root writes into a folder it may not write")
    def test_a_join_that_fails_keeps_the_parts_and_nothing_else(self):
        # A folder that takes no new file stands for a full disk.
        self.incoming.chmod(0o500)
        self.addCleanup(self.incoming.chmod, 0o700)
        ran = self.fetch()
        self.assertEqual(ran.returncode, 4)
        self.assertIn("free some room and run again", ran.stderr)
        self.assertEqual(sorted(path.name for path in self.incoming.iterdir()), ["model.onnx.part-00", "model.onnx.part-01"])

    def test_a_file_in_place_that_fails_the_check_goes_only_for_its_replacement(self):
        target = self.root / "dfine-obj365/official/model.onnx"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"an older model")
        with self.subTest("the download fails"):
            (self.bin / "gh").write_text('#!/bin/sh\n[ "$2" != download ]\n', encoding="utf-8")
            ran = self.fetch()
            self.assertEqual(ran.returncode, 4)
            self.assertEqual(target.read_bytes(), b"an older model")
        with self.subTest("the download succeeds"):
            (self.bin / "gh").write_text("#!/bin/sh\n", encoding="utf-8")
            ran = self.fetch()
            self.assertEqual(ran.returncode, 0, ran.stderr)
            self.assertEqual(target.read_bytes(), CONTENT)

    def single_file_target(self):
        for part in self.incoming.glob("model.onnx.part-*"):
            part.unlink()
        target = self.root / "dfine-obj365/official/model.onnx"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"an older model")
        return target

    def test_a_missing_single_file_keeps_the_previous_model(self):
        target = self.single_file_target()
        # A successful gh command may still leave no file with the expected name.
        (self.incoming / "notes.txt").write_bytes(b"another asset")
        ran = self.fetch()
        self.assertEqual(ran.returncode, 4)
        self.assertIn("holds no model.onnx", ran.stderr)
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes(), b"an older model")

    def test_a_single_file_replaces_the_old_one_only_after_verification(self):
        target = self.single_file_target()
        # The size alone doesn't prove that the complete file matches this pin.
        (self.incoming / "model.onnx").write_bytes(b"badbad")
        invalid = self.fetch()
        self.assertEqual(invalid.returncode, 4)
        self.assertIn("does not match its manifest", invalid.stderr)
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes(), b"an older model")

        self.incoming.mkdir(parents=True)
        (self.incoming / "model.onnx").write_bytes(CONTENT)
        replaced = self.fetch()
        self.assertEqual(replaced.returncode, 0, replaced.stderr)
        self.assertEqual(target.read_bytes(), CONTENT)
        self.assertFalse((self.root / ".incoming").exists())

    def test_a_directory_at_the_target_is_not_a_model_destination(self):
        target = self.single_file_target()
        target.unlink()
        target.mkdir()
        (target / "keep.txt").write_bytes(b"an existing directory")
        (self.incoming / "model.onnx").write_bytes(CONTENT)

        ran = self.fetch()
        self.assertEqual(ran.returncode, 4)
        self.assertIn("is a directory", ran.stderr)
        self.assertEqual(ran.stdout, "")
        self.assertEqual(list(target.iterdir()), [target / "keep.txt"])
        self.assertEqual((target / "keep.txt").read_bytes(), b"an existing directory")
        self.assertEqual((self.incoming / "model.onnx").read_bytes(), CONTENT)

    def test_a_manifest_without_a_file_is_named(self):
        self.manifest.write_text(json.dumps({"name": "allin1-harmonix-all", "sizeBytes": 1, "sha256": SHA256}))
        ran = self.fetch()
        self.assertEqual(ran.returncode, 2)
        self.assertIn(f"{self.manifest} has no file", ran.stderr)


if __name__ == "__main__":
    unittest.main()
