"""Exercise the scorer-only content builder with stand-ins and no real packager."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
SHA = "a" * 64
MODEL = "qwen35-4b-aesthetic-scorer"
PACKAGE = f"a-nas-model-{MODEL}-{SHA[:12]}"


@unittest.skipUnless(shutil.which("jq", path=os.defpath), "requires jq")
class ContentPackageInputsTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.output = self.root / "out"
        self.output.mkdir()
        self.previous = self.output / "previous.deb"
        self.previous.write_bytes(b"previous output")
        self.packager_log = self.root / "packager"
        self.script = self.root / "scripts/build-content-packages.sh"
        (self.script.parent / "lib").mkdir(parents=True)
        shutil.copyfile(SCRIPTS / self.script.name, self.script)
        for library in ("content.sh", "deb-metadata.sh"):
            shutil.copyfile(SCRIPTS / "lib" / library, self.script.parent / "lib" / library)
        self.manifest = self.root / "deploy/models" / f"{MODEL}.json"
        self.manifest.parent.mkdir(parents=True)
        stub = self.root / "bin/dpkg-deb"
        stub.parent.mkdir()
        stub.write_text(
            '#!/bin/bash\nset -euo pipefail\n'
            '[[ "$#" == 5 && "$3" == --build ]]\n'
            'printf "%s\\n" "$(basename "$4")" >>"$PACKAGER_LOG"\n'
            '(cd "$4/opt/a-nas/models"; find . -type f | sort) >"$5"\n',
            encoding="utf-8",
        )
        stub.chmod(0o755)

    def build(self, **fields):
        self.manifest.write_text(json.dumps({"name": MODEL, "sizeBytes": 1, "sha256": SHA, **fields}),
                                 encoding="utf-8")
        return subprocess.run(
            ["/bin/bash", "--noprofile", "--norc", self.script, "--stand-in", "--aesthetic-scorer-only",
             self.output, self.root],
            env={"PATH": f"{self.root / 'bin'}:{os.defpath}", "LC_ALL": "C", "SOURCE_DATE_EPOCH": "1700000000",
                 "ANAS_CONTENT_WORK": str(self.root), "PACKAGER_LOG": str(self.packager_log)},
            text=True, capture_output=True, check=False, timeout=15,
        )

    def assert_rejected(self, result, reason):
        self.assertFalse(self.packager_log.exists(), result.stderr)
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn(reason, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(list(self.output.iterdir()), [self.previous])
        self.assertEqual(self.previous.read_bytes(), b"previous output")

    def test_valid_bundle_and_cached_output(self):
        bundle = {"file": "bundle.tar", "members": ["LICENSE", "model/weights.bin"]}
        result = self.build(**bundle)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [PACKAGE])
        artifact = self.output / f"{PACKAGE}_1_all.deb"
        expected = f"./{SHA}/LICENSE\n./{SHA}/model/weights.bin\n"
        self.assertEqual(artifact.read_text(), expected)
        result = self.build(**bundle)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.packager_log.read_text().splitlines(), [PACKAGE])
        self.assertEqual(artifact.read_text(), expected)

    def test_null_members_use_single_file_layout(self):
        result = self.build(file="model.bin", members=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [PACKAGE])
        self.assertEqual((self.output / f"{PACKAGE}_1_all.deb").read_text(), f"./{SHA}/model.bin\n")

    def test_missing_filename_is_not_a_successful_noop(self):
        self.assert_rejected(self.build(members=["model/weights.bin"]), "missing model filename")

    def test_complete_split_keeps_both_parts_in_order(self):
        first = {"file": "first.gguf", "sizeBytes": 1, "sha256": "b" * 64}
        second = {"file": "second.gguf", "sizeBytes": 1, "sha256": "c" * 64}
        result = self.build(parts=[first, second])
        self.assertEqual(result.returncode, 0, result.stderr)
        names = [f"{PACKAGE}-part1", f"{PACKAGE}-part2"]
        self.assertEqual(result.stdout.splitlines(), names)
        self.assertEqual(self.packager_log.read_text().splitlines(), names)
        for name, part in zip(names, (first, second), strict=True):
            self.assertEqual((self.output / f"{name}_1_all.deb").read_text(), f"./{SHA}/{part['file']}\n")

    def test_incomplete_split_never_packages_the_valid_first_part(self):
        # The same model selector handles split GGUF pins in a full build.
        part = {"sizeBytes": 1, "sha256": "b" * 64}
        self.assert_rejected(
            self.build(parts=[{**part, "file": "first.gguf"}, part]),
            "missing model filename",
        )

    def test_invalid_second_pin_never_packages_the_first_part(self):
        first = {"file": "first.gguf", "sizeBytes": 1, "sha256": "b" * 64}
        for bad in ({"sizeBytes": 0}, {"sizeBytes": 1.5}, {"sha256": "bad"}):
            with self.subTest(bad=bad):
                second = {**first, "file": "second.gguf", **bad}
                self.assert_rejected(self.build(parts=[first, second]), "invalid model pin")

    def test_unreadable_member_list_does_not_fall_back_to_single_file(self):
        self.assert_rejected(self.build(file="bundle.tar", members="model/weights.bin"), "cannot read model members")
        self.assert_rejected(self.build(file="bundle.tar", members=[]), "cannot read model members")


if __name__ == "__main__":
    unittest.main()
